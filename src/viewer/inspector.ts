import { BRAIN_HIDDEN, BRAIN_INPUTS, BRAIN_OUTPUTS, TRAITS, TRAIT_RANGES, type CreatureInspection, type SimParams } from '../contract/sim.ts';
import { INPUT_LABEL, OUTPUT_LABEL, TRAIT_LABEL, fmt, hueColor } from './labels.ts';

export type Presence = 'alive' | 'dead' | 'unborn';

const SVG = 'http://www.w3.org/2000/svg';
const BRAIN_W = 288;
const ROW = 15;
const BRAIN_H = BRAIN_INPUTS.length * ROW + 6;
const COLUMN_X = [96, 176, 236];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function nodeY(index: number, count: number): number {
  return BRAIN_H / 2 + (index - (count - 1) / 2) * (count === BRAIN_INPUTS.length ? ROW : ROW * 1.25);
}

export class Inspector {
  onClose: () => void = () => {};
  private readonly root: HTMLElement;
  private readonly swatch = el('span', 'swatch');
  private readonly title = el('strong');
  private readonly lineage = el('span', 'lineage');
  private readonly fate = el('p', 'fate');
  private readonly energyBar = el('i');
  private readonly energyValue = el('output');
  private readonly ageBar = el('i');
  private readonly ageValue = el('output');
  private readonly comfort = el('i', 'comfort');
  private readonly tempMark = el('i', 'mark');
  private readonly tempValue = el('output');
  private readonly traitMarks: HTMLElement[] = [];
  private readonly traitValues: HTMLElement[] = [];
  private readonly neurons: SVGElement[][] = [[], [], []];

