// Generative lofi played by the chain, for the TV view. Load it with a dynamic import on the first
// press of "Music", so it costs a page nothing until then:
//
//   const { createMusic } = await import("./music/music");
//   const music = createMusic();
//   music.subscribe(show); // "off", "held" until the browser lets it sound, or "sounding"
//   music.start(); // from the press, so the browser lets it sound
//
// The next block's median fee rate sets how bright it sounds, the arrival rate how busy the hats
// are, and a block found rings a bell and turns the chords. Every call is safe at any time: before
// start, while playing, and after stop.

import { createPlayer, type Player } from "./sound";

/**
 * Off: never started, or stopped. Held: started, but its audio context is not running: no press
 * yet, or the browser suspended or interrupted it. Sounding: the context runs.
 */
export type Sound = "off" | "held" | "sounding";

export interface Music {
  /**
   * Start, fading in, or resume a held context. Call it from a user's press: browsers only let a
   * page sound after one. `ctx` is a context made in a press that came before the engine loaded;
   * it is closed if music is already playing.
   */
  start: (ctx?: AudioContext) => void;
  /** Fade out, then close the audio context and let everything go. */
  stop: () => void;
  /** 0 to 1. Kept across stops. */
  setVolume: (v: number) => void;
  /** The next block's median fee rate, sat/vB: cheap is dark, dear is bright. */
  setFees: (rate: number) => void;
  /** What arrives in the mempool, vB/s: busier hats when more arrives. */
  setArrivals: (vbps: number) => void;
  /**
   * A block was found: a bell now, if it sounds, and new chords from the next even bar not yet
   * written (bars are written about a second ahead).
   */
  block: () => void;
  /** Where it stands now; `subscribe` hears each change. */
  state: () => Sound;
  /** Call `listener` with the state whenever it changes. Returns the unsubscribe. */
  subscribe: (listener: (s: Sound) => void) => () => void;
  /** For tests: notes holding nodes, bars started late, and the context's state. */
  stats: () => { voices: number; late: number; state: AudioContextState | "none" };
}

// Bars are written this far ahead of the clock. The tick comes from a worker every 250 ms; a page
// that cannot start one ticks itself, and a hidden page's own timer can fire as little as once a
// second, which this still covers.
const LOOKAHEAD = 1.2;
const TICK_MS = 250;
export const FADE_OUT_MS = 1500;

interface Session {
  readonly ctx: AudioContext;
  readonly player: Player;
  stopClock: (() => void) | undefined;
  closing: ReturnType<typeof setTimeout> | undefined;
}

export function createMusic(seed = randomSeed()): Music {
  let session: Session | undefined;
  let volume = 0.8;
  let fees: number | undefined;
  let arrivals: number | undefined;
  let late = 0;
  let starts = 0;
  const listeners = new Set<(s: Sound) => void>();
  let told: Sound = "off";

  const state = (): Sound => {
    if (!session || session.closing !== undefined) return "off";
    return session.ctx.state === "running" ? "sounding" : "held";
  };
  const notify = () => {
    const now = state();
    if (now === told) return;
    told = now;
    for (const l of listeners) l(now);
  };
  // Anything but running (suspended, or Safari's interrupted) needs a resume, which only a press
  // can give.
  const wake = (ctx: AudioContext) => {
    if (ctx.state !== "running") void ctx.resume().catch(() => undefined);
  };

  const pump = () => {
    if (!session || session.closing !== undefined) return;
    const { ctx, player } = session;
    if (player.catchUp(ctx.currentTime)) late++;
    player.writeUntil(ctx.currentTime + LOOKAHEAD);
  };
  const onVisibility = () => pump();

  function run(s: Session) {
    s.stopClock = startClock(pump);
    document.addEventListener("visibilitychange", onVisibility);
    pump();
  }

  function halt(s: Session) {
    s.stopClock?.();
    s.stopClock = undefined;
    document.removeEventListener("visibilitychange", onVisibility);
  }

  function close(s: Session) {
    halt(s);
    s.ctx.removeEventListener("statechange", notify);
    s.player.dispose();
    void s.ctx.close().catch(() => undefined);
    if (session === s) session = undefined;
    notify();
  }

  return {
    start(given) {
      if (session) {
        if (given && given !== session.ctx) void given.close().catch(() => undefined);
        wake(session.ctx);
        if (session.closing !== undefined) {
          // Pressed again while fading out: come back rather than start over.
          clearTimeout(session.closing);
          session.closing = undefined;
          session.player.fadeIn(session.ctx.currentTime);
          run(session);
        }
        notify();
        return;
      }
      let ctx: AudioContext;
      try {
        ctx = given ?? new AudioContext({ latencyHint: "playback" });
      } catch {
        return;
      }
      // Each start is new music: the same seed would replay the same opening.
      const player = createPlayer(ctx, (seed + starts++ * 0x9e37) >>> 0);
      const now = ctx.currentTime;
      player.volume(volume, now);
      if (fees !== undefined) player.fees(fees, now);
      if (arrivals !== undefined) player.arrivals(arrivals);
      player.fadeIn(now);
      session = { ctx, player, stopClock: undefined, closing: undefined };
      ctx.addEventListener("statechange", notify);
      wake(ctx);
      run(session);
      notify();
    },
    stop() {
      const s = session;
      if (!s || s.closing !== undefined) return;
      halt(s);
      s.player.fadeOut(s.ctx.currentTime);
      s.closing = setTimeout(() => close(s), FADE_OUT_MS);
      notify();
    },
    setVolume(v) {
      if (!Number.isFinite(v)) return;
      volume = Math.min(1, Math.max(0, v));
      session?.player.volume(volume, session.ctx.currentTime);
      pump();
    },
    setFees(rate) {
      if (!Number.isFinite(rate) || rate < 0) return;
      fees = rate;
      session?.player.fees(rate, session.ctx.currentTime);
    },
    setArrivals(vbps) {
      if (!Number.isFinite(vbps) || vbps < 0) return;
      arrivals = vbps;
      session?.player.arrivals(vbps);
    },
    block() {
      if (!session || session.closing !== undefined) return;
      // A held context would ring the bell whenever it next runs, long after the block.
      const ring = session.ctx.state === "running";
      session.player.block(session.ctx.currentTime + 0.02, ring);
      pump();
    },
    state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stats: () => ({
      voices: session?.player.voices() ?? 0,
      late,
      state: session?.ctx.state ?? "none",
    }),
  };
}

/**
 * Call `tick` every 250 ms, from a worker when the page can start one, and from the page's own
 * timer when it cannot (or when its file fails to load, say after a deploy). Returns the stop.
 */
function startClock(tick: () => void): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let worker: Worker | undefined;
  let stopped = false;
  // A worker's error can come after the stop, when no one would clear the timer.
  const fallBack = () => {
    worker?.terminate();
    if (stopped) return;
    timer ??= setInterval(tick, TICK_MS);
  };
  try {
    worker = new Worker(new URL("tick.ts", import.meta.url), { type: "module" });
    worker.addEventListener("message", tick);
    worker.addEventListener("error", fallBack);
  } catch {
    fallBack();
  }
  return () => {
    stopped = true;
    worker?.terminate();
    if (timer !== undefined) clearInterval(timer);
  };
}

function randomSeed() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] ?? 1;
}
