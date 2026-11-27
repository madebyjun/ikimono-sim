import { decode, encode } from '../src/contract/codec.ts';
import type { ReplaySession, SessionFile } from '../src/contract/replay.ts';
import type { RenderFrame, Scenario, SimChoice } from '../src/contract/sim.ts';
import { loadSim } from '../src/engine/index.ts';
import { createReferenceService } from '../src/reference/inline-session.ts';
import { decodeSessionFile, encodeSessionFile, isGzip } from '../src/replay/file.ts';
import { replay } from '../src/replay/index.ts';

export interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fnv32(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function whenDone(session: ReplaySession): Promise<void> {
  return new Promise((resolve) => {
    if (session.progress().done) return resolve();
    const off = session.onProgress((p) => {
      if (p.done) {
        off();
        resolve();
      }
    });
  });
}

async function rejects(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return String(error);
  }
}

function summary(values: number[]): { n: number; mean: number; p50: number; p95: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  const round = (v: number): number => Math.round(v * 1000) / 1000;
  return {
    n: sorted.length,
    mean: round(sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length)),
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(sorted[sorted.length - 1] ?? 0),
  };
}

function withoutEngine(file: SessionFile): string {
  return encode({ ...file, meta: { ...file.meta, engine: '' } });
}

class Comparison {
  readonly checks: Check[] = [];
  readonly frames: Array<[phase: string, tick: number, hash: string]> = [];

  add(name: string, passed: boolean, detail: string): void {
    this.checks.push({ name, passed, detail });
  }

  equal(name: string, actual: unknown, expected: unknown, detail: string): void {
    const a = encode(actual);
    const e = encode(expected);
    this.add(name, a === e, a === e ? detail : `differs (${fnv32(a)} vs ${fnv32(e)}; ${a.length} vs ${e.length} chars)`);
  }

  async sameFrames(name: string, ticks: number[], actual: (t: number) => Promise<RenderFrame>, expected: (t: number) => Promise<string>): Promise<void> {
    const bad: number[] = [];
    for (const tick of ticks) {
      const frame = await actual(tick);
      const text = encode(frame);
      this.frames.push([name, tick, fnv32(text)]);
      if (frame.tick !== tick || text !== (await expected(tick))) bad.push(tick);
    }
    this.add(name, bad.length === 0, bad.length === 0 ? `${ticks.length} frames identical` : `${bad.length}/${ticks.length} frames differ, first at ticks ${bad.slice(0, 5).join(', ')}`);
  }
}

interface CompareConfig {
  scenario: Scenario;
  sim: SimChoice;
  seed: number;
  playbackTicks: number;
  seeks: number;
}

