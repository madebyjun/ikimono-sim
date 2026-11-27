import type { CreateOptions, ProgressInfo, ReplayService, ReplaySession, SessionFile, SessionMeta } from '../contract/replay.ts';
import {
  SCHEMA_VERSION,
  type CreatureInspection,
  type RenderFrame,
  type Scenario,
  type SimChoice,
  type SimEvent,
  type SimSnapshot,
  type SpeciesRecord,
  type TickStats,
} from '../contract/sim.ts';
import type { Request, Response } from './protocol.ts';

const SAVE_GZIP = true;

type Reply<T extends Response['type']> = Extract<Response, { type: T }>;

function spawn(): Worker {
  return new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
}

function post(worker: Worker, request: Request): void {
  worker.postMessage(request);
}

function workerError(event: ErrorEvent): Error {
  return new Error(`replay worker crashed: ${event.message || 'unknown error'}`);
}

function ask<T extends Response['type']>(worker: Worker, request: Request, expected: T): Promise<Reply<T>> {
  return new Promise((resolve, reject) => {
    const done = (): void => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
    };
    const onMessage = (event: MessageEvent<Response>): void => {
      const reply = event.data;
      if (reply.type === expected) {
        done();
        resolve(reply as Reply<T>);
      } else if (reply.type === 'failed' || reply.type === 'error') {
        done();
        reject(new Error(reply.error));
      }
    };
    const onError = (event: ErrorEvent): void => {
      done();
      reject(workerError(event));
    };
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    post(worker, request);
  });
}

// Why not encode and decode on the calling thread: a long recording is hundreds of megabytes of JSON, and
// building or parsing it there would freeze the viewer for seconds. Why not reuse the cursor worker: playback
// would stall for the same seconds.
async function withIoWorker<T extends Response['type']>(request: Request, expected: T): Promise<Reply<T>> {
  const worker = spawn();
  try {
    return await ask(worker, request, expected);
  } finally {
    worker.terminate();
  }
}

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

interface Recording {
  meta: SessionMeta;
  keyframes: SimSnapshot[];
  stats: TickStats[];
  events: SimEvent[];
  species: SpeciesRecord[];
  progress: ProgressInfo;
}

