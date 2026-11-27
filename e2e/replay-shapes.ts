import type { BatchResult, SessionFile } from '../src/contract/replay.ts';
import type {
  CreatureInspection,
  EnvEventSpec,
  Scenario,
  ScheduledEvent,
  SimEvent,
  SimParams,
  SpeciesRecord,
  TickStats,
  TraitName,
} from '../src/contract/sim.ts';

type Leaf = number | string | boolean | Float64Array | Float32Array | Int32Array | Uint32Array | Uint8Array;
type Tagged = EnvEventSpec | SimEvent;

type Fields<T> = { [K in keyof T]-?: undefined extends T[K] ? { $optional: Shape<T[K]> } : Shape<T[K]> };

// Why not plain key lists checked only at run time: nothing would tie them to src/contract, and they would
// drift. As mapped types, `tsc` rejects a descriptor with a missing or an extra key.
export type Shape<T> = ShapeOf<NonNullable<T>>;
type ShapeOf<T> = [T] extends [Leaf]
  ? 'leaf'
  : T extends readonly (infer E)[]
    ? [NonNullable<E>] extends [Leaf | readonly Leaf[]]
      ? 'leaf'
      : readonly [Shape<E>]
    : [T] extends [Tagged]
      ? { $union: { [K in T['kind']]: Fields<Extract<T, { kind: K }>> } }
      : string extends keyof T
        ? { $record: Shape<T[keyof T]> }
        : Fields<T>;

const L = 'leaf';

const simParams: Shape<SimParams> = {
  worldWidth: L,
  worldHeight: L,
  foodCellSize: L,
  foodMaxPerCell: L,
  foodGrowthRate: L,
  fertilityScale: L,
  initialPopulation: L,
  maxPopulation: L,
  rescueUntilTick: L,
  rescueMinPopulation: L,
  baseTemperature: L,
  seasonAmplitude: L,
  seasonPeriodTicks: L,
  latitudeGradient: L,
  maturityAge: L,
  maxAge: L,
  maxTurnRate: L,
  mutationRate: L,
  mutationScale: L,
  speciesThreshold: L,
  speciesRefreshTicks: L,
  predationEnabled: L,
};

function allOptional<S extends Record<string, unknown>>(shape: S): { [K in keyof S]: { $optional: S[K] } } {
  return Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, { $optional: value }])) as { [K in keyof S]: { $optional: S[K] } };
}

function perTrait<S>(shape: S): Record<TraitName, S> {
  return {
    size: shape,
    maxSpeed: shape,
    senseRange: shape,
    optimalTemp: shape,
    tempTolerance: shape,
    reproThreshold: shape,
    offspringInvestment: shape,
    hue: shape,
    matePickiness: shape,
    diet: shape,
  };
}

const envEventSpec: Shape<EnvEventSpec> = {
  $union: {
    temperatureShift: { kind: L, atTick: L, delta: L, rampTicks: L, durationTicks: L },
    famine: { kind: L, atTick: L, durationTicks: L, foodGrowthMultiplier: L },
    regionWipe: { kind: L, atTick: L, x: L, y: L, radius: L },
  },
};

const scenario: Shape<Scenario> = {
  schemaVersion: L,
  name: L,
  seed: L,
  ticks: L,
  recording: { keyframeInterval: L, statsInterval: L },
  params: { $optional: allOptional(simParams) },
  tuning: { $optional: { $record: L } },
  events: { $optional: [envEventSpec] },
  randomEvents: { $optional: { startTick: L, endTick: L, meanIntervalTicks: L, kinds: L, severity: L } },
};

const scheduledEvent: Shape<ScheduledEvent> = { index: L, startTick: L, endTick: L, spec: envEventSpec, random: L };

const simEvent: Shape<SimEvent> = {
  $union: {
    envEventStart: { tick: L, kind: L, eventIndex: L },
    envEventEnd: { tick: L, kind: L, eventIndex: L },
    speciesBorn: { tick: L, kind: L, speciesId: L, parentSpeciesId: L },
    speciesExtinct: { tick: L, kind: L, speciesId: L },
    rescueEnded: { tick: L, kind: L },
    populationExtinct: { tick: L, kind: L },
  },
};

const tickStats: Shape<TickStats> = {
  tick: L,
  population: L,
  speciesAlive: L,
  totalBirths: L,
  totalDeaths: L,
  deathsByCause: { starvation: L, oldAge: L, temperature: L, wipe: L, predation: L },
  totalImmigrants: L,
  totalFoodEaten: L,
  totalDistance: L,
  foodStanding: L,
  temperatureGlobal: L,
  meanAge: L,
  meanEnergy: L,
  meanGeneration: L,
  maxGeneration: L,
  diversity: L,
  traits: perTrait({ mean: L, sd: L } as const),
  speciesCounts: L,
};

const speciesRecord: Shape<SpeciesRecord> = { id: L, parentId: L, bornTick: L, extinctTick: L, hue: L, founderId: L };

const inspection: Shape<CreatureInspection> = {
  tick: L,
  id: L,
  speciesId: L,
  parents: L,
  generation: L,
  x: L,
  y: L,
  hx: L,
  hy: L,
  radius: L,
  energy: L,
  maxEnergy: L,
  age: L,
  mature: L,
  temperatureHere: L,
  traits: perTrait(L),
  genome: L,
  brain: { inputs: L, hidden: L, outputs: L },
};

