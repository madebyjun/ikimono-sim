import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { chromium, type Browser, type Page } from 'playwright';
import { decode } from '../src/contract/codec.ts';
import type { BatchResult, ReplaySession } from '../src/contract/replay.ts';
import type { Scenario, SimChoice, TickStats } from '../src/contract/sim.ts';
import { loadSim } from '../src/engine/index.ts';
import { createReferenceService } from '../src/reference/inline-session.ts';

const PORT = 5175;
const BASE = `http://localhost:${PORT}/`;
const OUT = 'e2e/out';
const FIXTURE = 'e2e/viewer-fixtures/batch.json';
const SAVED = `${OUT}/viewer-session.json`;
const SIM_ARG = process.argv.indexOf('--sim');
const SIM: SimChoice = SIM_ARG >= 0 && process.argv[SIM_ARG + 1] === 'dummy' ? 'dummy' : 'real';

interface ViewerState {
  frameTick: number | null;
  population: number | null;
  playing: boolean;
  computedTick: number;
  done: boolean;
  progressTicks: number[];
  selectedId: number | null;
  presence: string | null;
  batchPoints: number;
}

interface Check {
  name: string;
  pass: boolean;
  detail: Record<string, unknown>;
  screenshots: string[];
}

const checks: Check[] = [];
const consoleErrors: string[] = [];
const abortedRequests: string[] = [];

function record(name: string, conditions: Record<string, boolean>, detail: Record<string, unknown>, screenshots: string[]): void {
  const failed = Object.entries(conditions).filter(([, ok]) => !ok).map(([key]) => key);
  checks.push({ name, pass: failed.length === 0, detail: { ...detail, failed }, screenshots });
  console.log(`${failed.length === 0 ? 'PASS' : 'FAIL'} ${name}${failed.length ? ` (${failed.join(', ')})` : ''}`);
}

async function waitForServer(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(BASE)).ok) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`vite did not start on ${PORT}`);
}

async function launch(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch {
    return await chromium.launch({ channel: 'chrome' });
  }
}

async function oracleFor(scenario: Scenario): Promise<ReplaySession> {
  const session = await createReferenceService({ [SIM]: await loadSim(SIM) }).create(scenario, { sim: SIM });
  while (!session.progress().done) await new Promise((resolve) => setTimeout(resolve, 5));
  return session;
}

function sampleAt(stats: readonly TickStats[], tick: number): TickStats {
  return stats.findLast((s) => s.tick <= tick)!;
}

const state = (page: Page) => page.evaluate(() => window.__viewer.state() as unknown) as Promise<ViewerState>;
const shot = async (page: Page, name: string) => {
  const path = `${OUT}/viewer-${name}.png`;
  await page.screenshot({ path, animations: 'disabled' });
  return path;
};
const waitTick = (page: Page, tick: number) =>
  page.waitForFunction((t) => window.__viewer.state().frameTick === t && document.getElementById('tick')!.dataset['tick'] === String(t), tick);
const domTick = (page: Page) => page.evaluate(() => Number(document.getElementById('tick')!.dataset['tick']));
const readout = (page: Page, key: string) =>
  page.evaluate((k) => {
    const node = document.querySelector<HTMLElement>(`[data-readout="${k}"]`)!;
    return { text: node.textContent ?? '', tick: Number(node.dataset['tick']) };
  }, key);

// Why not compare PNG bytes: Chrome's rasterizer shifts anti-aliased edges by one level between otherwise identical paints.
const screenshotDiff = (page: Page, a: string, b: string) =>
  page.evaluate(
    async ([pngA, pngB]) => {
      const pixels = async (base64: string) => {
        const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d')!;
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height);
      };
      const [x, y] = await Promise.all([pixels(pngA!), pixels(pngB!)]);
      if (x.width !== y.width || x.height !== y.height) return { sameSize: false, maxChannelDiff: 255, differingPixels: -1 };
      let maxChannelDiff = 0;
      let differingPixels = 0;
      for (let i = 0; i < x.data.length; i += 4) {
        const d = Math.max(Math.abs(x.data[i]! - y.data[i]!), Math.abs(x.data[i + 1]! - y.data[i + 1]!), Math.abs(x.data[i + 2]! - y.data[i + 2]!));
        if (d > 0) differingPixels++;
        maxChannelDiff = Math.max(maxChannelDiff, d);
      }
      return { sameSize: true, maxChannelDiff, differingPixels };
    },
    [readFileSync(a).toString('base64'), readFileSync(b).toString('base64')],
  );