function makeSession(recording: Recording, head: Worker | null, cursor: Worker, backlog: Response[]): ReplaySession {
  const { meta, keyframes, stats, events } = recording;
  let { species, progress } = recording;
  let disposed = false;
  let cursorTick: number | null = null;
  let nextId = 1;
  let queue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<(p: ProgressInfo) => void>();
  const pending = new Map<number, { resolve: (reply: Response) => void; reject: (error: Error) => void }>();

  const publish = (next: ProgressInfo): void => {
    progress = next;
    for (const listener of listeners) listener(progress);
  };

  const failAll = (error: Error): void => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };

  const onHead = (reply: Response): void => {
    if (disposed) return;
    if (reply.type === 'batch') {
      keyframes.push(...reply.keyframes);
      stats.push(...reply.stats);
      events.push(...reply.events);
      if (reply.species !== null) species = reply.species;
      publish(reply.progress);
    } else if (reply.type === 'failed') {
      publish({ ...progress, done: true, endReason: 'error', error: reply.error });
    }
  };
  backlog.forEach(onHead);

  if (head !== null) {
    head.addEventListener('message', (event: MessageEvent<Response>) => onHead(event.data));
    head.addEventListener('error', (event) => {
      if (!disposed && !progress.done) publish({ ...progress, done: true, endReason: 'error', error: workerError(event).message });
    });
  }

  cursor.addEventListener('message', (event: MessageEvent<Response>) => {
    const reply = event.data;
    if (!('id' in reply)) return;
    const waiter = pending.get(reply.id);
    if (waiter === undefined) return;
    pending.delete(reply.id);
    if (reply.type === 'error') waiter.reject(new Error(reply.error));
    else waiter.resolve(reply);
  });
  cursor.addEventListener('error', (event) => {
    cursorTick = null;
    failAll(workerError(event));
  });

  // Why not send every request to the cursor worker at once: whether a request needs a keyframe depends on where
  // the previous one left the cursor, and that is only known once the previous one has succeeded. Why not keep the
  // keyframes in the cursor worker instead: they are needed here for save(), and a second copy of a long
  // recording costs hundreds of megabytes.
  function seek<T extends 'frame' | 'inspect'>(type: T, tick: number, creatureId: number): Promise<Reply<T>> {
    if (disposed) return Promise.reject(new Error('the replay session is disposed'));
    if (!Number.isInteger(tick) || tick < 0 || tick > progress.computedTick) {
      return Promise.reject(new Error(`tick ${tick} is outside 0..${progress.computedTick}`));
    }
    const run = (): Promise<Reply<T>> =>
      new Promise<Response>((resolve, reject) => {
        if (disposed) {
          reject(new Error('the replay session is disposed'));
          return;
        }
        const interval = meta.scenario.recording.keyframeInterval;
        const jump = cursorTick === null || cursorTick > tick || tick - cursorTick > interval;
        const keyframe = jump ? lastKeyframeAtOrBefore(keyframes, tick) : null;
        const id = nextId++;
        pending.set(id, { resolve, reject });
        post(cursor, type === 'frame' ? { type: 'frame', id, tick, keyframe } : { type: 'inspect', id, tick, creatureId, keyframe });
      }).then(
        (reply) => {
          cursorTick = tick;
          return reply as Reply<T>;
        },
        (error: unknown) => {
          cursorTick = null;
          throw error;
        },
      );
    const result = queue.then(run, run);
    queue = result.catch(() => undefined);
    return result;
  }

  return {
    meta,
    progress: () => progress,
    onProgress(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    frameAt: async (tick): Promise<RenderFrame> => (await seek('frame', tick, 0)).frame,
    inspect: async (tick, creatureId): Promise<CreatureInspection | null> => (await seek('inspect', tick, creatureId)).inspection,
    stats: async () => stats,
    events: async () => events,
    species: async () => species,
    async save() {
      const file: SessionFile = { schemaVersion: SCHEMA_VERSION, kind: 'ikimono-session', meta, progress, keyframes, stats, events, species };
      return (await withIoWorker({ type: 'encode', id: 0, file, gzip: SAVE_GZIP }, 'encoded')).bytes;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      head?.terminate();
      cursor.terminate();
      failAll(new Error('the replay session is disposed'));
    },
  };
}

async function startCursor(choice: SimChoice, scenario: Scenario): Promise<Worker> {
  const cursor = spawn();
  try {
    await ask(cursor, { type: 'cursor', choice, scenario }, 'cursorReady');
    return cursor;
  } catch (error) {
    cursor.terminate();
    throw error;
  }
}

export const replay: ReplayService = {
  async create(scenario: Scenario, options?: CreateOptions) {
    const choice = options?.sim ?? 'real';
    const head = spawn();
    // Why not attach the session's listener only once `headReady` has been awaited: the head starts stepping right
    // after it posts `headReady`, and batches delivered while the cursor is still loading would be lost.
    const backlog: Response[] = [];
    const buffer = (event: MessageEvent<Response>): void => {
      if (event.data.type === 'batch') backlog.push(event.data);
    };
    head.addEventListener('message', buffer);
    const [ready, cursor] = await Promise.allSettled([ask(head, { type: 'head', choice, scenario }, 'headReady'), startCursor(choice, scenario)]);
    if (ready.status === 'rejected' || cursor.status === 'rejected') {
      head.terminate();
      if (cursor.status === 'fulfilled') cursor.value.terminate();
      throw ready.status === 'rejected' ? ready.reason : (cursor as PromiseRejectedResult).reason;
    }
    const { params, scheduledEvents, engine, keyframe, stats, species } = ready.value;
    const meta: SessionMeta = { scenario, params, scheduledEvents, sim: choice, engine };
    const progress: ProgressInfo = { computedTick: 0, endTick: scenario.ticks, done: false, endReason: null, error: null };
    head.removeEventListener('message', buffer);
    return makeSession({ meta, keyframes: [keyframe], stats: [stats], events: [], species, progress }, head, cursor.value, backlog);
  },

  async load(bytes: Uint8Array, options?: CreateOptions) {
    const { file } = await withIoWorker({ type: 'decode', id: 0, bytes }, 'decoded');
    const cursor = await startCursor(options?.sim ?? file.meta.sim, file.meta.scenario);
    return makeSession(file, null, cursor, []);
  },
};
