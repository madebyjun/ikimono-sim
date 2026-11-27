import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { BatchResult } from '../src/contract/replay.ts';
import type { ScheduledEvent, Scenario, Sim, SimChoice, SimEvent, SimParams, TickStats } from '../src/contract/sim.ts';
import type { Check, ReplayE2E } from './replay-page.ts';
import { createShapeChecker, SHAPES } from './replay-shapes.ts';

const root = resolve(import.meta.dirname, '..');
const PORT = 5174;
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const sim = (flag('--sim') ?? 'dummy') as SimChoice;
if (sim !== 'dummy' && sim !== 'real') throw new Error('usage: node e2e/replay.ts [--sim real|dummy] [--metrics-ticks N] [--skip-metrics]');
const metricsTicks = Number(flag('--metrics-ticks') ?? 100000);
const skipMetrics = argv.includes('--skip-metrics');
const targetDir = resolve(root, process.env['CARGO_TARGET_DIR'] ?? 'target/b');
const env = { ...process.env, CARGO_TARGET_DIR: targetDir };
const outDir = join(root, 'e2e/out');
const artifact = (name: string): string => join(outDir, `replay-${sim}-${name}`);
const relative = (path: string): string => path.slice(root.length + 1);
mkdirSync(outDir, { recursive: true });

const sections: Array<{ criterion: string; checks: Check[] }> = [];
function section(criterion: string): { add(name: string, passed: boolean, detail: string): void; push(checks: Check[]): void } {
  const checks: Check[] = [];
  sections.push({ criterion, checks });
  const log = (c: Check): void => console.log(`${c.passed ? 'PASS' : 'FAIL'} ${c.name} — ${c.detail}`);
  console.log(`\n== ${criterion}`);
  return {
    add(name, passed, detail) {
      checks.push({ name, passed, detail });
      log(checks[checks.length - 1]!);
    },
    push(more) {
      checks.push(...more);
      more.forEach(log);
    },
  };
}

function run(command: string, args: string[], allowFailure = false): { status: number; stdout: string; stderr: string; ms: number } {
  const started = performance.now();
  const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const status = result.status ?? 1;
  if (status !== 0 && !allowFailure) throw new Error(`${command} ${args.join(' ')} failed (${status}):\n${result.stdout}\n${result.stderr}`);
  return { status, stdout: result.stdout, stderr: result.stderr, ms: performance.now() - started };
}