async function run(page: Page): Promise<void> {
  const smoke = JSON.parse(readFileSync('scenarios/smoke.json', 'utf8')) as Scenario;
  const oracle = await oracleFor(smoke);
  const oracleStats = await oracle.stats();
  const eventTicks = oracle.meta.scheduledEvents.map((e) => e.startTick);

  await page.goto(`${BASE}?scenario=smoke&sim=${SIM}`);
  await page.waitForFunction(() => window.__viewer?.state().frameTick !== null);
  const early = await state(page);
  await page.waitForFunction(() => window.__viewer.state().done);
  await page.waitForFunction((t) => (window.__viewer.state().frameTick ?? 0) > t, early.frameTick ?? 0);
  const playingState = await state(page);
  const playingShot = await shot(page, '1-playing');
  await page.click('#play');
  const paused = await state(page);
  await page.waitForTimeout(300);
  const stillPaused = await state(page);
  const marks = await page.$$eval('.event-mark', (nodes) => nodes.map((n) => Number((n as HTMLElement).dataset['tick'])));
  record(
    `1 smoke (${SIM}) opens, computes and plays`,
    {
      progressAdvanced: playingState.progressTicks.length > 2 && playingState.progressTicks.every((t, i, all) => i === 0 || t > all[i - 1]!),
      computedToEnd: playingState.computedTick === smoke.ticks && playingState.done,
      playbackAdvanced: (playingState.frameTick ?? 0) > (early.frameTick ?? 0) && playingState.playing,
      pauseHolds: !paused.playing && stillPaused.frameTick === paused.frameTick,
      eventMarksMatchSchedule: JSON.stringify(marks) === JSON.stringify(eventTicks),
    },
    { progressNotifications: playingState.progressTicks.length, computedTick: playingState.computedTick, tickWhilePlaying: playingState.frameTick, marks },
    [playingShot],
  );

  const seekResults: Array<Record<string, unknown>> = [];
  const seekShots: string[] = [];
  let seekOk = true;
  for (const tick of eventTicks) {
    await page.click(`.event-mark[data-tick="${tick}"]`);
    await waitTick(page, tick);
    const s = await state(page);
    const expected = (await oracle.frameAt(tick)).creatures.count;
    const shown = await domTick(page);
    seekResults.push({ markTick: tick, frameTick: s.frameTick, shownTick: shown, population: s.population, expectedPopulation: expected });
    seekOk &&= s.frameTick === tick && shown === tick && s.population === expected;
    seekShots.push(await shot(page, `2-seek-${tick}`));
  }
  record('2 seeking to an event mark shows that tick’s frame', { everyMark: seekOk && eventTicks.length > 0 }, { seeks: seekResults }, seekShots);

  await page.click(`.event-mark[data-tick="${eventTicks[0]}"]`);
  await waitTick(page, eventTicks[0]!);
  const target = await page.evaluate(() => {
    const canvas = document.getElementById('world')!.getBoundingClientRect();
    for (let i = 0; i < (window.__viewer.state().population ?? 0); i++) {
      const c = window.__viewer.creature(i)!;
      if (c.x + c.sensePx < canvas.right - 4 && c.x - c.sensePx > canvas.left + 4 && c.y - c.sensePx > canvas.top + 4 && c.y + c.sensePx < canvas.bottom - 4) return c;
    }
    return null;
  });
  if (!target) throw new Error('no creature with a fully visible sense range');
  const ringX = target.x + target.sensePx;
  const before = await page.evaluate(([x, y]) => window.__viewer.brightnessAt(x!, y!), [ringX, target.y]);
  await page.mouse.click(target.x, target.y);
  await page.waitForSelector('#inspector:not([hidden])');
  const after = await page.evaluate(([x, y]) => window.__viewer.brightnessAt(x!, y!), [ringX, target.y]);
  const inspectorInfo = await page.evaluate(() => {
    const root = document.getElementById('inspector')!;
    return {
      id: Number(root.dataset['id']),
      presence: root.dataset['presence'],
      neurons: [0, 1, 2].map((layer) => root.querySelectorAll(`.neuron.layer-${layer}`).length),
      traits: root.querySelectorAll('.traits dt').length,
    };
  });
  const selectedShot = await shot(page, '3-selected');
  for (let i = 0; i < 5; i++) await page.click('#step-fwd');
  await waitTick(page, eventTicks[0]! + 5);
  await page.waitForFunction(() => !window.__viewer.state().busy);
  const followed = await state(page);
  const followedId = await page.evaluate(() => Number(document.getElementById('inspector')!.dataset['id']));
  const bar = (await page.locator('#seek').boundingBox())!;
  await page.mouse.click(bar.x + bar.width * 0.95, bar.y + bar.height / 2);
  await page.waitForFunction(() => window.__viewer.state().presence === 'dead');
  const fate = await page.locator('#inspector .fate').textContent();
  const deadShot = await shot(page, '3-selected-dead');
  record(
    '3 clicking a creature shows the inspector and its sense range',
    {
      inspectorShowsClicked: inspectorInfo.id === target.id && inspectorInfo.presence === 'alive',
      brainLayers: JSON.stringify(inspectorInfo.neurons) === '[11,8,2]',
      traitsListed: inspectorInfo.traits === 10,
      senseRingDrawn: after - before > 40,
      followsById: followed.selectedId === target.id && followedId === target.id && followed.presence === 'alive',
      deathIsShown: (fate ?? '').includes('死亡'),
    },
    { clickedId: target.id, inspector: inspectorInfo, ringBrightness: { before, after }, fate },
    [selectedShot, deadShot],
  );
  await page.click('#inspector .close');
  await page.waitForSelector('#inspector', { state: 'hidden' });

  const track = (await page.locator('#seek').boundingBox())!;
  const syncResults: Array<Record<string, unknown>> = [];
  let syncOk = true;
  for (const ratio of [0.5, 0.4113, 0.9]) {
    await page.mouse.click(track.x + track.width * ratio, track.y + track.height / 2);
    await page.waitForFunction(() => !window.__viewer.state().busy && window.__viewer.state().frameTick === Math.floor(window.__viewer.state().playhead));
    const s = await state(page);
    const tick = s.frameTick!;
    const expected = sampleAt(oracleStats, tick);
    const population = await readout(page, 'population');
    const diversity = await readout(page, 'diversity');
    const cursor = (await page.locator('#cursor').boundingBox())!;
    const cursorX = cursor.x + cursor.width / 2;
    const expectedX = track.x + 1 + ((track.width - 2) * tick) / smoke.ticks;
    const ok =
      Math.abs(tick - ratio * smoke.ticks) <= 3 &&
      (await domTick(page)) === tick &&
      population.tick === expected.tick &&
      population.text === expected.population.toLocaleString('en-US') &&
      diversity.text === expected.diversity.toFixed(3) &&
      Math.abs(cursorX - expectedX) <= 1.5;
    syncOk &&= ok;
    syncResults.push({ tick, sampleTick: population.tick, population: population.text, expectedPopulation: expected.population, diversity: diversity.text, cursorX, expectedX, ok });
  }
  const graphsDrawn = await page.$$eval('canvas.plot', (nodes) =>
    nodes.map((n) => {
      const c = n as HTMLCanvasElement;
      const data = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      let painted = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) painted++;
      return [c.dataset['graph'], painted] as const;
    }),
  );
  await page.selectOption('#trait', 'maxSpeed');
  const traitReadout = await readout(page, 'trait');
  const lastTick = (await state(page)).frameTick!;
  const traitExpected = sampleAt(oracleStats, lastTick).traits.maxSpeed;
  const syncShot = await shot(page, '4-graphs');
  record(
    '4 graphs follow the seek position',
    {
      readoutsMatchOracle: syncOk,
      allFiveGraphsPainted: graphsDrawn.length === 5 && graphsDrawn.every(([, painted]) => painted > 200),
      traitSwitches: traitReadout.text.startsWith(traitExpected.mean.toLocaleString('en-US', { maximumFractionDigits: 2 })),
    },
    { seeks: syncResults, graphsDrawn, traitReadout: traitReadout.text },
    [syncShot],
  );

  await page.click(`.event-mark[data-tick="${eventTicks[2]}"]`);
  await waitTick(page, eventTicks[2]!);
  await page.waitForFunction(() => !window.__viewer.state().busy);
  const hashBefore = await page.evaluate(() => window.__viewer.worldHash());
  const populationBefore = (await readout(page, 'population')).text;
  const savedShot = await shot(page, '6-before-save');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#save')]);
  await download.saveAs(SAVED);

  const batch = decode<BatchResult>(readFileSync(FIXTURE, 'utf8'));
  const expectedPoints = batch.runs.flatMap((run) => run.events).filter((e) => e.before !== null && e.before.population > 0);
  const eventsOmitted = batch.runs.some((run) => run.events.length < (batch.scenario.events?.length ?? 0));
  await page.setInputFiles('#file-input', FIXTURE);
  await page.waitForSelector('#batch:not([hidden]) .scatter');
  const batchInfo = await page.evaluate(() => ({
    panels: document.querySelectorAll('#batch .scatter').length,
    survived: document.querySelectorAll('#batch .scatter .point.survived').length,
    died: document.querySelectorAll('#batch .scatter .point.died').length,
    observeHidden: document.getElementById('observe')!.hidden === true,
  }));
  const batchShot = await shot(page, '5-batch');
  record(
    '5 batch view draws the fixture',
    {
      onePanelPerEvent: batchInfo.panels === (batch.scenario.events?.length ?? 0),
      survivedCount: batchInfo.survived === expectedPoints.filter((e) => e.survived).length,
      diedCount: batchInfo.died === expectedPoints.filter((e) => !e.survived).length,
      bothOutcomesPresent: batchInfo.survived > 0 && batchInfo.died > 0,
      groupsByEventDespiteOmittedOutcomes: eventsOmitted,
      replacesWorld: batchInfo.observeHidden,
    },
    { ...batchInfo, runs: batch.runs.length },
    [batchShot],
  );

  await page.goto(`${BASE}?scenario=extinction-demo&sim=${SIM}`);
  await page.waitForFunction(() => window.__viewer?.state().frameTick !== null);
  await page.setInputFiles('#file-input', SAVED);
  await page.waitForFunction(() => window.__viewer.state().scenario === 'smoke' && window.__viewer.state().frameTick === 0);
  const loaded = await state(page);
  await page.selectOption('#trait', 'maxSpeed');
  await page.click(`.event-mark[data-tick="${eventTicks[2]}"]`);
  await waitTick(page, eventTicks[2]!);
  await page.waitForFunction(() => !window.__viewer.state().busy);
  await page.waitForTimeout(400);
  const hashAfter = await page.evaluate(() => window.__viewer.worldHash());
  const populationAfter = (await readout(page, 'population')).text;
  const reloadedShot = await shot(page, '6-after-load');
  writeFileSync(`${SAVED}.gz`, gzipSync(readFileSync(SAVED)));
  await page.goto(`${BASE}?scenario=extinction-demo&sim=${SIM}`);
  await page.waitForFunction(() => window.__viewer?.state().frameTick !== null);
  await page.setInputFiles('#file-input', `${SAVED}.gz`);
  await page.waitForFunction(() => window.__viewer.state().scenario === 'smoke' && window.__viewer.state().frameTick === 0);
  await page.click(`.event-mark[data-tick="${eventTicks[2]}"]`);
  await waitTick(page, eventTicks[2]!);
  await page.waitForFunction(() => !window.__viewer.state().busy);
  const hashGzip = await page.evaluate(() => window.__viewer.worldHash());
  const screenDiff = await screenshotDiff(page, savedShot, reloadedShot);
  record(
    '6 save then load shows the same screen at the same tick',
    {
      loadedIsNotRecomputing: loaded.done && !loaded.playing && loaded.progressTicks.length === 1,
      sameTick: (await domTick(page)) === eventTicks[2],
      sameWorldPixels: hashAfter === hashBefore,
      sameWorldPixelsFromGzip: hashGzip === hashBefore,
      sameReadout: populationAfter === populationBefore && populationAfter !== '',
      sameScreenshots: screenDiff.sameSize && screenDiff.maxChannelDiff <= 2,
    },
    { tick: eventTicks[2], hashBefore, hashAfter, populationBefore, populationAfter, screenDiff, savedBytes: readFileSync(SAVED).length },
    [savedShot, reloadedShot],
  );

  await page.goto(`${BASE}?scenario=smoke&sim=dummy`);
  await page.waitForFunction(() => window.__viewer?.state().done && window.__viewer.state().frameTick !== null);
  await page.click('#play');
  await page.click(`.event-mark[data-tick="${eventTicks[0]}"]`);
  await waitTick(page, eventTicks[0]!);
  const crowd = await state(page);
  const times = (await page.evaluate(() => window.__viewer.drawTimes(60))).sort((a, b) => a - b);
  await page.click('#play');
  const playback = await page.evaluate(
    () =>
      new Promise<{ frames: number; ticks: number }>((resolve) => {
        const startTick = window.__viewer.state().frameTick ?? 0;
        const started = performance.now();
        let frames = 0;
        const count = () => {
          frames++;
          if (performance.now() - started < 2000) requestAnimationFrame(count);
          else resolve({ frames: frames / 2, ticks: ((window.__viewer.state().frameTick ?? 0) - startTick) / 2 });
        };
        requestAnimationFrame(count);
      }),
  );
  await page.click('#play');
  const crowdShot = await shot(page, '8-crowd');
  record(
    '8 a full population plays back smoothly',
    { fullPopulation: (crowd.population ?? 0) >= 1400, keepsFrameRate: playback.frames >= 30, keepsTickRate: Math.abs(playback.ticks - 60) <= 15 },
    { population: crowd.population, drawCallMsMedian: times[Math.floor(times.length / 2)], drawCallMsMax: times[times.length - 1], framesPerSecond: playback.frames, ticksPerSecond: playback.ticks },
    [crowdShot],
  );

  await page.goto(`${BASE}?scenario=extinction-demo&sim=${SIM}`);
  await page.waitForFunction(() => {
    const s = window.__viewer?.state();
    return s !== undefined && s.computedTick > 3000 && (s.frameTick ?? 0) > 30;
  });
  const computing = await state(page);
  const pending = await page.$$eval('.event-mark', (nodes) => nodes.map((n) => ({ tick: Number((n as HTMLElement).dataset['tick']) })));
  const computedWidth = await page.evaluate(() => {
    const track = document.getElementById('seek')!;
    return track.querySelector<HTMLElement>('.computed')!.getBoundingClientRect().width / track.getBoundingClientRect().width;
  });
  const computingShot = await shot(page, '9-computing');
  record(
    '9 uncomputed range still shows scheduled events',
    {
      stillComputing: !computing.done && computing.computedTick < 100000,
      marksAheadOfComputation: pending.some((m) => m.tick > computing.computedTick),
      computedRangeDrawn: computedWidth > 0 && computedWidth < 0.9,
    },
    { computedTick: computing.computedTick, marks: pending.length, computedWidth },
    [computingShot],
  );
}

