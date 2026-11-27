import { mkdirSync, writeFileSync } from 'node:fs';
import { encode } from '../src/contract/codec.ts';
import type { BatchEventOutcome, BatchResult, BatchRun, PopulationSnapshot } from '../src/contract/replay.ts';
import { TRAITS, type Scenario, type TickStats, type TraitName } from '../src/contract/sim.ts';
import { createDummySim } from '../src/reference/dummy-sim.ts';

const SEEDS = Array.from({ length: 16 }, (_, i) => i + 1);

const scenario: Scenario = {
  schemaVersion: 1,
  name: 'viewer-batch-fixture',
  seed: 1,
  ticks: 5000,
  recording: { keyframeInterval: 500, statsInterval: 250 },
  params: { initialPopulation: 60, rescueUntilTick: 300, rescueMinPopulation: 10, maxPopulation: 400, maxAge: 1000 },
  events: [
    { kind: 'famine', atTick: 1000, durationTicks: 1500, foodGrowthMultiplier: 0.003 },
    { kind: 'regionWipe', atTick: 3200, x: 600, y: 400, radius: 700 },
  ],
};

function snapshotOf(s: TickStats): PopulationSnapshot {
  const traitSd = {} as Record<TraitName, number>;
  for (const name of TRAITS) traitSd[name] = s.traits[name].sd;
  return { tick: s.tick, population: s.population, speciesAlive: s.speciesAlive, diversity: s.diversity, traitSd };
}

function runSeed(seed: number): BatchRun {
  const sim = createDummySim({ ...scenario, seed });
  const stats: TickStats[] = [sim.stats()];
  let extinct = false;
  while (sim.tick < scenario.ticks && !extinct) {
    sim.step();
    extinct = sim.isExtinct();
    if (sim.tick % scenario.recording.statsInterval === 0 || sim.tick >= scenario.ticks || extinct) stats.push(sim.stats());
  }
  const endTick = sim.tick;
  const scheduled = sim.scheduledEvents();
  const events: BatchEventOutcome[] = scheduled.flatMap((e, i) => {
    const next = scheduled[i + 1];
    const window = stats.filter((s) => s.tick >= e.startTick && (next ? s.tick < next.startTick : true));
    if (window.length === 0) return [];
    let min = window[0]!;
    for (const s of window) if (s.population < min.population) min = s;
    const before = stats.findLast((s) => s.tick < e.startTick) ?? null;
    const recovered = before ? window.find((s) => s.tick > min.tick && s.population >= before.population) : undefined;
    return [
      {
        index: e.index,
        spec: e.spec,
        startTick: e.startTick,
        before: before ? snapshotOf(before) : null,
        minPopulationAfter: min.population,
        minPopulationTick: min.tick,
        survived: window[window.length - 1]!.population > 0,
        recoveredTick: recovered?.tick ?? null,
      },
    ];
  });
  return { seed, endTick, endReason: extinct ? 'extinct' : 'completed', finalPopulation: stats[stats.length - 1]!.population, events, stats };
}

const result: BatchResult = {
  schemaVersion: 1,
  kind: 'ikimono-batch',
  scenario,
  createdAt: '2026-11-28T00:00:00.000Z',
  engine: 'reference-dummy (e2e/viewer-make-fixture.ts)',
  runs: SEEDS.map(runSeed),
};

mkdirSync('e2e/viewer-fixtures', { recursive: true });
writeFileSync('e2e/viewer-fixtures/batch.json', encode(result));
for (const run of result.runs) {
  console.log(run.seed, run.endReason, run.endTick, run.events.map((e) => `${e.before?.diversity.toFixed(3)}/${e.minPopulationAfter}/${e.survived}`).join('  '));
}
