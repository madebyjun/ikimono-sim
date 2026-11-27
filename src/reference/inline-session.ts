import { decode, encode } from '../contract/codec.ts';
import type {
  CreateOptions,
  ProgressInfo,
  ReplayService,
  ReplaySession,
  SessionFile,
  SessionMeta,
} from '../contract/replay.ts';
import {
  SCHEMA_VERSION,
  type Scenario,
  type Sim,
  type SimChoice,
  type SimEvent,
  type SimFactory,
  type SimSnapshot,
  type SpeciesRecord,
  type TickStats,
} from '../contract/sim.ts';

const TICKS_PER_CHUNK = 200;

function lastKeyframeAtOrBefore(keyframes: SimSnapshot[], tick: number): SimSnapshot {
  let lo = 0;
  let hi = keyframes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (keyframes[mid]!.tick <= tick) lo = mid;
    else hi = mid - 1;
  }
  return keyframes[lo]!;
}

function makeSession(
  factory: SimFactory,
  meta: SessionMeta,
  keyframes: SimSnapshot[],
  stats: TickStats[],
  events: SimEvent[],
  initialSpecies: SpeciesRecord[],
  initialProgress: ProgressInfo,
  head: Sim | null,
): ReplaySession {
  const cursor = factory(meta.scenario);
  let progress = initialProgress;
  let species = initialSpecies;
  let disposed = false;
  const listeners = new Set<(p: ProgressInfo) => void>();

  function seek(tick: number): Sim {
    if (tick < 0 || tick > progress.computedTick) throw new Error(`tick ${tick} is outside 0..${progress.computedTick}`);
    const interval = meta.scenario.recording.keyframeInterval;
    if (cursor.tick > tick || tick - cursor.tick > interval) cursor.restore(lastKeyframeAtOrBefore(keyframes, tick));
    while (cursor.tick < tick) cursor.step();
    return cursor;
  }

  async function run(): Promise<void> {
    if (head === null) return;
    const { ticks, recording } = meta.scenario;
    try {
      while (!disposed && !progress.done) {
        for (let i = 0; i < TICKS_PER_CHUNK; i++) {
          events.push(...head.step());
          const tick = head.tick;
          const extinct = head.isExtinct();
          const last = tick >= ticks || extinct;
          if (tick % recording.statsInterval === 0 || last) stats.push(head.stats());
          if (tick % recording.keyframeInterval === 0) keyframes.push(head.snapshot());
          if (last) {
            progress = { computedTick: tick, endTick: ticks, done: true, endReason: extinct ? 'extinct' : 'completed', error: null };
            break;
          }
          progress = { ...progress, computedTick: tick };
        }
        species = [...head.species()];
        for (const listener of listeners) listener(progress);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } catch (error) {
      progress = { ...progress, done: true, endReason: 'error', error: String(error) };
      for (const listener of listeners) listener(progress);
    }
  }

  void run();

  return {
    meta,
    progress: () => progress,
    onProgress(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    frameAt: async (tick) => seek(tick).renderFrame(),
    inspect: async (tick, id) => seek(tick).inspect(id),
    stats: async () => stats,
    events: async () => events,
    species: async () => species,
    async save() {
      const file: SessionFile = {
        schemaVersion: SCHEMA_VERSION,
        kind: 'ikimono-session',
        meta,
        progress,
        keyframes,
        stats,
        events,
        species,
      };
      return new TextEncoder().encode(encode(file));
    },
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
}

export function createReferenceService(factories: Partial<Record<SimChoice, SimFactory>>): ReplayService {
  function factoryFor(choice: SimChoice): SimFactory {
    const factory = factories[choice];
    if (!factory) throw new Error(`no ${choice} sim in the reference service`);
    return factory;
  }

  return {
    async create(scenario: Scenario, options?: CreateOptions) {
      const choice = options?.sim ?? 'real';
      const factory = factoryFor(choice);
      const head = factory(scenario);
      const meta: SessionMeta = {
        scenario,
        params: { ...head.params },
        scheduledEvents: [...head.scheduledEvents()],
        sim: choice,
        engine: 'reference-inline',
      };
      const progress: ProgressInfo = { computedTick: 0, endTick: scenario.ticks, done: false, endReason: null, error: null };
      return makeSession(factory, meta, [head.snapshot()], [head.stats()], [], [...head.species()], progress, head);
    },
    async load(bytes: Uint8Array, options?: CreateOptions) {
      const file = decode<SessionFile>(new TextDecoder().decode(bytes));
      if (file.kind !== 'ikimono-session' || file.schemaVersion !== SCHEMA_VERSION) throw new Error('not an ikimono session file');
      const factory = factoryFor(options?.sim ?? file.meta.sim);
      return makeSession(factory, file.meta, file.keyframes, file.stats, file.events, file.species, file.progress, null);
    },
  };
}
