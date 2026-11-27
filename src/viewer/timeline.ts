import type { ProgressInfo, SessionMeta } from '../contract/replay.ts';
import { TRAITS, TRAIT_RANGES, type SpeciesRecord, type TickStats, type TraitName } from '../contract/sim.ts';
import { DEATH_CAUSES, DEATH_COLOR, DEATH_LABEL, EVENT_COLOR, EVENT_LABEL, TRAIT_LABEL, describeEvent, fmt, hueColor } from './labels.ts';

export interface TimelineHandlers {
  seek(tick: number): void;
  togglePlay(): void;
  step(delta: number): void;
  speed(ticksPerSecond: number): void;
}

const SPEEDS = [10, 30, 60, 120, 300, 1000, 3000];
const INK = '#1f2b2a';
const SOFT = 'rgb(31 43 42 / 0.14)';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(id: string, text: string, label: string, onClick: () => void): HTMLButtonElement {
  const node = el('button', undefined, text);
  node.type = 'button';
  node.id = id;
  node.setAttribute('aria-label', label);
  node.addEventListener('click', onClick);
  return node;
}

function prepare(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

export function sampleAt(stats: readonly TickStats[], tick: number): TickStats | null {
  if (stats.length === 0 || stats[0]!.tick > tick) return null;
  let lo = 0;
  let hi = stats.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (stats[mid]!.tick <= tick) lo = mid;
    else hi = mid - 1;
  }
  return stats[lo]!;
}

export class Timeline {
  private readonly handlers: TimelineHandlers;
  private readonly play: HTMLButtonElement;
  private readonly track = el('div', 'track');
  private readonly computed = el('i', 'computed');
  private readonly marks = el('div', 'marks');
  private readonly cursor = el('i', 'cursor');
  private readonly tickOut = el('output');
  private readonly endOut = el('span', 'end');
  private readonly traitSelect = el('select');
  private readonly canvases: Record<string, HTMLCanvasElement> = {};
  private readonly readouts: Record<string, HTMLElement> = {};
  private stats: readonly TickStats[] = [];
  private species: readonly SpeciesRecord[] = [];
  private endTick = 1;
  private cursorTick = 0;
  private trait: TraitName = 'size';

  constructor(root: HTMLElement, handlers: TimelineHandlers) {
    this.handlers = handlers;

    const transport = el('div', 'transport');
    this.play = button('play', '▶', '再生', () => handlers.togglePlay());
    const speed = el('select');
    speed.id = 'speed';
    speed.setAttribute('aria-label', '速さ');
    for (const s of SPEEDS) speed.append(new Option(`${fmt(s, 0)} tick/秒`, String(s), s === 60, s === 60));
    speed.addEventListener('change', () => handlers.speed(Number(speed.value)));
    transport.append(
      button('step-back', '◂', '1 tick 戻る', () => handlers.step(-1)),
      this.play,
      button('step-fwd', '▸', '1 tick 進む', () => handlers.step(1)),
      speed,
    );

    this.track.id = 'seek';
    this.track.append(this.computed, this.marks);
    const tickBox = el('div', 'readout tick');
    this.tickOut.id = 'tick';
    tickBox.append(this.tickOut, this.endOut);
    root.append(transport, this.track, tickBox);

    this.traitSelect.id = 'trait';
    this.traitSelect.setAttribute('aria-label', '形質');
    for (const name of TRAITS) this.traitSelect.append(new Option(TRAIT_LABEL[name], name));
    this.traitSelect.addEventListener('change', () => {
      this.trait = this.traitSelect.value as TraitName;
      this.drawTrait();
      this.updateReadouts();
    });

    this.addRow(root, 'population', el('span', undefined, '個体数'));
    this.addRow(root, 'diversity', el('span', undefined, '多様性'));
    this.addRow(root, 'trait', this.traitSelect);
    this.addRow(root, 'species', el('span', undefined, '種'));
    this.addRow(root, 'deaths', el('span', undefined, '死因'));

    const overlay = el('div', 'cursor-lane');
    this.cursor.id = 'cursor';
    overlay.append(this.cursor);
    root.append(overlay);

    this.bindSeek(this.track);
    for (const canvas of Object.values(this.canvases)) this.bindSeek(canvas);
  }

  private addRow(root: HTMLElement, key: string, label: HTMLElement): void {
    const head = el('div', 'label');
    head.append(label);
    const canvas = el('canvas', 'plot');
    canvas.dataset['graph'] = key;
    const readout = el('div', 'readout');
    readout.dataset['readout'] = key;
    this.canvases[key] = canvas;
    this.readouts[key] = readout;
    root.append(head, canvas, readout);
  }