mkdirSync(OUT, { recursive: true });
const vite = spawn('node_modules/.bin/vite', ['--port', String(PORT), '--strictPort'], { stdio: ['ignore', 'pipe', 'pipe'] });
let viteLog = '';
vite.stdout.on('data', (chunk) => (viteLog += String(chunk)));
vite.stderr.on('data', (chunk) => (viteLog += String(chunk)));
let browser: Browser | null = null;
let crashed: string | null = null;
try {
  await waitForServer();
  browser = await launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true });
  const page = await context.newPage();
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(String(error)));
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? 'unknown';
    // Why not count aborts as errors: terminating a replay worker cancels its in-flight wasm fetch, which the user never sees.
    (reason === 'net::ERR_ABORTED' ? abortedRequests : consoleErrors).push(`${reason} ${request.url()}`);
  });
  await run(page);
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.log(`FAIL run aborted: ${crashed}`);
} finally {
  await browser?.close();
  vite.kill();
}

record('7 no console errors', { none: consoleErrors.length === 0 }, { consoleErrors, abortedRequests }, []);
const pass = crashed === null && checks.every((check) => check.pass);
writeFileSync(`${OUT}/viewer-report.json`, JSON.stringify({ pass, crashed, checks, viteLog: crashed ? viteLog : undefined }, null, 2));
console.log(`${pass ? 'PASS' : 'FAIL'} viewer e2e → ${OUT}/viewer-report.json`);
process.exit(pass ? 0 : 1);
