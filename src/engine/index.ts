import type {
  CreatureInspection,
  RenderFrame,
  Scenario,
  ScheduledEvent,
  Sim,
  SimChoice,
  SimEvent,
  SimFactory,
  SimLoader,
  SimParams,
  SimSnapshot,
  SpeciesRecord,
  TickStats,
} from '../contract/sim.ts';
import { SCHEMA_VERSION } from '../contract/sim.ts';
import init, { engineLabel as wasmEngineLabel, hasReal, initSync, WasmSim } from './pkg/sim_wasm.js';

let ready: Promise<void> | null = null;

async function instantiate(): Promise<void> {
  const wasmUrl = new URL('./pkg/sim_wasm_bg.wasm', import.meta.url);
  if (wasmUrl.protocol === 'file:') {
    // Why not a static `import 'node:fs/promises'`: this module is also loaded by browsers and workers, where a
    // static node: import fails at load time. Why not fetch(): Node's fetch refuses file: URLs.
    const nodeFs = 'node:fs/promises';
    const { readFile } = (await import(/* @vite-ignore */ nodeFs)) as typeof import('node:fs/promises');
    initSync({ module: await readFile(wasmUrl) });
    return;
  }
  await init({ module_or_path: wasmUrl });
}

function ensureReady(): Promise<void> {
  ready ??= instantiate().catch((error: unknown) => {
    ready = null;
    throw new Error(`cannot load the sim WASM module (run \`npm run build:wasm\` first): ${String(error)}`);
  });
  return ready;
}

interface RawInspection extends Omit<CreatureInspection, 'genome' | 'brain'> {
  genome: number[];
  brain: { inputs: number[]; hidden: number[]; outputs: number[] };
}

function createSim(choice: SimChoice, scenario: Scenario): Sim {
  const inner = new WasmSim(choice, JSON.stringify(scenario));
  const params = Object.freeze(JSON.parse(inner.paramsJson()) as SimParams);
  const scheduled = JSON.parse(inner.scheduledEventsJson()) as ScheduledEvent[];
  return {
    get tick() {
      return inner.tick();
    },
    params,
    scheduledEvents: () => scheduled,
    step() {
      const events = inner.step();
      return events === undefined ? [] : (JSON.parse(events) as SimEvent[]);
    },
    isExtinct: () => inner.isExtinct(),
    snapshot: (): SimSnapshot => ({ schemaVersion: SCHEMA_VERSION, tick: inner.tick(), state: inner.snapshot() }),
    restore(snapshot) {
      if (snapshot.schemaVersion !== SCHEMA_VERSION) throw new Error(`unsupported snapshot schemaVersion ${String(snapshot.schemaVersion)}`);
      if (!(snapshot.state instanceof Uint8Array)) throw new Error('the WASM engine restores only snapshots whose state is a Uint8Array');
      inner.restore(snapshot.state);
    },
    stats: () => JSON.parse(inner.statsJson()) as TickStats,
    renderFrame: () => inner.renderFrame() as RenderFrame,
    inspect(id) {
      // Why not pass ids straight through: wasm-bindgen wraps numbers to u32, so -1 or 1.5 would silently inspect another creature.
      if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) return null;
      const text = inner.inspectJson(id);
      if (text === undefined) return null;
      const raw = JSON.parse(text) as RawInspection;
      return {
        ...raw,
        genome: Float32Array.from(raw.genome),
        brain: {
          inputs: Float32Array.from(raw.brain.inputs),
          hidden: Float32Array.from(raw.brain.hidden),
          outputs: Float32Array.from(raw.brain.outputs),
        },
      };
    },
    species: () => JSON.parse(inner.speciesJson()) as SpeciesRecord[],
  };
}

export const loadSim: SimLoader = async (choice) => {
  if (choice !== 'real' && choice !== 'dummy') throw new Error(`unknown sim choice ${JSON.stringify(choice)} (expected "real" or "dummy")`);
  await ensureReady();
  if (choice === 'real' && !hasReal()) {
    throw new Error(
      'this WASM build does not contain the real engine (sim-core). Rebuild with `npm run build:wasm -- --real` (or IKIMONO_REAL=1), or use the dummy sim',
    );
  }
  const factory: SimFactory = (scenario) => createSim(choice, scenario);
  return factory;
};

export async function engineLabel(choice: SimChoice): Promise<string> {
  await ensureReady();
  return wasmEngineLabel(choice);
}
