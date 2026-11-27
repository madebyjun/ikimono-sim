import type { ProgressInfo, SessionFile } from '../contract/replay.ts';
import type {
  CreatureInspection,
  RenderFrame,
  Scenario,
  ScheduledEvent,
  SimChoice,
  SimEvent,
  SimParams,
  SimSnapshot,
  SpeciesRecord,
  TickStats,
} from '../contract/sim.ts';

export type Request =
  | { type: 'head'; choice: SimChoice; scenario: Scenario }
  | { type: 'cursor'; choice: SimChoice; scenario: Scenario }
  | { type: 'frame'; id: number; tick: number; keyframe: SimSnapshot | null }
  | { type: 'inspect'; id: number; tick: number; creatureId: number; keyframe: SimSnapshot | null }
  | { type: 'encode'; id: number; file: SessionFile; gzip: boolean }
  | { type: 'decode'; id: number; bytes: Uint8Array };

export interface HeadReady {
  type: 'headReady';
  params: SimParams;
  scheduledEvents: ScheduledEvent[];
  engine: string;
  keyframe: SimSnapshot;
  stats: TickStats;
  species: SpeciesRecord[];
}

export interface Batch {
  type: 'batch';
  progress: ProgressInfo;
  keyframes: SimSnapshot[];
  stats: TickStats[];
  events: SimEvent[];
  species: SpeciesRecord[] | null;
}

export type Response =
  | HeadReady
  | Batch
  | { type: 'cursorReady' }
  | { type: 'failed'; error: string }
  | { type: 'frame'; id: number; frame: RenderFrame }
  | { type: 'inspect'; id: number; inspection: CreatureInspection | null }
  | { type: 'encoded'; id: number; bytes: Uint8Array }
  | { type: 'decoded'; id: number; file: SessionFile }
  | { type: 'error'; id: number; error: string };
