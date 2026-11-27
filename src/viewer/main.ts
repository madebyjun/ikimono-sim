import './style.css';
import { decode } from '../contract/codec.ts';
import type { BatchResult, ReplayService, ReplaySession } from '../contract/replay.ts';
import type { CreatureInspection, RenderFrame, Scenario, SimChoice } from '../contract/sim.ts';
import { SIMS, getReplayService } from './backend.ts';
import { renderBatch } from './batch.ts';
import { Inspector, type Presence } from './inspector.ts';
import { EVENT_COLOR, describeEvent } from './labels.ts';
import { Timeline } from './timeline.ts';
import { WorldView, indexOfId } from './world.ts';

interface Selected {
  id: number;
  firstSeenTick: number;
  lastSeenTick: number;
  ghost: { x: number; y: number } | null;
  inspection: CreatureInspection | null;
  presence: Presence;
}

const STATS_REFRESH_MS = 200;

const scenarioFiles = import.meta.glob<Scenario>('/scenarios/*.json', { eager: true, import: 'default' });
const scenarios = new Map<string, Scenario>();
for (const [path, scenario] of Object.entries(scenarioFiles)) scenarios.set(path.replace(/^.*\/|\.json$/g, ''), scenario);

function $<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const scenarioSelect = $<HTMLSelectElement>('scenario');
const simSelect = $<HTMLSelectElement>('sim');
const seedInput = $<HTMLInputElement>('seed');
const fileInput = $<HTMLInputElement>('file-input');
const statusOut = $('status');
const views = $('views');
const observeView = $('observe');
const batchView = $('batch');
const activeEvents = $('active-events');

const world = new WorldView($<HTMLCanvasElement>('world'));
const inspector = new Inspector($('inspector'));
const timeline = new Timeline($('timeline'), {
  seek,
  togglePlay: () => setPlaying(!playing),
  step,
  speed: (value) => (speed = value),
});

let service: ReplayService;
let session: ReplaySession | null = null;
let generation = 0;
let playhead = 0;
let playing = false;
let speed = 60;
let frame: RenderFrame | null = null;
let busy = false;
let dirty = false;
let failed = false;
let selected: Selected | null = null;
let statsPending = false;
let progressTicks: number[] = [];
let batchPoints = 0;
let live = false;

function setStatus(text: string): void {
  statusOut.textContent = text;
}

function setPlaying(next: boolean): void {
  playing = next && session !== null;
  timeline.setPlaying(playing);
}

function computedTick(): number {
  return session ? session.progress().computedTick : 0;
}

function seek(tick: number): void {
  playhead = Math.min(Math.max(0, tick), computedTick());
  failed = false;
}

function step(delta: number): void {
  setPlaying(false);
  seek((frame?.tick ?? 0) + delta);
}

function select(id: number | null): void {
  selected = id === null ? null : { id, firstSeenTick: Infinity, lastSeenTick: -1, ghost: null, inspection: null, presence: 'alive' };
  if (id === null) inspector.hide();
  dirty = true;
}

function present(): void {
  if (!session || !frame) return;
  world.show(frame, selected ? { id: selected.id, ghost: selected.ghost } : null);
  timeline.setCursor(frame.tick);
  activeEvents.replaceChildren(
    ...frame.activeEvents.map((index) => {
      const spec = session!.meta.scheduledEvents[index]!.spec;
      const item = document.createElement('li');
      item.textContent = describeEvent(spec);
      item.style.setProperty('--kind', EVENT_COLOR[spec.kind]);
      return item;
    }),
  );
  if (selected?.inspection) inspector.show(selected.inspection, selected.presence, selected.lastSeenTick, session.meta.params);
  else inspector.hide();
}

