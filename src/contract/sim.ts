export const SCHEMA_VERSION = 1;

export const TRAITS = [
  'size',
  'maxSpeed',
  'senseRange',
  'optimalTemp',
  'tempTolerance',
  'reproThreshold',
  'offspringInvestment',
  'hue',
  'matePickiness',
  'diet',
] as const;
export type TraitName = (typeof TRAITS)[number];

export const TRAIT_RANGES: Readonly<Record<TraitName, readonly [min: number, max: number]>> = {
  size: [3, 12],
  maxSpeed: [0.3, 3.0],
  senseRange: [15, 150],
  optimalTemp: [-10, 40],
  tempTolerance: [1, 15],
  reproThreshold: [0.3, 0.95],
  offspringInvestment: [0.1, 0.6],
  hue: [0, 1],
  matePickiness: [0, 1],
  diet: [0, 1],
};

export const BRAIN_INPUTS = [
  'foodFwd',
  'foodLeft',
  'foodHere',
  'otherFwd',
  'otherLeft',
  'otherProximity',
  'otherSizeRatio',
  'otherHueDiff',
  'energy',
  'tempStress',
  'tempAhead',
] as const;
export const BRAIN_HIDDEN = 8;
export const BRAIN_OUTPUTS = ['turn', 'throttle'] as const;

const N_IN = BRAIN_INPUTS.length;
const N_OUT = BRAIN_OUTPUTS.length;

export const GENOME = {
  traitOffset: 0,
  w1Offset: TRAITS.length,
  b1Offset: TRAITS.length + N_IN * BRAIN_HIDDEN,
  w2Offset: TRAITS.length + N_IN * BRAIN_HIDDEN + BRAIN_HIDDEN,
  b2Offset: TRAITS.length + N_IN * BRAIN_HIDDEN + BRAIN_HIDDEN + BRAIN_HIDDEN * N_OUT,
  length: TRAITS.length + N_IN * BRAIN_HIDDEN + BRAIN_HIDDEN + BRAIN_HIDDEN * N_OUT + N_OUT,
} as const;

export function traitIndex(name: TraitName): number {
  return GENOME.traitOffset + TRAITS.indexOf(name);
}

export interface SimParams {
  worldWidth: number;
  worldHeight: number;
  foodCellSize: number;
  foodMaxPerCell: number;
  foodGrowthRate: number;
  fertilityScale: number;
  initialPopulation: number;
  maxPopulation: number;
  rescueUntilTick: number;
  rescueMinPopulation: number;
  baseTemperature: number;
  seasonAmplitude: number;
  seasonPeriodTicks: number;
  latitudeGradient: number;
  maturityAge: number;
  maxAge: number;
  maxTurnRate: number;
  mutationRate: number;
  mutationScale: number;
  speciesThreshold: number;
  speciesRefreshTicks: number;
  predationEnabled: boolean;
}

export type EnvEventSpec =
  | {
      kind: 'temperatureShift';
      atTick: number;
      delta: number;
      rampTicks: number;
      durationTicks: number | null;
    }
  | {
      kind: 'famine';
      atTick: number;
      durationTicks: number;
      foodGrowthMultiplier: number;
    }
  | {
      kind: 'regionWipe';
      atTick: number;
      x: number;
      y: number;
      radius: number;
    };
export type EnvEventKind = EnvEventSpec['kind'];

export interface RandomEventsConfig {
  startTick: number;
  endTick: number;
  meanIntervalTicks: number;
  kinds: EnvEventKind[];
  severity: [min: number, max: number];
}

export interface RecordingConfig {
  keyframeInterval: number;
  statsInterval: number;
}

export interface Scenario {
  schemaVersion: typeof SCHEMA_VERSION;
  name: string;
  seed: number;
  ticks: number;
  recording: RecordingConfig;
  params?: Partial<SimParams>;
  tuning?: Record<string, number>;
  events?: EnvEventSpec[];
  randomEvents?: RandomEventsConfig | null;
}

