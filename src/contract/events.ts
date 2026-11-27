import type { EnvEventSpec } from './sim.ts';

export function eventEndTick(spec: EnvEventSpec): number | null {
  switch (spec.kind) {
    case 'temperatureShift':
      return spec.durationTicks === null ? null : spec.atTick + 2 * Math.max(1, spec.rampTicks) + spec.durationTicks;
    case 'famine':
      return spec.atTick + spec.durationTicks;
    case 'regionWipe':
      return spec.atTick + 1;
  }
}

export function temperatureOffsetAt(spec: EnvEventSpec, tick: number): number {
  if (spec.kind !== 'temperatureShift' || tick < spec.atTick) return 0;
  const ramp = Math.max(1, spec.rampTicks);
  const sinceStart = tick - spec.atTick;
  if (sinceStart < ramp) return (spec.delta * sinceStart) / ramp;
  if (spec.durationTicks === null) return spec.delta;
  const sinceHoldEnd = sinceStart - ramp - spec.durationTicks;
  if (sinceHoldEnd < 0) return spec.delta;
  if (sinceHoldEnd < ramp) return spec.delta - (spec.delta * sinceHoldEnd) / ramp;
  return 0;
}

export function seasonOffsetAt(amplitude: number, periodTicks: number, tick: number): number {
  const phase = (tick % periodTicks) / periodTicks;
  return amplitude * (1 - 4 * Math.abs(phase - 0.5));
}

export function latitudeOffset(latitudeGradient: number, y: number, worldHeight: number): number {
  return latitudeGradient * (0.5 - Math.abs((2 * y) / worldHeight - 1));
}
