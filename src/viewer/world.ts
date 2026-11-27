import type { RenderFrame, ScheduledEvent } from '../contract/sim.ts';
import { latitudeOffset } from '../contract/events.ts';
import { EVENT_COLOR } from './labels.ts';

export interface Selection {
  id: number;
  ghost: { x: number; y: number } | null;
}

const HUE_BUCKETS = 36;
const ENERGY_LEVELS = 4;
const WIPE_TRACE_TICKS = 200;
const PICK_SLACK_PX = 8;

const COLD = [22, 52, 82];
const MILD = [30, 44, 42];
const WARM = [84, 40, 34];
const MOSS = [150, 176, 92];

const FILLS: string[] = [];
for (let h = 0; h < HUE_BUCKETS; h++) {
  for (let e = 0; e < ENERGY_LEVELS; e++) {
    FILLS.push(`hsl(${(h * 360) / HUE_BUCKETS} 78% ${48 + e * 6}% / ${0.4 + (0.6 * e) / (ENERGY_LEVELS - 1)})`);
  }
}

export function indexOfId(frame: RenderFrame, id: number): number {
  const ids = frame.creatures.id;
  for (let i = 0; i < frame.creatures.count; i++) if (ids[i] === id) return i;
  return -1;
}

export function temperatureAt(frame: RenderFrame, y: number, worldHeight: number): number {
  return frame.temperatureGlobal + latitudeOffset(frame.latitudeGradient, y, worldHeight);
}