export interface ScheduledEvent {
  index: number;
  startTick: number;
  endTick: number | null;
  spec: EnvEventSpec;
  random: boolean;
}

export type SnapshotValue =
  | number
  | string
  | boolean
  | null
  | Float64Array
  | Float32Array
  | Int32Array
  | Uint32Array
  | Uint8Array
  | SnapshotValue[]
  | { [key: string]: SnapshotValue };

export interface SimSnapshot {
  schemaVersion: typeof SCHEMA_VERSION;
  tick: number;
  state: SnapshotValue;
}

export type DeathCause = 'starvation' | 'oldAge' | 'temperature' | 'wipe' | 'predation';

export type SimEvent =
  | { tick: number; kind: 'envEventStart'; eventIndex: number }
  | { tick: number; kind: 'envEventEnd'; eventIndex: number }
  | { tick: number; kind: 'speciesBorn'; speciesId: number; parentSpeciesId: number | null }
  | { tick: number; kind: 'speciesExtinct'; speciesId: number }
  | { tick: number; kind: 'rescueEnded' }
  | { tick: number; kind: 'populationExtinct' };

export interface TraitSummary {
  mean: number;
  sd: number;
}

export interface TickStats {
  tick: number;
  population: number;
  speciesAlive: number;
  totalBirths: number;
  totalDeaths: number;
  deathsByCause: Record<DeathCause, number>;
  totalImmigrants: number;
  totalFoodEaten: number;
  totalDistance: number;
  foodStanding: number;
  temperatureGlobal: number;
  meanAge: number;
  meanEnergy: number;
  meanGeneration: number;
  maxGeneration: number;
  diversity: number;
  traits: Record<TraitName, TraitSummary>;
  speciesCounts: Array<[speciesId: number, count: number]>;
}

export interface SpeciesRecord {
  id: number;
  parentId: number | null;
  bornTick: number;
  extinctTick: number | null;
  hue: number;
  founderId: number;
}

export interface FoodLayer {
  cols: number;
  rows: number;
  cellSize: number;
  maxPerCell: number;
  amount: Float32Array;
}

export interface CreatureColumns {
  count: number;
  id: Int32Array;
  speciesId: Int32Array;
  x: Float32Array;
  y: Float32Array;
  hx: Float32Array;
  hy: Float32Array;
  radius: Float32Array;
  hue: Float32Array;
  energy: Float32Array;
  age: Float32Array;
  mature: Uint8Array;
  senseRange: Float32Array;
  diet: Float32Array;
}

export interface RenderFrame {
  tick: number;
  temperatureGlobal: number;
  latitudeGradient: number;
  activeEvents: number[];
  food: FoodLayer;
  creatures: CreatureColumns;
}

export interface BrainActivity {
  inputs: Float32Array;
  hidden: Float32Array;
  outputs: Float32Array;
}

export interface CreatureInspection {
  tick: number;
  id: number;
  speciesId: number;
  parents: [number, number] | null;
  generation: number;
  x: number;
  y: number;
  hx: number;
  hy: number;
  radius: number;
  energy: number;
  maxEnergy: number;
  age: number;
  mature: boolean;
  temperatureHere: number;
  traits: Record<TraitName, number>;
  genome: Float32Array;
  brain: BrainActivity;
}

export interface Sim {
  readonly tick: number;
  readonly params: Readonly<SimParams>;
  scheduledEvents(): readonly ScheduledEvent[];
  step(): SimEvent[];
  isExtinct(): boolean;
  snapshot(): SimSnapshot;
  restore(snapshot: SimSnapshot): void;
  stats(): TickStats;
  renderFrame(): RenderFrame;
  inspect(id: number): CreatureInspection | null;
  species(): readonly SpeciesRecord[];
}

export type SimFactory = (scenario: Scenario) => Sim;

export type SimChoice = 'real' | 'dummy';

export type SimLoader = (choice: SimChoice) => Promise<SimFactory>;