  private bindSeek(target: HTMLElement): void {
    const seekTo = (event: PointerEvent) => {
      const rect = this.track.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      this.handlers.seek(Math.round(ratio * this.endTick));
    };
    target.addEventListener('pointerdown', (event) => {
      if ((event.target as HTMLElement).closest('.event-mark')) return;
      target.setPointerCapture(event.pointerId);
      seekTo(event);
    });
    target.addEventListener('pointermove', (event) => {
      if (target.hasPointerCapture(event.pointerId)) seekTo(event);
    });
  }

  setSession(meta: SessionMeta, progress: ProgressInfo): void {
    this.endTick = Math.max(1, progress.endTick);
    this.stats = [];
    this.species = [];
    this.marks.replaceChildren();
    for (const e of meta.scheduledEvents) {
      const left = (e.startTick / this.endTick) * 100;
      const end = e.endTick === null ? this.endTick : Math.min(this.endTick, e.endTick);
      const band = el('i', 'event-band');
      band.style.left = `${left}%`;
      band.style.width = `${((end - e.startTick) / this.endTick) * 100}%`;
      band.style.background = EVENT_COLOR[e.spec.kind];
      const mark = el('button', `event-mark${e.random ? ' random' : ''}`);
      mark.type = 'button';
      mark.dataset['tick'] = String(e.startTick);
      mark.dataset['kind'] = e.spec.kind;
      mark.title = `${describeEvent(e.spec)}　tick ${fmt(e.startTick, 0)}`;
      mark.setAttribute('aria-label', `${EVENT_LABEL[e.spec.kind]} tick ${e.startTick} へ移動`);
      mark.style.left = `${left}%`;
      mark.style.setProperty('--kind', EVENT_COLOR[e.spec.kind]);
      mark.addEventListener('click', () => this.handlers.seek(e.startTick));
      this.marks.append(band, mark);
    }
    this.setProgress(progress);
    this.redraw();
  }

  setProgress(progress: ProgressInfo): void {
    this.computed.style.width = `${(progress.computedTick / this.endTick) * 100}%`;
    this.track.dataset['computed'] = String(progress.computedTick);
    const ended = progress.endReason === 'extinct' ? '　全滅' : progress.endReason === 'error' ? `　${progress.error ?? ''}` : '';
    this.endOut.textContent = ` / ${fmt(progress.done ? progress.computedTick : progress.endTick, 0)}${ended}`;
  }

  setData(stats: readonly TickStats[], species: readonly SpeciesRecord[]): void {
    this.stats = stats;
    this.species = species;
    this.redraw();
  }

  setCursor(tick: number): void {
    this.cursorTick = tick;
    this.tickOut.textContent = fmt(tick, 0);
    this.tickOut.dataset['tick'] = String(tick);
    this.cursor.style.left = `${(tick / this.endTick) * 100}%`;
    this.cursor.dataset['tick'] = String(tick);
    this.updateReadouts();
  }

  setPlaying(playing: boolean): void {
    this.play.textContent = playing ? '' : '▶';
    this.play.classList.toggle('pause', playing);
    this.play.setAttribute('aria-label', playing ? '停止' : '再生');
    this.play.setAttribute('aria-pressed', String(playing));
  }

  redraw(): void {
    this.drawLine('population', (s) => s.population);
    this.drawLine('diversity', (s) => s.diversity);
    this.drawTrait();
    this.drawSpecies();
    this.drawDeaths();
    this.updateReadouts();
  }

  private updateReadouts(): void {
    const s = sampleAt(this.stats, this.cursorTick);
    const set = (key: string, text: string) => {
      this.readouts[key]!.textContent = text;
      this.readouts[key]!.dataset['tick'] = s ? String(s.tick) : '';
    };
    if (!s) {
      for (const key of Object.keys(this.readouts)) set(key, '');
      return;
    }
    set('population', fmt(s.population, 0));
    set('diversity', s.diversity.toFixed(3));
    const t = s.traits[this.trait];
    set('trait', `${fmt(t.mean, 2)} ± ${fmt(t.sd, 2)}`);
    set('species', fmt(s.speciesAlive, 0));
    const deaths = this.readouts['deaths']!;
    deaths.dataset['tick'] = String(s.tick);
    deaths.replaceChildren(
      ...DEATH_CAUSES.filter((cause) => s.deathsByCause[cause] > 0).map((cause) => {
        const item = el('span', 'cause', `${DEATH_LABEL[cause]} ${fmt(s.deathsByCause[cause], 0)}`);
        item.style.setProperty('--cause', DEATH_COLOR[cause]);
        return item;
      }),
    );
  }

  private x(tick: number, w: number): number {
    return (tick / this.endTick) * w;
  }