export class WorldView {
  readonly canvas: HTMLCanvasElement;
  drawMs = 0;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly ground = document.createElement('canvas');
  private groundPixels: ImageData | null = null;
  private frame: RenderFrame | null = null;
  private selection: Selection | null = null;
  private scheduled: readonly ScheduledEvent[] = [];
  private worldWidth = 1;
  private worldHeight = 1;
  private scale = 1;
  private left = 0;
  private top = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
  }

  setWorld(worldWidth: number, worldHeight: number, scheduled: readonly ScheduledEvent[]): void {
    this.worldWidth = worldWidth;
    this.worldHeight = worldHeight;
    this.scheduled = scheduled;
    this.frame = null;
  }

  show(frame: RenderFrame, selection: Selection | null): void {
    this.frame = frame;
    this.selection = selection;
    this.draw();
  }

  clientPositionOf(index: number): { x: number; y: number } | null {
    const frame = this.frame;
    if (!frame || index < 0 || index >= frame.creatures.count) return null;
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: rect.left + this.left + frame.creatures.x[index]! * this.scale,
      y: rect.top + this.top + frame.creatures.y[index]! * this.scale,
    };
  }

  brightnessAt(clientX: number, clientY: number): number {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const data = this.ctx.getImageData(Math.round((clientX - rect.left) * dpr) - 1, Math.round((clientY - rect.top) * dpr) - 1, 3, 3).data;
    let max = 0;
    for (let i = 0; i < data.length; i += 4) max = Math.max(max, (data[i]! + data[i + 1]! + data[i + 2]!) / 3);
    return max;
  }

  get pixelsPerUnit(): number {
    return this.scale;
  }

  pick(clientX: number, clientY: number): number | null {
    const frame = this.frame;
    if (!frame) return null;
    const rect = this.canvas.getBoundingClientRect();
    const wx = (clientX - rect.left - this.left) / this.scale;
    const wy = (clientY - rect.top - this.top) / this.scale;
    const c = frame.creatures;
    let best = -1;
    let bestGap = PICK_SLACK_PX / this.scale;
    for (let i = 0; i < c.count; i++) {
      const dx = c.x[i]! - wx;
      const dy = c.y[i]! - wy;
      const gap = Math.sqrt(dx * dx + dy * dy) - c.radius[i]!;
      if (gap < bestGap) {
        bestGap = gap;
        best = i;
      }
    }
    return best < 0 ? null : c.id[best]!;
  }

  draw(): void {
    const started = performance.now();
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const cssWidth = canvas.clientWidth;
    const cssHeight = canvas.clientHeight;
    if (canvas.width !== Math.round(cssWidth * dpr) || canvas.height !== Math.round(cssHeight * dpr)) {
      canvas.width = Math.round(cssWidth * dpr);
      canvas.height = Math.round(cssHeight * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    const frame = this.frame;
    if (!frame || cssWidth === 0 || cssHeight === 0) return;

    this.scale = Math.min(cssWidth / this.worldWidth, cssHeight / this.worldHeight);
    const w = this.worldWidth * this.scale;
    const h = this.worldHeight * this.scale;
    this.left = (cssWidth - w) / 2;
    this.top = (cssHeight - h) / 2;

    ctx.save();
    ctx.beginPath();
    ctx.rect(this.left, this.top, w, h);
    ctx.clip();
    this.drawGround(frame, w, h);
    this.drawWipes(frame.tick);
    this.drawCreatures(frame);
    this.drawSelection(frame);
    ctx.restore();
    this.drawTemperatureScale(frame, h);
    this.drawMs = performance.now() - started;
  }

  private drawGround(frame: RenderFrame, w: number, h: number): void {
    const { cols, rows, amount, maxPerCell, cellSize } = frame.food;
    if (this.ground.width !== cols || this.ground.height !== rows || !this.groundPixels) {
      this.ground.width = cols;
      this.ground.height = rows;
      this.groundPixels = new ImageData(cols, rows);
    }
    const data = this.groundPixels.data;
    for (let r = 0; r < rows; r++) {
      const t = (temperatureAt(frame, (r + 0.5) * cellSize, this.worldHeight) + 10) / 50;
      const k = Math.min(1, Math.max(0, t)) * 2;
      const from = k < 1 ? COLD : MILD;
      const to = k < 1 ? MILD : WARM;
      const mix = k < 1 ? k : k - 1;
      const br = from[0]! + (to[0]! - from[0]!) * mix;
      const bg = from[1]! + (to[1]! - from[1]!) * mix;
      const bb = from[2]! + (to[2]! - from[2]!) * mix;
      for (let q = 0; q < cols; q++) {
        const i = r * cols + q;
        const f = Math.min(1, amount[i]! / maxPerCell) * 0.6;
        data[i * 4] = br + (MOSS[0]! - br) * f;
        data[i * 4 + 1] = bg + (MOSS[1]! - bg) * f;
        data[i * 4 + 2] = bb + (MOSS[2]! - bb) * f;
        data[i * 4 + 3] = 255;
      }
    }
    this.ground.getContext('2d')!.putImageData(this.groundPixels, 0, 0);
    // Why not smoothing: bilinear scaling bleeds transparent edges into the border cells and blurs the cell grid the sim actually uses.
    this.ctx.imageSmoothingEnabled = false;
    this.ctx.drawImage(this.ground, this.left, this.top, w, h);
  }

  private drawWipes(tick: number): void {
    const ctx = this.ctx;
    for (const e of this.scheduled) {
      if (e.spec.kind !== 'regionWipe') continue;
      const since = tick - e.startTick;
      if (since < 0 || since >= WIPE_TRACE_TICKS) continue;
      ctx.globalAlpha = 1 - since / WIPE_TRACE_TICKS;
      ctx.strokeStyle = EVENT_COLOR.regionWipe;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(this.left + e.spec.x * this.scale, this.top + e.spec.y * this.scale, e.spec.radius * this.scale, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  private drawCreatures(frame: RenderFrame): void {
    const ctx = this.ctx;
    const c = frame.creatures;
    const bodies: Array<Path2D | undefined> = new Array(FILLS.length);
    const ages = new Path2D();
    for (let i = 0; i < c.count; i++) {
      const x = this.left + c.x[i]! * this.scale;
      const y = this.top + c.y[i]! * this.scale;
      const r = Math.max(1.5, c.radius[i]! * this.scale);
      const hx = c.hx[i]!;
      const hy = c.hy[i]!;
      const hueBucket = Math.min(HUE_BUCKETS - 1, Math.floor(c.hue[i]! * HUE_BUCKETS));
      const energyLevel = Math.min(ENERGY_LEVELS - 1, Math.floor(c.energy[i]! * ENERGY_LEVELS));
      const key = hueBucket * ENERGY_LEVELS + energyLevel;
      const path = (bodies[key] ??= new Path2D());
      path.moveTo(x + hx * r * 2, y + hy * r * 2);
      path.lineTo(x + hx * r * 0.4 - hy * r * 0.9, y + hy * r * 0.4 + hx * r * 0.9);
      path.lineTo(x + hx * r * 0.4 + hy * r * 0.9, y + hy * r * 0.4 - hx * r * 0.9);
      path.closePath();
      path.moveTo(x + r, y);
      path.arc(x, y, r, 0, Math.PI * 2);
      const age = c.age[i]!;
      if (c.mature[i] === 1 && r >= 3) {
        const start = -Math.PI / 2;
        ages.moveTo(x, y - r * 0.55);
        ages.arc(x, y, r * 0.55, start, start + Math.min(1, age) * Math.PI * 2);
      }
    }
    for (let k = 0; k < bodies.length; k++) {
      const path = bodies[k];
      if (!path) continue;
      ctx.fillStyle = FILLS[k]!;
      ctx.fill(path);
    }
    ctx.strokeStyle = 'rgb(12 20 20 / 0.55)';
    ctx.lineWidth = 1;
    ctx.stroke(ages);
  }

  private drawSelection(frame: RenderFrame): void {
    const selection = this.selection;
    if (!selection) return;
    const ctx = this.ctx;
    const i = indexOfId(frame, selection.id);
    ctx.strokeStyle = '#f3f5f0';
    if (i >= 0) {
      const x = this.left + frame.creatures.x[i]! * this.scale;
      const y = this.top + frame.creatures.y[i]! * this.scale;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.arc(x, y, frame.creatures.senseRange[i]! * this.scale, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(x, y, frame.creatures.radius[i]! * this.scale + 4, 0, Math.PI * 2);
      ctx.stroke();
    } else if (selection.ghost) {
      const x = this.left + selection.ghost.x * this.scale;
      const y = this.top + selection.ghost.y * this.scale;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x - 6, y - 6);
      ctx.lineTo(x + 6, y + 6);
      ctx.moveTo(x + 6, y - 6);
      ctx.lineTo(x - 6, y + 6);
      ctx.stroke();
    }
  }

  private drawTemperatureScale(frame: RenderFrame, h: number): void {
    const ctx = this.ctx;
    ctx.font = '11px "Avenir Next", "Hiragino Sans", system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (const [worldY, y] of [[0, this.top + 13], [this.worldHeight, this.top + h - 13]] as const) {
      const text = `${temperatureAt(frame, worldY, this.worldHeight).toFixed(1)}°`;
      ctx.fillStyle = 'rgb(23 33 32 / 0.8)';
      ctx.fillRect(this.left + 5, y - 9, ctx.measureText(text).width + 10, 18);
      ctx.fillStyle = '#e7eae3';
      ctx.fillText(text, this.left + 10, y + 1);
    }
  }
}
