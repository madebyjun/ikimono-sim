export {};

declare global {
  interface Window {
    __viewer: {
      state(): {
        frameTick: number | null;
        population: number | null;
        playhead: number;
        playing: boolean;
        computedTick: number;
        done: boolean;
        scenario: string | null;
        progressTicks: number[];
        selectedId: number | null;
        presence: string | null;
        batchPoints: number;
        busy: boolean;
      };
      creature(index: number): { id: number; sensePx: number; x: number; y: number } | null;
      brightnessAt(x: number, y: number): number;
      worldHash(): string;
      drawTimes(repeats: number): number[];
    };
  }
}