  constructor(root: HTMLElement) {
    this.root = root;
    const head = el('header');
    const close = el('button', 'close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '選択を解除');
    close.addEventListener('click', () => this.onClose());
    head.append(this.swatch, this.title, this.lineage, close);

    const vitals = el('dl', 'vitals');
    vitals.append(
      ...this.meter('エネルギー', this.energyBar, this.energyValue),
      ...this.meter('年齢', this.ageBar, this.ageValue),
    );
    const tempTrack = el('span', 'track');
    tempTrack.append(this.comfort, this.tempMark);
    const tempCell = el('dd');
    tempCell.append(tempTrack, this.tempValue);
    vitals.append(el('dt', undefined, '温度'), tempCell);

    const traits = el('dl', 'traits');
    for (const name of TRAITS) {
      const track = el('span', 'track');
      const mark = el('i', 'mark');
      track.append(mark);
      const value = el('output');
      const cell = el('dd');
      cell.append(track, value);
      traits.append(el('dt', undefined, TRAIT_LABEL[name]), cell);
      this.traitMarks.push(mark);
      this.traitValues.push(value);
    }

    root.append(head, this.fate, vitals, traits, this.buildBrain());
  }

  private meter(label: string, bar: HTMLElement, value: HTMLElement): HTMLElement[] {
    const track = el('span', 'track');
    bar.className = 'fill';
    track.append(bar);
    const cell = el('dd');
    cell.append(track, value);
    return [el('dt', undefined, label), cell];
  }

  private buildBrain(): SVGElement {
    const root = svg('svg', { class: 'brain', viewBox: `0 0 ${BRAIN_W} ${BRAIN_H}`, width: BRAIN_W, height: BRAIN_H });
    const counts = [BRAIN_INPUTS.length, BRAIN_HIDDEN, BRAIN_OUTPUTS.length];
    const links = svg('g', { class: 'links' });
    for (let layer = 0; layer < 2; layer++) {
      for (let a = 0; a < counts[layer]!; a++) {
        for (let b = 0; b < counts[layer + 1]!; b++) {
          links.append(svg('line', { x1: COLUMN_X[layer]!, y1: nodeY(a, counts[layer]!), x2: COLUMN_X[layer + 1]!, y2: nodeY(b, counts[layer + 1]!) }));
        }
      }
    }
    root.append(links);
    counts.forEach((count, layer) => {
      for (let i = 0; i < count; i++) {
        const y = nodeY(i, count);
        const circle = svg('circle', { class: `neuron layer-${layer}`, cx: COLUMN_X[layer]!, cy: y, r: 5 });
        this.neurons[layer]!.push(circle);
        root.append(svg('circle', { class: 'backing', cx: COLUMN_X[layer]!, cy: y, r: 5 }), circle);
        if (layer === 0) {
          const label = svg('text', { x: COLUMN_X[0]! - 10, y: y + 3.5, 'text-anchor': 'end' });
          label.textContent = INPUT_LABEL[i]!;
          root.append(label);
        }
        if (layer === 2) {
          const label = svg('text', { x: COLUMN_X[2]! + 10, y: y + 3.5 });
          label.textContent = OUTPUT_LABEL[i]!;
          root.append(label);
        }
      }
    });
    return root;
  }

  hide(): void {
    this.root.hidden = true;
  }

  show(inspection: CreatureInspection, presence: Presence, lastSeenTick: number, params: SimParams): void {
    this.root.hidden = false;
    this.root.dataset['presence'] = presence;
    this.root.dataset['id'] = String(inspection.id);
    this.swatch.style.background = hueColor(inspection.traits.hue);
    this.title.textContent = `#${inspection.id}`;
    const parents = inspection.parents ? `　親 #${inspection.parents[0]} × #${inspection.parents[1]}` : '';
    this.lineage.textContent = `種 ${inspection.speciesId}　世代 ${inspection.generation}${parents}`;
    this.fate.textContent =
      presence === 'dead' ? `死亡　tick ${fmt(lastSeenTick, 0)} まで生存` : presence === 'unborn' ? `tick ${fmt(lastSeenTick, 0)} にはまだいない` : '';
    this.fate.hidden = presence === 'alive';

    this.energyBar.style.width = `${Math.min(100, Math.max(0, (inspection.energy / inspection.maxEnergy) * 100))}%`;
    this.energyValue.textContent = `${fmt(inspection.energy, 0)} / ${fmt(inspection.maxEnergy, 0)}`;
    this.ageBar.style.width = `${Math.min(100, (inspection.age / params.maxAge) * 100)}%`;
    this.ageValue.textContent = `${fmt(inspection.age, 0)}${inspection.mature ? '' : '　幼体'}`;

    const [tMin, tMax] = TRAIT_RANGES.optimalTemp;
    const pos = (t: number) => Math.min(100, Math.max(0, ((t - tMin) / (tMax - tMin)) * 100));
    const lo = pos(inspection.traits.optimalTemp - inspection.traits.tempTolerance);
    const hi = pos(inspection.traits.optimalTemp + inspection.traits.tempTolerance);
    this.comfort.style.left = `${lo}%`;
    this.comfort.style.width = `${hi - lo}%`;
    this.tempMark.style.left = `${pos(inspection.temperatureHere)}%`;
    this.tempValue.textContent = `${inspection.temperatureHere.toFixed(1)}°`;

    TRAITS.forEach((name, i) => {
      const [min, max] = TRAIT_RANGES[name];
      const value = inspection.traits[name];
      this.traitMarks[i]!.style.left = `${Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100))}%`;
      this.traitValues[i]!.textContent = fmt(value, max - min > 20 ? 1 : 2);
    });

    const layers = [inspection.brain.inputs, inspection.brain.hidden, inspection.brain.outputs];
    layers.forEach((values, layer) => {
      this.neurons[layer]!.forEach((circle, i) => {
        const v = Math.min(1, Math.max(-1, values[i] ?? 0));
        circle.setAttribute('fill', v >= 0 ? '#e8a33d' : '#5aa2d6');
        circle.setAttribute('fill-opacity', Math.abs(v).toFixed(3));
        circle.setAttribute('data-value', v.toFixed(3));
      });
    });
  }
}
