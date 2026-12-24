// Render the music to a buffer, faster than real time, with the same player the page uses. For
// listening to a change and measuring it (loudness, peaks, the fee's brightness); the page never
// loads it.

import { createPlayer } from "./sound";

/** Something the chain does at `at` seconds into the render. */
export interface Cue {
  readonly at: number;
  readonly fees?: number;
  readonly arrivals?: number;
  readonly block?: true;
}

export interface RenderOptions {
  readonly sampleRate?: number;
  readonly channels?: number;
  /** Called once a second of render time, with the notes then holding nodes. */
  readonly onStep?: (at: number, voices: number) => void;
}

// Bars are written a second at a time, as the live clock writes them, so a long render holds
// only the notes about to sound, never the whole piece's nodes at once.
const STEP = 1;
const AHEAD = 1.5;

export function render(
  seconds: number,
  cues: readonly Cue[],
  seed: number,
  options: RenderOptions = {},
): Promise<AudioBuffer> {
  const rate = options.sampleRate ?? 44_100;
  const ctx = new OfflineAudioContext(options.channels ?? 2, Math.ceil(seconds * rate), rate);
  const player = createPlayer(ctx, seed);
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh array; toSorted is newer than the browsers we build for
  const queue = [...cues].sort((a, b) => a.at - b.at);
  player.fadeIn(0);
  const step = (at: number) => {
    while (queue.length > 0 && (queue[0]?.at ?? 0) < at + STEP) {
      const cue = queue.shift();
      if (!cue) break;
      player.writeUntil(cue.at);
      if (cue.fees !== undefined) player.fees(cue.fees, cue.at);
      if (cue.arrivals !== undefined) player.arrivals(cue.arrivals);
      if (cue.block) player.block(cue.at);
    }
    player.writeUntil(Math.min(seconds, at + AHEAD));
    options.onStep?.(at, player.voices());
    const later = at + STEP;
    if (later < seconds - 0.01) {
      void ctx.suspend(later).then(() => {
        step(later);
        return ctx.resume();
      });
    }
  };
  step(0);
  return ctx.startRendering().finally(() => player.dispose());
}
