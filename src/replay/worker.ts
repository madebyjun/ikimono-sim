import type { ProgressInfo } from '../contract/replay.ts';
import type { RenderFrame, Scenario, Sim, SimChoice, SimEvent, SimSnapshot, SpeciesRecord, TickStats } from '../contract/sim.ts';
import { engineLabel, loadSim } from '../engine/index.ts';
import { decodeSessionFile, encodeSessionFile } from './file.ts';
import type { Batch, Request, Response } from './protocol.ts';

const FLUSH_MS = 40;

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage(message: Response, transfer?: Transferable[]): void;
};

function frameBuffers(frame: RenderFrame): Transferable[] {
  const c = frame.creatures;
  return [frame.food.amount, c.id, c.speciesId, c.x, c.y, c.hx, c.hy, c.radius, c.hue, c.energy, c.age, c.mature, c.senseRange, c.diet].map(
    (array) => array.buffer,
  );
}

function stateBuffers(keyframes: SimSnapshot[]): Transferable[] {
  return keyframes.map((k) => (k.state as Uint8Array).buffer);
}

// Why not yield to the event loop between chunks like the inline reference: this worker owns nothing but the
// head sim and is stopped with terminate(), so yielding would only slow the run down.
function runHead(head: Sim, scenario: Scenario): void {
  const { ticks, recording } = scenario;
  let progress: ProgressInfo = { computedTick: 0, endTick: ticks, done: false, endReason: null, error: null };
  let keyframes: SimSnapshot[] = [];
  let stats: TickStats[] = [];
  let events: SimEvent[] = [];
  let species: SpeciesRecord[] | null = null;
  let lastFlush = performance.now();

  const flush = (): void => {
    const batch: Batch = { type: 'batch', progress, keyframes, stats, events, species };
    scope.postMessage(batch, stateBuffers(keyframes));
    keyframes = [];
    stats = [];
    events = [];
    lastFlush = performance.now();
  };

  try {
    while (!progress.done) {
      const stepped = head.step();
      if (stepped.length > 0) events.push(...stepped);
      const tick = head.tick;
      const extinct = head.isExtinct();
      const last = tick >= ticks || extinct;
      if (tick % recording.statsInterval === 0 || last) stats.push(head.stats());
      if (tick % recording.keyframeInterval === 0) keyframes.push(head.snapshot());
      progress = last
        ? { computedTick: tick, endTick: ticks, done: true, endReason: extinct ? 'extinct' : 'completed', error: null }
        : { ...progress, computedTick: tick };
      if (last || performance.now() - lastFlush >= FLUSH_MS) {
        species = [...head.species()];
        flush();
      }
    }
  } catch (error) {
    progress = { ...progress, done: true, endReason: 'error', error: String(error) };
    flush();
  }
}

let cursor: Sim | null = null;

function seek(tick: number, keyframe: SimSnapshot | null): Sim {
  if (cursor === null) throw new Error('the cursor sim is not initialised');
  if (keyframe !== null) cursor.restore(keyframe);
  if (cursor.tick > tick) throw new Error(`cursor is at tick ${cursor.tick}, past the requested tick ${tick}`);
  while (cursor.tick < tick) cursor.step();
  return cursor;
}

async function create(choice: SimChoice, scenario: Scenario): Promise<Sim> {
  return (await loadSim(choice))(scenario);
}

async function handle(request: Request): Promise<void> {
  switch (request.type) {
    case 'head': {
      const head = await create(request.choice, request.scenario);
      const keyframe = head.snapshot();
      scope.postMessage(
        {
          type: 'headReady',
          params: { ...head.params },
          scheduledEvents: [...head.scheduledEvents()],
          engine: await engineLabel(request.choice),
          keyframe,
          stats: head.stats(),
          species: [...head.species()],
        },
        stateBuffers([keyframe]),
      );
      runHead(head, request.scenario);
      return;
    }
    case 'cursor':
      cursor = await create(request.choice, request.scenario);
      scope.postMessage({ type: 'cursorReady' });
      return;
    case 'frame': {
      const frame = seek(request.tick, request.keyframe).renderFrame();
      scope.postMessage({ type: 'frame', id: request.id, frame }, frameBuffers(frame));
      return;
    }
    case 'inspect':
      scope.postMessage({ type: 'inspect', id: request.id, inspection: seek(request.tick, request.keyframe).inspect(request.creatureId) });
      return;
    case 'encode': {
      const bytes = await encodeSessionFile(request.file, request.gzip);
      scope.postMessage({ type: 'encoded', id: request.id, bytes }, [bytes.buffer]);
      return;
    }
    case 'decode': {
      const file = await decodeSessionFile(request.bytes);
      scope.postMessage({ type: 'decoded', id: request.id, file }, stateBuffers(file.keyframes));
      return;
    }
  }
}

scope.onmessage = (event) => {
  const request = event.data;
  handle(request).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    scope.postMessage('id' in request ? { type: 'error', id: request.id, error: message } : { type: 'failed', error: message });
  });
};