async function compare(config: CompareConfig): Promise<{ checks: Check[]; frames: Comparison['frames']; savedBytes: number }> {
  const { scenario, sim } = config;
  const random = mulberry32(config.seed);
  const out = new Comparison();
  const reference = await createReferenceService({ [sim]: await loadSim(sim) }).create(scenario, { sim });
  const session = await replay.create(scenario, { sim });
  const referenceText = async (tick: number): Promise<string> => encode(await reference.frameAt(tick));

  out.equal('meta matches the reference (except engine)', { ...session.meta, engine: '' }, { ...reference.meta, engine: '' }, session.meta.engine);

  const seen: number[] = [];
  session.onProgress((p) => seen.push(p.computedTick));
  const early: Array<[number, string]> = [];
  let beyond: string | null = 'not attempted';
  while (!session.progress().done && early.length < 40) {
    const computed = session.progress().computedTick;
    if (early.length === 0) beyond = await rejects(() => session.frameAt(session.progress().computedTick + 1));
    const tick = Math.floor(random() * (computed + 1));
    early.push([tick, encode(await session.frameAt(tick))]);
    await sleep(4);
  }
  out.add('frameAt beyond computedTick rejects while the head is running', beyond !== null, beyond ?? 'resolved');

  await Promise.all([whenDone(session), whenDone(reference)]);
  const end = session.progress().computedTick;
  out.add('progress is monotonic', seen.every((t, i) => i === 0 || seen[i - 1]! <= t), `${seen.length} notifications`);
  out.equal('final progress matches the reference', session.progress(), reference.progress(), JSON.stringify(session.progress()));
  out.equal('stats match the reference', await session.stats(), await reference.stats(), `${(await session.stats()).length} samples`);
  out.equal('events match the reference', await session.events(), await reference.events(), `${(await session.events()).length} events`);
  out.equal('species match the reference', await session.species(), await reference.species(), `${(await session.species()).length} species`);

  const earlyBad: number[] = [];
  for (const [tick, text] of early) if (text !== (await referenceText(tick))) earlyBad.push(tick);
  out.add('frames fetched while the head was running match', earlyBad.length === 0 && early.length > 0, `${early.length} frames, ${earlyBad.length} differ`);

  const outside: string[] = [];
  for (const tick of [-1, end + 1, 0.5, Number.NaN]) if ((await rejects(() => session.frameAt(tick))) === null) outside.push(String(tick));
  out.add('frameAt outside 0..computedTick rejects', outside.length === 0, outside.length === 0 ? '-1, end+1, 0.5, NaN' : `resolved for ${outside.join(', ')}`);

  const playbackEnd = Math.min(config.playbackTicks, end);
  await out.sameFrames('continuous playback, every tick', Array.from({ length: playbackEnd + 1 }, (_, i) => i), (t) => session.frameAt(t), referenceText);
  const strided: number[] = [];
  for (let t = playbackEnd; t <= end && strided.length < 150; t += 7) strided.push(t);
  await out.sameFrames('continuous playback, 7 ticks per frame', strided, (t) => session.frameAt(t), referenceText);

  const seekTicks = [0, end, ...Array.from({ length: config.seeks }, () => Math.floor(random() * (end + 1)))];
  await out.sameFrames('random seeks', seekTicks, (t) => session.frameAt(t), referenceText);

  const inspectBad: number[] = [];
  let inspected = 0;
  for (let i = 0; i < 25; i++) {
    const tick = Math.floor(random() * (end + 1));
    const frame = await session.frameAt(tick);
    const id = frame.creatures.count > 0 ? frame.creatures.id[Math.floor(random() * frame.creatures.count)]! : 0;
    const mine = await session.inspect(tick, id);
    if (mine !== null) inspected++;
    if (encode(mine) !== encode(await reference.inspect(tick, id))) inspectBad.push(tick);
    if ((await session.inspect(tick, 0xffffffff)) !== null) inspectBad.push(tick);
  }
  out.add('inspect matches the reference', inspectBad.length === 0, `${inspected} creatures inspected, unknown id gives null`);

  const burst = Array.from({ length: 24 }, () => Math.floor(random() * (end + 1)));
  const burstFrames = await Promise.all(burst.map((t) => session.frameAt(t)));
  const burstBad: number[] = [];
  for (let i = 0; i < burst.length; i++) if (encode(burstFrames[i]) !== (await referenceText(burst[i]!))) burstBad.push(burst[i]!);
  out.add('24 overlapping frameAt calls resolve to their own ticks', burstBad.length === 0, burstBad.length === 0 ? 'identical' : `differ at ${burstBad.join(', ')}`);

  const bytes = await session.save();
  const saved = await decodeSessionFile(bytes);
  const referenceFile = decode<SessionFile>(new TextDecoder().decode(await reference.save()));
  out.add('saved file equals the reference save (except engine)', withoutEngine(saved) === withoutEngine(referenceFile), `${bytes.length} bytes, gzip=${isGzip(bytes)}, ${saved.keyframes.length} keyframes`);

  const loaded = await replay.load(bytes);
  out.equal('loaded session: progress', loaded.progress(), reference.progress(), 'same');
  out.equal('loaded session: stats/events/species', [await loaded.stats(), await loaded.events(), await loaded.species()], [await reference.stats(), await reference.events(), await reference.species()], 'same');
  await out.sameFrames('loaded session: random seeks', [0, end, ...Array.from({ length: Math.ceil(config.seeks / 2) }, () => Math.floor(random() * (end + 1)))], (t) => loaded.frameAt(t), referenceText);
  const plain = await replay.load(await encodeSessionFile(saved, false));
  await out.sameFrames('loaded session (not gzipped): random seeks', [end, ...Array.from({ length: 20 }, () => Math.floor(random() * (end + 1)))], (t) => plain.frameAt(t), referenceText);
  out.add('load rejects bytes that are not a session', (await rejects(() => replay.load(new TextEncoder().encode('{"kind":"other"}')))) !== null, 'rejected');

  session.dispose();
  loaded.dispose();
  plain.dispose();
  reference.dispose();
  out.add('frameAt after dispose rejects', (await rejects(() => session.frameAt(0))) !== null, 'rejected');
  return { checks: out.checks, frames: out.frames, savedBytes: bytes.length };
}

