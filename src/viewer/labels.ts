import type { DeathCause, EnvEventKind, EnvEventSpec, TraitName } from '../contract/sim.ts';

export const TRAIT_LABEL: Record<TraitName, string> = {
  size: '大きさ',
  maxSpeed: '最高速',
  senseRange: '感覚範囲',
  optimalTemp: '最適温度',
  tempTolerance: '温度耐性',
  reproThreshold: '交配しきい値',
  offspringInvestment: '子への投資',
  hue: '色',
  matePickiness: '選り好み',
  diet: '食性',
};

export const INPUT_LABEL = ['餌 前', '餌 左', '足元の餌', '他個体 前', '他個体 左', '近さ', '体格差', '色の差', 'エネルギー', '温度ストレス', '前方の温度'];
export const OUTPUT_LABEL = ['旋回', '推進'];

export const DEATH_CAUSES: readonly DeathCause[] = ['starvation', 'oldAge', 'temperature', 'wipe', 'predation'];
export const DEATH_LABEL: Record<DeathCause, string> = {
  starvation: '餓死',
  oldAge: '老衰',
  temperature: '温度',
  wipe: '壊滅',
  predation: '捕食',
};
export const DEATH_COLOR: Record<DeathCause, string> = {
  starvation: '#b9801f',
  oldAge: '#8a9490',
  temperature: '#2f6f9f',
  wipe: '#a8325a',
  predation: '#5b4b8a',
};

export const EVENT_LABEL: Record<EnvEventKind, string> = {
  temperatureShift: '温度変化',
  famine: '飢饉',
  regionWipe: '壊滅',
};
export const EVENT_COLOR: Record<EnvEventKind, string> = {
  temperatureShift: '#2f6f9f',
  famine: '#b9801f',
  regionWipe: '#a8325a',
};

export function describeEvent(spec: EnvEventSpec): string {
  switch (spec.kind) {
    case 'temperatureShift':
      return `温度 ${spec.delta > 0 ? '+' : '−'}${fmt(Math.abs(spec.delta), 1)}°`;
    case 'famine':
      return `飢饉 ×${fmt(spec.foodGrowthMultiplier, 3)}`;
    case 'regionWipe':
      return `壊滅 半径 ${fmt(spec.radius, 0)}`;
  }
}

export function fmt(value: number, digits: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: digits });
}

export function hueColor(hue: number, lightness = 62, alpha = 1): string {
  return `hsl(${Math.round(hue * 360)} 72% ${lightness}% / ${alpha})`;
}
