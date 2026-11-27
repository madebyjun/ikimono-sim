import type { BatchEventOutcome, BatchResult } from '../contract/replay.ts';
import { EVENT_COLOR, EVENT_LABEL, describeEvent, fmt } from './labels.ts';

const SVG = 'http://www.w3.org/2000/svg';
const W = 380;
const H = 300;
const PAD = { left: 46, right: 14, top: 12, bottom: 30 };

interface Point {
  seed: number;
  outcome: BatchEventOutcome;
}

interface Group {
  title: string;
  color: string;
  points: Point[];
}

function svg(tag: string, attrs: Record<string, string | number>, text?: string): SVGElement {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}

function groupEvents(result: BatchResult): Group[] {
  const startOf = new Map<number, string>();
  let sameSchedule = true;
  for (const run of result.runs) {
    for (const e of run.events) {
      const signature = `${e.startTick}:${e.spec.kind}`;
      if ((startOf.get(e.index) ?? signature) !== signature) sameSchedule = false;
      startOf.set(e.index, signature);
    }
  }
  const groups = new Map<string, Group>();
  for (const run of result.runs) {
    for (const outcome of run.events) {
      const key = sameSchedule ? String(outcome.index) : outcome.spec.kind;
      let group = groups.get(key);
      if (!group) {
        const title = sameSchedule ? `${describeEvent(outcome.spec)}　tick ${fmt(outcome.startTick, 0)}` : EVENT_LABEL[outcome.spec.kind];
        groups.set(key, (group = { title, color: EVENT_COLOR[outcome.spec.kind], points: [] }));
      }
      group.points.push({ seed: run.seed, outcome });
    }
  }
  return [...groups.entries()].sort((a, b) => (sameSchedule ? Number(a[0]) - Number(b[0]) : 0)).map(([, group]) => group);
}

function countAxis(value: number): { max: number; steps: number } {
  if (value <= 0) return { max: 1, steps: 1 };
  const unit = 10 ** Math.floor(Math.log10(value));
  const m = [1, 2, 5, 10].find((k) => k * unit >= value) ?? 10;
  const steps = unit >= 10 ? (m === 2 ? 4 : 5) : m === 10 ? 5 : m;
  return { max: m * unit, steps };
}

function scatter(group: Group): HTMLElement {
  const figure = document.createElement('figure');
  figure.className = 'scatter';
  const caption = document.createElement('figcaption');
  const swatch = document.createElement('i');
  swatch.style.background = group.color;
  const title = document.createElement('strong');
  title.textContent = group.title;
  // Why not plot every run: a run that was already extinct before this event says nothing about the event, and would pile up at the origin as fake deaths.
  const plotted = group.points.filter((p) => p.outcome.before !== null && p.outcome.before.population > 0);
  const survived = plotted.filter((p) => p.outcome.survived).length;
  const tally = document.createElement('span');
  tally.textContent = `生存 ${survived} / ${plotted.length}`;
  caption.append(swatch, title, tally);

  const xs = plotted.map((p) => p.outcome.before!.diversity);
  const xLow = Math.min(...xs, 1);
  const xHigh = Math.max(...xs, 0);
  const pad = (xHigh - xLow) * 0.15 || 0.05;
  const x0 = Math.max(0, xLow - pad);
  const x1 = Math.max(x0 + 1e-6, xHigh + pad);
  const yAxis = countAxis(Math.max(...plotted.map((p) => p.outcome.minPopulationAfter), 0));
  const px = (v: number) => PAD.left + ((v - x0) / (x1 - x0)) * (W - PAD.left - PAD.right);
  const py = (v: number) => H - PAD.bottom - (v / yAxis.max) * (H - PAD.top - PAD.bottom);

  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H });
  for (let i = 0; i <= 4; i++) {
    const gx = x0 + ((x1 - x0) * i) / 4;
    root.append(
      svg('line', { class: 'grid', x1: px(gx), x2: px(gx), y1: py(0), y2: py(yAxis.max) }),
      svg('text', { x: px(gx), y: H - PAD.bottom + 16, 'text-anchor': 'middle' }, gx.toFixed(3)),
    );
  }
  for (let i = 0; i <= yAxis.steps; i++) {
    const gy = (yAxis.max * i) / yAxis.steps;
    root.append(
      svg('line', { class: 'grid', x1: px(x0), x2: px(x1), y1: py(gy), y2: py(gy) }),
      svg('text', { x: PAD.left - 8, y: py(gy) + 4, 'text-anchor': 'end' }, fmt(gy, 0)),
    );
  }
  for (const p of plotted) {
    const point = svg('circle', {
      class: p.outcome.survived ? 'point survived' : 'point died',
      cx: px(p.outcome.before!.diversity),
      cy: py(p.outcome.minPopulationAfter),
      r: 5,
      'data-seed': p.seed,
    });
    point.append(svg('title', {}, `seed ${p.seed}　多様性 ${p.outcome.before!.diversity.toFixed(3)}　最小 ${p.outcome.minPopulationAfter}`));
    root.append(point);
  }
  figure.append(caption, root);
  return figure;
}

export function renderBatch(root: HTMLElement, result: BatchResult): void {
  const head = document.createElement('header');
  const name = document.createElement('strong');
  name.textContent = result.scenario.name;
  const runs = document.createElement('span');
  runs.textContent = `${result.runs.length} seed`;
  const legend = document.createElement('span');
  legend.className = 'legend';
  legend.innerHTML =
    '<svg width="12" height="12"><circle class="point survived" cx="6" cy="6" r="5"/></svg>生存　' +
    '<svg width="12" height="12"><circle class="point died" cx="6" cy="6" r="5"/></svg>全滅　' +
    '横 イベント直前の多様性　縦 イベント後の最小個体数';
  head.append(name, runs, legend);
  const grid = document.createElement('div');
  grid.className = 'scatters';
  grid.append(...groupEvents(result).map(scatter));
  root.replaceChildren(head, grid);
}