async function pump(): Promise<void> {
  if (!session || busy || failed) return;
  const current = session;
  const gen = generation;
  const target = Math.min(Math.max(0, Math.floor(playhead)), current.progress().computedTick);
  if (frame && frame.tick === target && !dirty) return;
  busy = true;
  dirty = false;
  const picked = selected;
  try {
    const next = await current.frameAt(target);
    const index = picked ? indexOfId(next, picked.id) : -1;
    // Why not inspect on its own schedule: the session shares one replay cursor, so asking for a different tick than the frame forces a keyframe restore each time.
    const inspection = picked && index >= 0 ? await current.inspect(target, picked.id) : null;
    if (gen !== generation) return;
    frame = next;
    if (picked && picked === selected) {
      if (index >= 0) {
        picked.firstSeenTick = Math.min(picked.firstSeenTick, next.tick);
        picked.lastSeenTick = Math.max(picked.lastSeenTick, next.tick);
        picked.ghost = { x: next.creatures.x[index]!, y: next.creatures.y[index]! };
        picked.inspection = inspection ?? picked.inspection;
        picked.presence = 'alive';
      } else {
        picked.presence = next.tick < picked.firstSeenTick ? 'unborn' : 'dead';
      }
    }
    present();
  } catch (error) {
    if (gen === generation) {
      failed = true;
      setPlaying(false);
      setStatus(String(error));
    }
  } finally {
    busy = false;
  }
}

function refreshStats(): void {
  if (!session || statsPending) return;
  const current = session;
  const gen = generation;
  statsPending = true;
  setTimeout(async () => {
    statsPending = false;
    try {
      const [stats, species] = await Promise.all([current.stats(), current.species()]);
      if (gen === generation) timeline.setData(stats, species);
    } catch (error) {
      if (gen === generation) setStatus(String(error));
    }
  }, STATS_REFRESH_MS);
}

function adopt(next: ReplaySession, autoplay: boolean): void {
  session?.dispose();
  live = autoplay;
  generation += 1;
  session = next;
  frame = null;
  selected = null;
  failed = false;
  dirty = true;
  playhead = 0;
  statsPending = false;
  progressTicks = [next.progress().computedTick];
  inspector.hide();
  setStatus('');
  const { params, scheduledEvents, scenario } = next.meta;
  if (![...scenarioSelect.options].some((option) => option.value === scenario.name)) scenarioSelect.append(new Option(scenario.name, scenario.name));
  scenarioSelect.value = scenario.name;
  seedInput.value = String(scenario.seed);
  world.setWorld(params.worldWidth, params.worldHeight, scheduledEvents);
  timeline.setSession(next.meta, next.progress());
  const gen = generation;
  next.onProgress((progress) => {
    if (gen !== generation) return;
    progressTicks.push(progress.computedTick);
    timeline.setProgress(progress);
    if (progress.endReason === 'error') setStatus(progress.error ?? 'error');
    refreshStats();
  });
  refreshStats();
  setPlaying(autoplay);
  showView('world');
}

async function startScenario(): Promise<void> {
  const base = scenarios.get(scenarioSelect.value);
  if (!base) return;
  const seed = seedInput.value === '' ? base.seed : Number(seedInput.value);
  const sim = simSelect.value as SimChoice;
  const url = new URL(location.href);
  url.searchParams.set('scenario', scenarioSelect.value);
  url.searchParams.set('sim', sim);
  if (seed === base.seed) url.searchParams.delete('seed');
  else url.searchParams.set('seed', String(seed));
  history.replaceState(null, '', url);
  try {
    adopt(await service.create({ ...base, seed }, { sim }), true);
  } catch (error) {
    setStatus(String(error));
  }
}