interface LoadConfig {
  url: string;
  scenario: Scenario;
  sim: SimChoice;
  seed: number;
  seeks: number;
  withReference: boolean;
}

async function loadAndCompare(config: LoadConfig): Promise<{ checks: Check[]; frames: Comparison['frames']; fileBytes: number; magic: number[]; loadMs: number; straightRunMs: number }> {
  const out = new Comparison();
  const random = mulberry32(config.seed);
  const bytes = new Uint8Array(await (await fetch(config.url)).arrayBuffer());
  const magic = [bytes[0] ?? 0, bytes[1] ?? 0];
  const t0 = performance.now();
  const loaded = await replay.load(bytes);
  const loadMs = performance.now() - t0;
  const end = loaded.progress().computedTick;
  const interval = config.scenario.recording.keyframeInterval;
  out.add('file loads as a finished session', loaded.progress().done && loaded.meta.sim === config.sim, `${bytes.length} bytes, magic ${magic.map((b) => b.toString(16)).join(' ')}, computedTick ${end}, engine ${loaded.meta.engine}`);
  out.equal('scenario in the file is the scenario that was recorded', loaded.meta.scenario, config.scenario, 'same');

  const ticks = new Set<number>([0, end]);
  for (let i = 0; i < config.seeks; i++) ticks.add(Math.floor(random() * (end + 1)));
  for (let i = 0; i < 6; i++) {
    const k = Math.floor(random() * (Math.floor(end / interval) + 1)) * interval;
    for (const t of [k - 1, k, k + 1]) if (t >= 0 && t <= end) ticks.add(t);
  }

  const t1 = performance.now();
  const straight = (await loadSim(config.sim))(config.scenario);
  const expected = new Map<number, string>();
  for (const tick of [...ticks].sort((a, b) => a - b)) {
    while (straight.tick < tick) straight.step();
    expected.set(tick, encode(straight.renderFrame()));
  }
  const straightRunMs = performance.now() - t1;

  const order = [...ticks].sort(() => random() - 0.5);
  await out.sameFrames('seeks in the CLI recording equal an uninterrupted run', order, (t) => loaded.frameAt(t), async (t) => expected.get(t)!);

  if (config.withReference) {
    const reference = await createReferenceService({ [config.sim]: await loadSim(config.sim) }).create(config.scenario, { sim: config.sim });
    await whenDone(reference);
    out.equal('CLI progress equals the browser run', loaded.progress(), reference.progress(), JSON.stringify(loaded.progress()));
    out.equal('CLI params and schedule equal the browser run', [loaded.meta.params, loaded.meta.scheduledEvents], [reference.meta.params, reference.meta.scheduledEvents], 'same');
    out.equal('CLI stats equal the browser run', await loaded.stats(), await reference.stats(), `${(await loaded.stats()).length} samples`);
    out.equal('CLI events equal the browser run', await loaded.events(), await reference.events(), `${(await loaded.events()).length} events`);
    out.equal('CLI species equal the browser run', await loaded.species(), await reference.species(), `${(await loaded.species()).length} species`);
    reference.dispose();
  }
  loaded.dispose();
  return { checks: out.checks, frames: out.frames, fileBytes: bytes.length, magic, loadMs: Math.round(loadMs), straightRunMs: Math.round(straightRunMs) };
}

interface MeasureConfig {
  scenario: Scenario;
  sim: SimChoice;
  seed: number;
  seeks: number;
  playbackFrames: number;
}