const sessionFile: Shape<SessionFile> = {
  schemaVersion: L,
  kind: L,
  meta: { scenario, params: simParams, scheduledEvents: [scheduledEvent], sim: L, engine: L },
  progress: { computedTick: L, endTick: L, done: L, endReason: L, error: L },
  keyframes: [{ schemaVersion: L, tick: L, state: L }],
  stats: [tickStats],
  events: [simEvent],
  species: [speciesRecord],
};

const batchResult: Shape<BatchResult> = {
  schemaVersion: L,
  kind: L,
  scenario,
  createdAt: L,
  engine: L,
  runs: [
    {
      seed: L,
      endTick: L,
      endReason: L,
      finalPopulation: L,
      events: [
        {
          index: L,
          spec: envEventSpec,
          startTick: L,
          before: { tick: L, population: L, speciesAlive: L, diversity: L, traitSd: perTrait(L) },
          minPopulationAfter: L,
          minPopulationTick: L,
          survived: L,
          recoveredTick: L,
        },
      ],
      stats: [tickStats],
    },
  ],
};

export const SHAPES = {
  scenario,
  params: simParams,
  scheduledEvents: [scheduledEvent] as const,
  stats: tickStats,
  events: [simEvent] as const,
  species: [speciesRecord] as const,
  inspection,
  sessionFile,
  batchResult,
};

type Node = unknown;

export interface ShapeReport {
  mismatches: string[];
  notExercised: string[];
  checkedObjects: number;
}

const BINARY = (v: unknown): boolean => ArrayBuffer.isView(v);

export function createShapeChecker(): { check(name: string, value: unknown, shape: Node): void; report(): ShapeReport } {
  const mismatches: string[] = [];
  const exercised = new Map<Node, { where: string; seen: Set<string>; all: string[] }>();
  let checkedObjects = 0;

  function mark(node: Node, where: string, all: string[], key: string | null): void {
    let entry = exercised.get(node);
    if (!entry) exercised.set(node, (entry = { where, seen: new Set(), all: [] }));
    for (const item of all) if (!entry.all.includes(item)) entry.all.push(item);
    if (key !== null) entry.seen.add(key);
  }

  function fields(value: Record<string, unknown>, shape: Record<string, Node>, path: string): void {
    checkedObjects++;
    const optional = Object.keys(shape).filter((k) => isOptional(shape[k]));
    mark(shape, path.replace(/\[\d+\]/g, '[]'), [...optional.map((k) => `optional key ${k}`)], null);
    const actual = Object.keys(value);
    const extra = actual.filter((k) => !(k in shape));
    const missing = Object.keys(shape).filter((k) => !optional.includes(k) && !(k in value));
    if (extra.length > 0) mismatches.push(`${path}: Rust emits keys the TS type lacks: ${extra.join(', ')}`);
    if (missing.length > 0) mismatches.push(`${path}: TS type has keys Rust did not emit: ${missing.join(', ')}`);
    for (const key of actual) {
      const child = shape[key];
      if (child === undefined) continue;
      if (isOptional(child)) {
        mark(shape, path, [], `optional key ${key}`);
        walk(value[key], child.$optional, `${path}.${key}`);
      } else {
        walk(value[key], child, `${path}.${key}`);
      }
    }
  }

  function isOptional(node: Node): node is { $optional: Node } {
    return typeof node === 'object' && node !== null && '$optional' in node;
  }

  function walk(value: unknown, shape: Node, path: string): void {
    const where = path.replace(/\[\d+\]/g, '[]');
    if (value === undefined) {
      mismatches.push(`${path}: undefined`);
      return;
    }
    if (shape === 'leaf') return;
    if (Array.isArray(shape)) {
      mark(shape, where, ['a non-empty array'], null);
      if (!Array.isArray(value)) {
        mismatches.push(`${path}: expected an array`);
        return;
      }
      if (value.length > 0) mark(shape, where, [], 'a non-empty array');
      value.forEach((item, i) => walk(item, shape[0], `${path}[${i}]`));
      return;
    }
    const node = shape as Record<string, Node>;
    mark(node, where, ['a non-null value'], null);
    if (value === null) return;
    mark(node, where, [], 'a non-null value');
    if (typeof value !== 'object' || Array.isArray(value) || BINARY(value)) {
      mismatches.push(`${path}: expected an object`);
      return;
    }
    const record = value as Record<string, unknown>;
    if ('$record' in node) {
      for (const [key, item] of Object.entries(record)) walk(item, node['$record'], `${path}.${key}`);
      return;
    }
    if ('$union' in node) {
      const variants = node['$union'] as Record<string, Record<string, Node>>;
      mark(variants, where, Object.keys(variants).map((k) => `variant ${k}`), null);
      const kind = record['kind'];
      const variant = typeof kind === 'string' ? variants[kind] : undefined;
      if (variant === undefined) {
        mismatches.push(`${path}: kind ${JSON.stringify(kind)} is not a variant of the TS union`);
        return;
      }
      mark(variants, where, [], `variant ${kind as string}`);
      fields(record, variant, `${path}<${kind as string}>`);
      return;
    }
    fields(record, node, path);
  }

  return {
    check(name, value, shape) {
      walk(value, shape, name);
    },
    report() {
      const notExercised: string[] = [];
      for (const entry of exercised.values()) {
        for (const item of entry.all) if (!entry.seen.has(item)) notExercised.push(`${entry.where}: ${item}`);
      }
      return { mismatches, notExercised: [...new Set(notExercised)].sort(), checkedObjects };
    },
  };
}
