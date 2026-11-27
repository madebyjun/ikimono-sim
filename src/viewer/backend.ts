import type { ReplayService } from '../contract/replay.ts';
import type { SimChoice } from '../contract/sim.ts';
import { replay } from '../replay/index.ts';

export const SIMS: readonly SimChoice[] = ['real', 'dummy'];

export async function getReplayService(): Promise<ReplayService> {
  return replay;
}