async function measure(config: MeasureConfig): Promise<Record<string, unknown>> {
  const random = mulberry32(config.seed);
  const timeOf = async <T>(run: () => Promise<T>): Promise<[number, T]> => {
    const t = performance.now();
    const value = await run();
    return [performance.now() - t, value];
  };

  const start = performance.now();
  const session = await replay.create(config.scenario, { sim: config.sim });
  const createMs = performance.now() - start;
  const whileRunning: number[] = [];
  while (!session.progress().done) {
    const tick = Math.floor(random() * (session.progress().computedTick + 1));
    whileRunning.push((await timeOf(() => session.frameAt(tick)))[0]);
    await sleep(25);
  }
  const headMs = performance.now() - start;
  const progress = session.progress();
  const end = progress.computedTick;

  const seekMs: number[] = [];
  for (let i = 0; i < config.seeks; i++) {
    const tick = Math.floor(random() * (end + 1));
    seekMs.push((await timeOf(() => session.frameAt(tick)))[0]);
  }

  const playback = async (stride: number): Promise<{ frames: number; msPerFrame: number; maxMs: number }> => {
    const base = Math.floor(random() * Math.max(1, end - config.playbackFrames * stride));
    await session.frameAt(base);
    let max = 0;
    let frames = 0;
    const t = performance.now();
    for (let i = 1; i <= config.playbackFrames && base + i * stride <= end; i++) {
      const [ms] = await timeOf(() => session.frameAt(base + i * stride));
      max = Math.max(max, ms);
      frames++;
    }
    return { frames, msPerFrame: Math.round(((performance.now() - t) / Math.max(1, frames)) * 1000) / 1000, maxMs: Math.round(max * 1000) / 1000 };
  };
  const playback1 = await playback(1);
  const playback4 = await playback(4);

  const [saveMs, bytes] = await timeOf(() => session.save());
  const [decodeMs, file] = await timeOf(() => decodeSessionFile(bytes));
  const keyframeBytes = file.keyframes.reduce((sum, k) => sum + (k.state as Uint8Array).length, 0);
  const [encodePlainMs, plain] = await timeOf(() => encodeSessionFile(file, false));
  const [encodeGzipMs, gzipped] = await timeOf(() => encodeSessionFile(file, true));
  const [loadMs, loaded] = await timeOf(() => replay.load(bytes));
  const [firstFrameMs] = await timeOf(() => loaded.frameAt(Math.floor(end / 2)));
  loaded.dispose();
  session.dispose();

  const r = (v: number): number => Math.round(v);
  return {
    scenario: config.scenario.name,
    sim: config.sim,
    engine: session.meta.engine,
    progress,
    recording: config.scenario.recording,
    head: { createMs: r(createMs), totalMs: r(headMs), ticksPerSecond: r((end / headMs) * 1000), note: 'the head ran while frameAt was being called on the cursor every 25 ms' },
    seekWhileHeadRunsMs: summary(whileRunning),
    randomSeekMs: summary(seekMs),
    playbackOneTickPerFrame: playback1,
    playbackFourTicksPerFrame: playback4,
    save: { ms: r(saveMs), bytes: bytes.length, gzip: isGzip(bytes), note: 'session.save(): encoded in a worker, includes copying the recording to it' },
    file: { keyframes: file.keyframes.length, keyframeStateBytes: keyframeBytes, stats: file.stats.length, events: file.events.length },
    encodeOnMainThread: { plain: { ms: r(encodePlainMs), bytes: plain.length }, gzip: { ms: r(encodeGzipMs), bytes: gzipped.length } },
    decodeOnMainThreadMs: r(decodeMs),
    load: { ms: r(loadMs), firstFrameMs: r(firstFrameMs) },
  };
}

async function createWithDefaultSim(scenario: Scenario): Promise<{ sim: SimChoice | null; error: string | null }> {
  try {
    const session = await replay.create(scenario);
    const sim = session.meta.sim;
    session.dispose();
    return { sim, error: null };
  } catch (error) {
    return { sim: null, error: String(error) };
  }
}

const api = { compare, loadAndCompare, measure, createWithDefaultSim };
export type ReplayE2E = typeof api;
(globalThis as unknown as { replayE2E: ReplayE2E }).replayE2E = api;
document.title = 'ready';