async function gunzipIfNeeded(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function openFile(file: File): Promise<void> {
  try {
    const bytes = await gunzipIfNeeded(new Uint8Array(await file.arrayBuffer()));
    // Why not decode first and branch on kind: a session can be tens of MB and the service decodes it again, so only the head is sniffed.
    const head = new TextDecoder().decode(bytes.subarray(0, 400));
    if (head.includes('ikimono-batch')) {
      const result = decode<BatchResult>(new TextDecoder().decode(bytes));
      renderBatch(batchView, result);
      batchPoints = batchView.querySelectorAll('.scatter .point').length;
      views.hidden = false;
      showView('batch');
      setStatus('');
    } else {
      adopt(await service.load(bytes), false);
    }
  } catch (error) {
    setStatus(`${file.name} を開けない：${String(error)}`);
  }
}

async function saveSession(): Promise<void> {
  if (!session) return;
  try {
    const bytes = await session.save();
    const { name, seed } = session.meta.scenario;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'application/json' }));
    link.download = `${name}-seed${seed}.ikimono.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  } catch (error) {
    setStatus(String(error));
  }
}

function showView(view: 'world' | 'batch'): void {
  observeView.hidden = view !== 'world';
  batchView.hidden = view !== 'batch';
  for (const button of views.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset['view'] === view));
  if (view === 'world') {
    world.draw();
    timeline.redraw();
  }
}

function hashCanvas(canvas: HTMLCanvasElement): string {
  const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data[i]!, 0x01000193);
  return `${canvas.width}x${canvas.height}:${(h >>> 0).toString(16)}`;
}

const debug = {
  state: () => ({
    frameTick: frame?.tick ?? null,
    population: frame?.creatures.count ?? null,
    playhead,
    playing,
    computedTick: computedTick(),
    done: session?.progress().done ?? false,
    endReason: session?.progress().endReason ?? null,
    engine: session?.meta.engine ?? null,
    sim: session?.meta.sim ?? null,
    scenario: session?.meta.scenario.name ?? null,
    progressTicks: progressTicks.slice(),
    selectedId: selected?.id ?? null,
    presence: selected?.presence ?? null,
    drawMs: world.drawMs,
    batchPoints,
    busy,
  }),
  creature: (index: number) => {
    const at = world.clientPositionOf(index);
    return frame && at ? { id: frame.creatures.id[index]!, sensePx: frame.creatures.senseRange[index]! * world.pixelsPerUnit, ...at } : null;
  },
  brightnessAt: (x: number, y: number) => world.brightnessAt(x, y),
  worldHash: () => hashCanvas(world.canvas),
  drawTimes: (repeats: number) => {
    const times: number[] = [];
    for (let i = 0; i < repeats; i++) {
      world.draw();
      times.push(world.drawMs);
    }
    return times;
  },
};
declare global {
  interface Window {
    __viewer: typeof debug;
  }
}
window.__viewer = debug;

world.canvas.addEventListener('click', (event) => select(world.pick(event.clientX, event.clientY)));
inspector.onClose = () => select(null);
$('open').addEventListener('click', () => fileInput.click());
$('save').addEventListener('click', () => void saveSession());
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (file) void openFile(file);
});
scenarioSelect.addEventListener('change', () => {
  seedInput.value = String(scenarios.get(scenarioSelect.value)?.seed ?? 0);
  void startScenario();
});
simSelect.addEventListener('change', () => void startScenario());
seedInput.addEventListener('change', () => void startScenario());
views.addEventListener('click', (event) => {
  const view = (event.target as HTMLElement).closest('button')?.dataset['view'];
  if (view === 'world' || view === 'batch') showView(view);
});
window.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement || event.target instanceof HTMLButtonElement) return;
  if (event.key === ' ') setPlaying(!playing);
  else if (event.key === 'ArrowRight') step(event.shiftKey ? 10 : 1);
  else if (event.key === 'ArrowLeft') step(event.shiftKey ? -10 : -1);
  else return;
  event.preventDefault();
});
new ResizeObserver(() => world.draw()).observe($('stage'));
new ResizeObserver(() => timeline.redraw()).observe($('timeline'));

let lastTime = performance.now();
function loop(now: number): void {
  const dt = Math.min(0.1, (now - lastTime) / 1000);
  lastTime = now;
  if (session && playing) {
    const progress = session.progress();
    playhead = Math.min(playhead + speed * dt, progress.computedTick);
    if ((progress.done || !live) && playhead >= progress.computedTick) setPlaying(false);
  }
  void pump();
  requestAnimationFrame(loop);
}

async function boot(): Promise<void> {
  const query = new URLSearchParams(location.search);
  for (const name of scenarios.keys()) scenarioSelect.append(new Option(name, name));
  for (const sim of SIMS) simSelect.append(new Option(sim, sim));
  simSelect.hidden = SIMS.length < 2;
  const wantedScenario = query.get('scenario');
  const wantedSim = query.get('sim') as SimChoice | null;
  if (wantedScenario && !scenarios.has(wantedScenario)) setStatus(`シナリオ ${wantedScenario} はない`);
  else if (wantedSim && !SIMS.includes(wantedSim)) setStatus(`sim ${wantedSim} は使えない`);
  scenarioSelect.value = wantedScenario && scenarios.has(wantedScenario) ? wantedScenario : scenarios.has('default') ? 'default' : [...scenarios.keys()][0]!;
  simSelect.value = wantedSim && SIMS.includes(wantedSim) ? wantedSim : SIMS[0]!;
  seedInput.value = query.get('seed') ?? String(scenarios.get(scenarioSelect.value)?.seed ?? 0);
  service = await getReplayService();
  requestAnimationFrame(loop);
  if (statusOut.textContent === '') await startScenario();
}

void boot();