function fnv1a64(bytes: Uint8Array): string {
  let h = 0xcbf29ce484222325n;
  for (const b of bytes) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h.toString(16).padStart(16, '0');
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const writeJson = (path: string, value: unknown): void => writeFileSync(path, JSON.stringify(value, null, 2));

console.log(`replay E2E, sim=${sim}, CARGO_TARGET_DIR=${relative(targetDir)}`);
run('node', ['scripts/build-wasm.ts', ...(sim === 'real' ? ['--real'] : [])]);
run('cargo', ['build', '--release', '-p', 'sim-cli', ...(sim === 'real' ? ['--features', 'real'] : [])]);
const cliPath = join(targetDir, 'release/sim-cli');
const cli = (args: string[], allowFailure = false): ReturnType<typeof run> => run(cliPath, args, allowFailure);
const types = run(join(root, 'node_modules/.bin/tsc'), ['-p', 'e2e/replay-tsconfig.json'], true);

const { loadSim } = await import('../src/engine/index.ts');
const factory = await loadSim(sim);

interface RunResult {
  scenario: Scenario;
  params: SimParams;
  scheduledEvents: ScheduledEvent[];
  summary: { endTick: number; endReason: string; finalPopulation: number; finalHash: string };
  keyframeHashes: Array<[number, string]>;
  stats: TickStats[];
  events: SimEvent[];
  species: unknown[];
}

const smoke = readJson<Scenario>(join(root, 'scenarios/smoke.json'));
const smokeRunPath = artifact('run-smoke.json');
cli(['run', 'scenarios/smoke.json', '--sim', sim, '--out', smokeRunPath]);
const smokeRun = readJson<RunResult>(smokeRunPath);

const eventsScenario: Scenario = {
  schemaVersion: 1,
  name: 'replay-events',
  seed: 7,
  ticks: 3000,
  recording: { keyframeInterval: 500, statsInterval: 50 },
  params: smokeRun.params,
  tuning: { foodEnergy: 4 },
  events: [
    { kind: 'temperatureShift', atTick: 300, delta: -3, rampTicks: 100, durationTicks: null },
    { kind: 'temperatureShift', atTick: 900, delta: 4, rampTicks: 50, durationTicks: 200 },
    { kind: 'famine', atTick: 1500, durationTicks: 300, foodGrowthMultiplier: 0.2 },
    { kind: 'regionWipe', atTick: 2200, x: 600, y: 400, radius: 200 },
  ],
  randomEvents: { startTick: 600, endTick: 2800, meanIntervalTicks: 500, kinds: ['temperatureShift', 'famine', 'regionWipe'], severity: [0.3, 1.0] },
};
const eventsScenarioPath = artifact('scenario-events.json');
writeJson(eventsScenarioPath, eventsScenario);
const eventsRunPath = artifact('run-events.json');
cli(['run', eventsScenarioPath, '--sim', sim, '--out', eventsRunPath]);

function recordInWasm(scenario: Scenario): { sim: Sim; keyframeHashes: Array<[number, string]>; stats: TickStats[]; events: SimEvent[]; finalHash: string } {
  const head = factory(scenario);
  const keyframeHashes: Array<[number, string]> = [[0, fnv1a64(head.snapshot().state as Uint8Array)]];
  const stats = [head.stats()];
  const events: SimEvent[] = [];
  for (;;) {
    events.push(...head.step());
    const last = head.tick >= scenario.ticks || head.isExtinct();
    if (head.tick % scenario.recording.statsInterval === 0 || last) stats.push(head.stats());
    if (head.tick % scenario.recording.keyframeInterval === 0) keyframeHashes.push([head.tick, fnv1a64(head.snapshot().state as Uint8Array)]);
    if (last) break;
  }
  return { sim: head, keyframeHashes, stats, events, finalHash: fnv1a64(head.snapshot().state as Uint8Array) };
}

const parity = section('1. native and WASM agree');
const parityArtifact: unknown[] = [];
let eventsWasm: ReturnType<typeof recordInWasm> | null = null;
for (const [scenario, path] of [[smoke, smokeRunPath], [eventsScenario, eventsRunPath]] as const) {
  const native = readJson<RunResult>(path);
  const wasm = recordInWasm(scenario);
  if (scenario === eventsScenario) eventsWasm = wasm;
  const firstDiff = native.keyframeHashes.findIndex((k, i) => k[0] !== wasm.keyframeHashes[i]?.[0] || k[1] !== wasm.keyframeHashes[i]?.[1]);
  parity.add(
    `${scenario.name}: keyframe hashes`,
    firstDiff < 0 && native.keyframeHashes.length === wasm.keyframeHashes.length,
    firstDiff < 0 ? `${native.keyframeHashes.length} keyframes up to tick ${native.summary.endTick} (${native.summary.endReason})` : `first difference at keyframe tick ${native.keyframeHashes[firstDiff]?.[0]}`,
  );
  parity.add(`${scenario.name}: final state hash`, native.summary.finalHash === wasm.finalHash, `${native.summary.finalHash} at tick ${native.summary.endTick}`);
  parity.add(`${scenario.name}: stats JSON`, JSON.stringify(native.stats) === JSON.stringify(wasm.stats), `${native.stats.length} samples`);
  parity.add(`${scenario.name}: events and species JSON`, JSON.stringify([native.events, native.species]) === JSON.stringify([wasm.events, wasm.sim.species()]), `${native.events.length} events, ${native.species.length} species`);
  parityArtifact.push({ scenario: scenario.name, native: { keyframeHashes: native.keyframeHashes, finalHash: native.summary.finalHash }, wasm: { keyframeHashes: wasm.keyframeHashes, finalHash: wasm.finalHash } });
}
writeJson(artifact('parity.json'), parityArtifact);

const shapes = section('2. Rust JSON has the key sets of the TS types');
shapes.add('descriptors are exhaustive for the TS types (tsc)', types.status === 0, types.status === 0 ? 'tsc -p e2e/replay-tsconfig.json' : types.stdout.slice(0, 600));
const recordPath = artifact('record-events.json');
// Why not a .json.gz name: the dev server sends such a file with Content-Encoding: gzip, the browser inflates
// it, and the gzip branch of load() would never run.
const recordGzPath = artifact('record-events-gzip.bin');
const batchPath = artifact('batch-events.json');
cli(['record', eventsScenarioPath, '--sim', sim, '--out', recordPath]);
cli(['record', eventsScenarioPath, '--sim', sim, '--gzip', '--out', recordGzPath]);
cli(['batch', eventsScenarioPath, '--sim', sim, '--seeds', '1-6', '--threads', '4', '--out', batchPath]);
const checker = createShapeChecker();
checker.check('SessionFile', readJson(recordPath), SHAPES.sessionFile);
checker.check('BatchResult', readJson(batchPath), SHAPES.batchResult);
checker.check('scenario', readJson<{ scenario: unknown }>(eventsRunPath).scenario, SHAPES.scenario);
{
  const probe = factory(eventsScenario);
  checker.check('wasm.params', probe.params, SHAPES.params);
  checker.check('wasm.scheduledEvents', probe.scheduledEvents(), SHAPES.scheduledEvents);
  const events: SimEvent[] = [];
  while (probe.tick < eventsScenario.ticks && !probe.isExtinct()) {
    events.push(...probe.step());
    if (probe.tick % 250 === 0) {
      checker.check('wasm.stats', probe.stats(), SHAPES.stats);
      checker.check('wasm.species', probe.species(), SHAPES.species);
      const ids = probe.renderFrame().creatures.id;
      for (const id of [ids[0], ids[ids.length - 1]]) if (id !== undefined) checker.check('wasm.inspection', probe.inspect(id), SHAPES.inspection);
    }
  }
  checker.check('wasm.events', events, SHAPES.events);
}
const shapeReport = checker.report();
writeJson(artifact('shapes.json'), shapeReport);
shapes.add('scenario, stats, events, species, inspection, SessionFile, BatchResult', shapeReport.mismatches.length === 0, shapeReport.mismatches.length === 0 ? `${shapeReport.checkedObjects} objects compared` : shapeReport.mismatches.slice(0, 8).join(' | '));
console.log(`     not exercised by this engine and scenario (${shapeReport.notExercised.length}): ${shapeReport.notExercised.join('; ') || 'none'}`);

const cliChecks = section('CLI behaviour');
{
  const again = artifact('run-events-again.json');
  cli(['run', eventsScenarioPath, '--sim', sim, '--out', again]);
  cliChecks.add('run: same input, same bytes', readFileSync(again).equals(readFileSync(eventsRunPath)), relative(eventsRunPath));
  const stripped = (path: string): string => JSON.stringify({ ...readJson<BatchResult>(path), createdAt: '', engine: '' });
  const single = artifact('batch-events-1thread.json');
  cli(['batch', eventsScenarioPath, '--sim', sim, '--seeds', '1-6', '--threads', '1', '--out', single]);
  const batch = readJson<BatchResult>(batchPath);
  cliChecks.add('batch: 1 thread and 4 threads give the same result', stripped(single) === stripped(batchPath), `${batch.runs.length} runs, seeds ${batch.runs.map((r) => r.seed).join(',')}`);
  const seedSeven = artifact('batch-events-seed7.json');
  cli(['batch', eventsScenarioPath, '--sim', sim, '--seeds', '7-7', '--out', seedSeven]);
  const native = readJson<RunResult>(eventsRunPath);
  const runSeven = readJson<BatchResult>(seedSeven).runs[0]!;
  cliChecks.add('batch run equals `run` for the same seed', JSON.stringify(runSeven.stats) === JSON.stringify(native.stats) && runSeven.endTick === native.summary.endTick, `seed 7, ${runSeven.events.length} event outcomes`);
  const expectedOutcomes = native.scheduledEvents.flatMap((event, i) => {
    const windowEnd = native.scheduledEvents[i + 1]?.startTick ?? Infinity;
    const window = native.stats.filter((s) => s.tick >= event.startTick && s.tick < windowEnd);
    if (window.length === 0) return [];
    const before = native.stats.findLast((s) => s.tick < event.startTick) ?? null;
    const minPopulationAfter = Math.min(...window.map((s) => s.population));
    const minPopulationTick = window.find((s) => s.population === minPopulationAfter)!.tick;
    const recoveredTick =
      before === null
        ? null
        : minPopulationAfter >= before.population
          ? event.startTick
          : (window.find((s) => s.tick > minPopulationTick && s.population >= before.population)?.tick ?? null);
    return [
      {
        index: event.index,
        spec: event.spec,
        startTick: event.startTick,
        before:
          before === null
            ? null
            : {
                tick: before.tick,
                population: before.population,
                speciesAlive: before.speciesAlive,
                diversity: before.diversity,
                traitSd: Object.fromEntries(Object.entries(before.traits).map(([name, t]) => [name, t.sd])),
              },
        minPopulationAfter,
        minPopulationTick,
        survived: window[window.length - 1]!.population > 0,
        recoveredTick,
      },
    ];
  });
  cliChecks.add(
    'batch: event outcomes follow the aggregation rules of contract.md',
    JSON.stringify(runSeven.events) === JSON.stringify(expectedOutcomes),
    runSeven.events.map((e) => `#${e.index}@${e.startTick} before=${e.before?.population ?? 'none'} min=${e.minPopulationAfter}@${e.minPopulationTick} recovered=${e.recoveredTick ?? 'never'}`).join('; '),
  );
  if (eventsWasm) {
    const file = readJson<{ keyframes: Array<{ tick: number }>; stats: TickStats[] }>(recordPath);
    cliChecks.add('record: keyframes and stats line up with the WASM recorder', file.keyframes.length === eventsWasm.keyframeHashes.length && JSON.stringify(file.stats) === JSON.stringify(eventsWasm.stats), `${file.keyframes.length} keyframes, ${file.stats.length} stats`);
  }
  const check = cli(['check', eventsScenarioPath, '--sim', sim, '--out', artifact('determinism.json')], true);
  cliChecks.add('check: contract::harness passes', check.status === 0, check.stdout.trim().split('\n').pop() ?? '');
  const other: SimChoice = sim === 'dummy' ? 'real' : 'dummy';
  if (sim === 'dummy') {
    const wasmReal = await loadSim(other).then(() => null, (e: unknown) => String(e));
    const cliReal = cli(['run', 'scenarios/smoke.json', '--sim', 'real', '--out', artifact('run-other.json')], true);
    if (wasmReal === null && cliReal.status === 0) cliChecks.add('real engine without the feature', true, 'skipped: this build has the real engine compiled in');
    else cliChecks.add('choosing real in a build without it fails with an explanation', (wasmReal ?? '').includes('real engine') && cliReal.status === 1 && cliReal.stderr.includes('real engine'), `wasm: ${wasmReal ?? 'loaded'} | cli: ${cliReal.stderr.trim()}`);
  }
  {
    const sets = ['--set', 'params.maxPopulation=900', '--set', 'params.foodGrowthRate=0.02', '--set', 'params.predationEnabled=false', '--set', 'tuning.moveCost=0.002'];
    const expectParams = { ...smoke.params, maxPopulation: 900, foodGrowthRate: 0.02, predationEnabled: false };
    const expectTuning = { ...smoke.tuning, moveCost: 0.002 };
    const reflects = (scenario: Scenario): boolean =>
      JSON.stringify(Object.entries(scenario.params ?? {}).sort()) === JSON.stringify(Object.entries(expectParams).sort()) &&
      JSON.stringify(scenario.tuning) === JSON.stringify(expectTuning);
    const paths = { run: artifact('set-run.json'), batch: artifact('set-batch.json'), record: artifact('set-record.json') };
    cli(['run', 'scenarios/smoke.json', '--sim', sim, ...sets, '--out', paths.run]);
    cli(['batch', 'scenarios/smoke.json', '--sim', sim, '--seeds', '1-2', ...sets, '--out', paths.batch]);
    cli(['record', 'scenarios/smoke.json', '--sim', sim, '--ticks', '600', ...sets, '--out', paths.record]);
    const setRun = readJson<RunResult>(paths.run);
    const setBatch = readJson<BatchResult>(paths.batch);
    const setRecord = readJson<{ meta: { scenario: Scenario; params: SimParams } }>(paths.record);
    cliChecks.add('--set: the output scenario carries the overrides (run, batch, record)', reflects(setRun.scenario) && reflects(setBatch.scenario) && reflects(setRecord.meta.scenario), JSON.stringify(setRun.scenario.params));
    cliChecks.add(
      '--set: the overrides reach the engine',
      setRun.params.maxPopulation === 900 && setRun.params.foodGrowthRate === 0.02 && setRecord.meta.params.maxPopulation === 900 && setRun.summary.finalHash !== smokeRun.summary.finalHash && JSON.stringify(setBatch.runs[0]!.stats) === JSON.stringify(setRun.stats),
      `maxPopulation ${setRun.params.maxPopulation}, final hash ${setRun.summary.finalHash} (was ${smokeRun.summary.finalHash}), batch seed 1 equals run`,
    );
    const setCheck = cli(['check', 'scenarios/smoke.json', '--sim', sim, '--seed', '3', '--ticks', '600', ...sets, '--out', artifact('set-determinism.json')], true);
    cliChecks.add('--set and --seed: check accepts them', setCheck.status === 0 && readJson<{ seed: number }>(artifact('set-determinism.json')).seed === 3, setCheck.stdout.trim().split('\n').pop() ?? '');
    const rejected: string[] = [];
    const cases: Array<[string, string]> = [['params.noSuchParam=1', 'noSuchParam'], ['params.maxPopulation=1.5', 'maxPopulation'], ['params.predationEnabled=1', 'predationEnabled'], ['tuning.moveCost=abc', 'moveCost'], ['seed=1', 'seed=1']];
    if (sim === 'real') cases.push(['tuning.noSuchTuningKey=1', 'noSuchTuningKey']);
    for (const command of ['run', 'batch', 'record', 'check']) {
      for (const [set, mention] of cases) {
        const result = cli([command, 'scenarios/smoke.json', '--sim', sim, ...(command === 'batch' ? ['--seeds', '1-2'] : []), '--set', set, '--out', artifact('set-rejected.json')], true);
        if (result.status !== 2 || !result.stderr.includes(mention)) rejected.push(`${command} --set ${set} -> exit ${result.status}: ${result.stderr.trim()}`);
      }
    }
    cliChecks.add('--set: an unknown name or a value of the wrong type exits with 2 and names it', rejected.length === 0, rejected.length === 0 ? `${cases.length} cases on each of run, batch, record, check` : rejected.slice(0, 3).join(' | '));
  }
  const usage = cli(['batch', eventsScenarioPath], true);
  cliChecks.add('usage errors exit with 2', usage.status === 2, usage.stderr.split('\n')[0] ?? '');
}

let vite: ChildProcess | null = null;
const stopVite = (): void => {
  vite?.kill('SIGTERM');
  vite = null;
};
process.on('exit', stopVite);

async function startVite(): Promise<string> {
  const base = `http://localhost:${PORT}`;
  let log = '';
  const child = spawn(join(root, 'node_modules/.bin/vite'), ['--port', String(PORT), '--strictPort'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  vite = child;
  child.stdout?.on('data', (chunk: Buffer) => (log += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString()));
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(`vite exited (${child.exitCode}); is port ${PORT} in use?\n${log}`);
    if (await fetch(`${base}/e2e/replay-page.html`).then((r) => r.ok, () => false)) return base;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`vite did not answer on ${base}\n${log}`);
}

let metrics: Record<string, unknown> | null = null;
try {
  const base = await startVite();
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text());
  });
  await page.goto(`${base}/e2e/replay-page.html`);
  await page.waitForFunction(() => document.title === 'ready', undefined, { timeout: 30_000 });
  type Api = { replayE2E: ReplayE2E };

  const browserSection = section('3. worker ReplayService equals the inline reference in the browser');
  const browserArtifact: Record<string, unknown> = {};
  for (const scenario of [smoke, eventsScenario]) {
    const result = await page.evaluate((config) => (globalThis as unknown as Api).replayE2E.compare(config), { scenario, sim, seed: 20261128, playbackTicks: 1300, seeks: 200 });
    browserSection.push(result.checks.map((c) => ({ ...c, name: `${scenario.name}: ${c.name}` })));
    browserArtifact[scenario.name] = result;
  }

  if (sim === 'dummy') {
    const outcome = await page.evaluate((scenario) => (globalThis as unknown as Api).replayE2E.createWithDefaultSim(scenario), smoke);
    if (outcome.error === null) browserSection.add('replay.create() without options picks the real engine', outcome.sim === 'real', 'this build has the real engine compiled in');
    else browserSection.add('replay.create() without options rejects with an explanation when real is not built', outcome.error.includes('real engine'), outcome.error);
  }

  const loadSection = section('4. a CLI recording loads and seeks in the browser');
  for (const path of [recordPath, recordGzPath]) {
    const gz = path === recordGzPath;
    const result = await page.evaluate((config) => (globalThis as unknown as Api).replayE2E.loadAndCompare(config), { url: `${base}/${relative(path)}`, scenario: eventsScenario, sim, seed: 4, seeks: 120, withReference: true });
    const label = gz ? 'gzip' : 'plain';
    loadSection.push(result.checks.map((c) => ({ ...c, name: `${label}: ${c.name}` })));
    loadSection.add(`${label}: the browser received ${gz ? 'gzip' : 'JSON'} bytes`, gz ? result.magic[0] === 0x1f && result.magic[1] === 0x8b : result.magic[0] === 0x7b, `first bytes ${result.magic.map((b) => b.toString(16)).join(' ')}, ${result.fileBytes} bytes on the wire, ${statSync(path).size} on disk`);
    browserArtifact[`load-${label}`] = result;
  }

  if (!skipMetrics) {
    const measureSection = section(`5. measurements (${metricsTicks} ticks, reported, not gated)`);
    const metricsScenario: Scenario = { ...readJson<Scenario>(join(root, 'scenarios/default.json')), name: 'replay-metrics', ticks: metricsTicks };
    const metricsScenarioPath = artifact('scenario-metrics.json');
    writeJson(metricsScenarioPath, metricsScenario);
    const cliRecord: Record<string, unknown> = {};
    for (const suffix of ['.json', '.json.gz']) {
      const path = artifact(`record-metrics${suffix}`);
      const result = cli(['record', metricsScenarioPath, '--sim', sim, '--out', path]);
      cliRecord[suffix === '.json' ? 'plain' : 'gzip'] = { bytes: statSync(path).size, wallMs: Math.round(result.ms), stdout: result.stdout.trim() };
    }
    const browserMetrics = await page.evaluate((config) => (globalThis as unknown as Api).replayE2E.measure(config), { scenario: metricsScenario, sim, seed: 99, seeks: 300, playbackFrames: 2000 });
    const big = await page.evaluate((config) => (globalThis as unknown as Api).replayE2E.loadAndCompare(config), { url: `${base}/${relative(artifact('record-metrics.json'))}`, scenario: metricsScenario, sim, seed: 5, seeks: 40, withReference: false });
    measureSection.push(big.checks.map((c) => ({ ...c, name: `${metricsTicks}-tick CLI recording: ${c.name}` })));
    metrics = { browser: browserMetrics, cliRecord, cliRecordingLoadedInBrowser: { fileBytes: big.fileBytes, loadMs: big.loadMs, straightRunMs: big.straightRunMs } };
    writeJson(artifact('metrics.json'), metrics);
    console.log(JSON.stringify(metrics, null, 2));
  }

  writeJson(artifact('browser.json'), browserArtifact);
  section('browser console').add('no page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | ') || 'clean');
  await browser.close();
} finally {
  stopVite();
}

const failed = sections.flatMap((s) => s.checks.filter((c) => !c.passed).map((c) => `${s.criterion}: ${c.name}`));
writeJson(artifact('report.json'), { sim, passed: failed.length === 0, failed, sections, notExercised: shapeReport.notExercised, metrics });
console.log(`\n${failed.length === 0 ? 'PASS' : 'FAIL'} ${sections.reduce((n, s) => n + s.checks.length, 0)} checks, ${failed.length} failed -> ${relative(artifact('report.json'))}`);
process.exit(failed.length === 0 ? 0 : 1);
