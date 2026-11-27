import type {
  CreatureInspection,
  EnvEventSpec,
  RenderFrame,
  Scenario,
  ScheduledEvent,
  SCHEMA_VERSION,
  SimChoice,
  SimEvent,
  SimParams,
  SimSnapshot,
  SpeciesRecord,
  TickStats,
  TraitName,
} from './sim.ts';

export interface SessionMeta {
  scenario: Scenario;
  params: SimParams;
  scheduledEvents: ScheduledEvent[];
  sim: SimChoice;
  engine: string;
}

export type EndReason = 'completed' | 'extinct' | 'error';

export interface ProgressInfo {
  computedTick: number;
  endTick: number;
  done: boolean;
  endReason: EndReason | null;
  error: string | null;
}

export interface ReplaySession {
  readonly meta: SessionMeta;
  progress(): ProgressInfo;
  onProgress(listener: (progress: ProgressInfo) => void): () => void;
  frameAt(tick: number): Promise<RenderFrame>;
  inspect(tick: number, creatureId: number): Promise<CreatureInspection | null>;
  stats(): Promise<readonly TickStats[]>;
  events(): Promise<readonly SimEvent[]>;
  species(): Promise<readonly SpeciesRecord[]>;
  save(): Promise<Uint8Array>;
  dispose(): void;
}

export interface SessionFile {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: 'ikimono-session';
  meta: SessionMeta;
  progress: ProgressInfo;
  keyframes: SimSnapshot[];
  stats: TickStats[];
  events: SimEvent[];
  species: SpeciesRecord[];
}

export interface CreateOptions {
  sim?: SimChoice;
}

export interface ReplayService {
  create(scenario: Scenario, options?: CreateOptions): Promise<ReplaySession>;
  load(file: Uint8Array, options?: CreateOptions): Promise<ReplaySession>;
}

export interface PopulationSnapshot {
  tick: number;
  population: number;
  speciesAlive: number;
  diversity: number;
  traitSd: Record<TraitName, number>;
}

export interface BatchEventOutcome {
  index: number;
  spec: EnvEventSpec;
  startTick: number;
  before: PopulationSnapshot | null;
  minPopulationAfter: number;
  minPopulationTick: number;
  survived: boolean;
  recoveredTick: number | null;
}

export interface BatchRun {
  seed: number;
  endTick: number;
  endReason: Exclude<EndReason, 'error'>;
  finalPopulation: number;
  events: BatchEventOutcome[];
  stats: TickStats[];
}

export interface BatchResult {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: 'ikimono-batch';
  scenario: Scenario;
  createdAt: string;
  engine: string;
  runs: BatchRun[];
}