  private drawLine(key: string, value: (s: TickStats) => number): void {
    const { ctx, w, h } = prepare(this.canvases[key]!);
    const stats = this.stats;
    if (stats.length === 0) return;
    let max = 0;
    for (const s of stats) max = Math.max(max, value(s));
    if (max === 0) max = 1;
    const y = (v: number) => h - 1 - (v / max) * (h - 5);
    ctx.beginPath();
    ctx.moveTo(this.x(stats[0]!.tick, w), h);
    for (const s of stats) ctx.lineTo(this.x(s.tick, w), y(value(s)));
    ctx.lineTo(this.x(stats[stats.length - 1]!.tick, w), h);
    ctx.fillStyle = SOFT;
    ctx.fill();
    ctx.beginPath();
    stats.forEach((s, i) => (i === 0 ? ctx.moveTo(this.x(s.tick, w), y(value(s))) : ctx.lineTo(this.x(s.tick, w), y(value(s)))));
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.25;
    ctx.stroke();
  }

  private drawTrait(): void {
    const { ctx, w, h } = prepare(this.canvases['trait']!);
    const stats = this.stats;
    if (stats.length === 0) return;
    const [min, max] = TRAIT_RANGES[this.trait];
    const y = (v: number) => h - 2 - ((Math.min(max, Math.max(min, v)) - min) / (max - min)) * (h - 4);
    ctx.beginPath();
    stats.forEach((s, i) => {
      const t = s.traits[this.trait];
      const px = this.x(s.tick, w);
      if (i === 0) ctx.moveTo(px, y(t.mean + t.sd));
      else ctx.lineTo(px, y(t.mean + t.sd));
    });
    for (let i = stats.length - 1; i >= 0; i--) {
      const t = stats[i]!.traits[this.trait];
      ctx.lineTo(this.x(stats[i]!.tick, w), y(t.mean - t.sd));
    }
    ctx.closePath();
    ctx.fillStyle = SOFT;
    ctx.fill();
    ctx.beginPath();
    stats.forEach((s, i) => {
      const px = this.x(s.tick, w);
      const py = y(s.traits[this.trait].mean);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.25;
    ctx.stroke();
  }

  private drawSpecies(): void {
    const { ctx, w, h } = prepare(this.canvases['species']!);
    const stats = this.stats;
    if (stats.length === 0) return;
    const n = stats.length;
    const rows = new Map<number, Float32Array>();
    let peak = 1;
    stats.forEach((s, i) => {
      peak = Math.max(peak, s.population);
      for (const [id, count] of s.speciesCounts) {
        let row = rows.get(id);
        if (!row) rows.set(id, (row = new Float32Array(n)));
        row[i] = count;
      }
    });
    const hueOf = new Map(this.species.map((record) => [record.id, record.hue]));
    const unit = (h - 2) / peak;
    const lower = new Float32Array(n);
    for (let i = 0; i < n; i++) lower[i] = h / 2 + (stats[i]!.population * unit) / 2;
    const ids = [...rows.keys()].sort((a, b) => a - b);
    for (const id of ids) {
      const row = rows.get(id)!;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const px = this.x(stats[i]!.tick, w);
        if (i === 0) ctx.moveTo(px, lower[i]!);
        else ctx.lineTo(px, lower[i]!);
      }
      for (let i = n - 1; i >= 0; i--) {
        lower[i] = lower[i]! - row[i]! * unit;
        ctx.lineTo(this.x(stats[i]!.tick, w), lower[i]!);
      }
      ctx.closePath();
      const hue = hueOf.get(id);
      ctx.fillStyle = hue === undefined ? '#8a9490' : hueColor(hue, 52);
      ctx.fill();
    }
  }

  private drawDeaths(): void {
    const { ctx, w, h } = prepare(this.canvases['deaths']!);
    const stats = this.stats;
    if (stats.length < 2) return;
    const n = stats.length;
    const rate = (i: number, cause: (typeof DEATH_CAUSES)[number]) =>
      i === 0 ? 0 : (stats[i]!.deathsByCause[cause] - stats[i - 1]!.deathsByCause[cause]) / Math.max(1, stats[i]!.tick - stats[i - 1]!.tick);
    let max = 0;
    for (let i = 1; i < n; i++) {
      max = Math.max(max, (stats[i]!.totalDeaths - stats[i - 1]!.totalDeaths) / Math.max(1, stats[i]!.tick - stats[i - 1]!.tick));
    }
    if (max === 0) return;
    const unit = (h - 3) / max;
    const base = new Float32Array(n).fill(h);
    for (const cause of DEATH_CAUSES) {
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const px = this.x(stats[i]!.tick, w);
        if (i === 0) ctx.moveTo(px, base[i]!);
        else ctx.lineTo(px, base[i]!);
      }
      for (let i = n - 1; i >= 0; i--) {
        base[i] = base[i]! - rate(i, cause) * unit;
        ctx.lineTo(this.x(stats[i]!.tick, w), base[i]!);
      }
      ctx.closePath();
      ctx.fillStyle = DEATH_COLOR[cause];
      ctx.fill();
    }
  }
}
