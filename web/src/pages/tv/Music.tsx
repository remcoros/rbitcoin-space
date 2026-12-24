// The TV view's music (docs/DESIGN.md "TV view"): a toggle in the kiosk's controls that loads the
// engine only when wanted, feeds it the chain while it is on, and remembers the choice, so a
// screen that reloads after a deploy plays again.
import { type Accessor, createEffect, createSignal, onCleanup } from "solid-js";
import type { createMusic, Music, Sound } from "./music/music";

/** Local storage: "on" while music is wanted, across reloads. */
const KEY = "tv-music";

/**
 * The button's `data-music`: off; on and starting; on but held until a press, since the browser
 * sounds a page only after one (or it suspended or interrupted the audio); or sounding.
 */
export type MusicState = "off" | "starting" | "waiting" | "playing";

interface Engine {
  createMusic: typeof createMusic;
}
let loading: Promise<Engine> | undefined;
/** The engine's code, fetched once; a failed fetch (a deploy removed it) is asked again next time. */
function load(): Promise<Engine> {
  loading ??= import("./music/music").catch((e: unknown) => {
    loading = undefined;
    throw e;
  });
  return loading;
}

export function MusicToggle(props: {
  /** Whether the controls show: the engine is fetched then, ahead of a press. */
  controls: Accessor<boolean>;
  /** The tip's height: a new highest is a block found, and a reorg's lower tip is not. */
  height: Accessor<number | undefined>;
  /** The next block's median fee rate, sat/vB. */
  fees: Accessor<number | undefined>;
  /** What arrives in the mempool, vB/s. */
  arrivals: Accessor<number | undefined>;
}) {
  let music: Music | undefined;
  let unsubscribe: (() => void) | undefined;
  let gone = false;
  /** A context made in a press before the engine loaded, so the press lets it sound. */
  let early: AudioContext | undefined;
  // Decisions read `on` and the engine itself: a signal written in a handler reads its old value
  // until the batch flushes. The signals are for the button.
  let on = remembered();
  const [wanted, setWanted] = createSignal(on);
  const [sound, setSound] = createSignal<Sound>("off");
  /** Why the last try stood the button off, for its tooltip; undefined while nothing failed. */
  const [trouble, setTrouble] = createSignal<string | undefined>();
  /** A press already asked held music to play; the next press while it still waits turns it off. */
  let asked = false;
  const want = (v: boolean) => {
    on = v;
    asked = false;
    setWanted(v);
  };
  const state = () => stateOf(wanted(), sound());
  const now = () => stateOf(on, music?.state() ?? "off");

  const begin = (m: Music) => {
    if (!on || gone) return;
    const fees = props.fees();
    const arrivals = props.arrivals();
    if (fees !== undefined) m.setFees(fees);
    if (arrivals !== undefined) m.setArrivals(arrivals);
    const ctx = early;
    early = undefined;
    m.start(ctx);
    // No audio context to be had (none in this browser, or none left): stand off, so neither a
    // press nor every key on the view keeps asking. The choice is kept for the next load.
    if (m.state() === "off") {
      want(false);
      setTrouble("This browser could not play the music");
    } else setTrouble(undefined);
  };
  /** Safari lets a page sound only from a context resumed in the press itself, not after a fetch. */
  const unlock = () => {
    // A touch's pointerdown made it before the gesture counted; its pointerup must ask again.
    if (early) {
      if (early.state !== "running") void early.resume().catch(() => undefined);
      return;
    }
    if (typeof AudioContext === "undefined") return;
    try {
      early = new AudioContext({ latencyHint: "playback" });
      void early.resume().catch(() => undefined);
    } catch {
      early = undefined;
    }
  };
  const dropEarly = () => {
    void early?.close().catch(() => undefined);
    early = undefined;
  };
  const play = () => {
    if (music) {
      begin(music);
      return;
    }
    load().then(
      ({ createMusic }) => {
        if (gone) return;
        if (!music) {
          music = createMusic();
          unsubscribe = music.subscribe((s) => {
            if (s === "sounding") asked = false;
            setSound(s);
          });
        }
        begin(music);
      },
      () => {
        // No engine to be had: the button stands off; the choice is kept for the next load.
        // WebKit answers every later import of a failed script with the same failure, so only
        // a reload asks again there (docs/FRONTEND.md "When a page's files fail to load").
        dropEarly();
        if (gone) return;
        want(false);
        setTrouble("The music could not be downloaded: reload the page to try again");
      },
    );
  };
  const press = () => {
    // A press on music that sounds stops it; while it starts or waits, a press is for playing,
    // and a second press on music that still waits stops it, so a browser that never lets it
    // sound cannot hold it on.
    const at = now();
    if (at === "playing" || (at === "waiting" && asked)) {
      want(false);
      remember(false);
      music?.stop();
      return;
    }
    want(true);
    setTrouble(undefined);
    asked = at === "waiting";
    remember(true);
    if (!music) unlock();
    play();
  };

  // A reload with music on starts it at once: a browser that allows it sounds, any other waits
  // for the first press, a key or a pointer, anywhere on the view.
  if (on) play();
  let button: HTMLButtonElement | undefined;
  const wake = (e: Event) => {
    if (!on || now() === "playing") return;
    // The button's own press decides there, from the state before this gesture resumed anything.
    const own = e.target instanceof Node && button?.contains(e.target);
    if (own && (!(e instanceof KeyboardEvent) || e.key === "Enter" || e.key === " ")) return;
    if (music) music.start();
    else unlock();
  };
  window.addEventListener("keydown", wake, true);
  window.addEventListener("pointerdown", wake, true);
  // A touch lets a page sound at its end, not its start.
  window.addEventListener("pointerup", wake, true);

  createEffect(props.controls, (shown) => {
    if (shown) void load().catch(() => undefined);
  });
  createEffect(props.fees, (rate) => {
    if (on && rate !== undefined) music?.setFees(rate);
  });
  createEffect(props.arrivals, (vbps) => {
    if (on && vbps !== undefined) music?.setArrivals(vbps);
  });
  // The first height is the page arriving, not a block; a reorg's fork point is lower, not new.
  let highest: number | undefined;
  createEffect(props.height, (h) => {
    if (h === undefined) return;
    const found = highest !== undefined && h > highest;
    if (highest === undefined || h > highest) highest = h;
    if (found && on) music?.block();
  });

  onCleanup(() => {
    gone = true;
    window.removeEventListener("keydown", wake, true);
    window.removeEventListener("pointerdown", wake, true);
    window.removeEventListener("pointerup", wake, true);
    unsubscribe?.();
    music?.stop();
    dropEarly();
  });

  return (
    <button
      type="button"
      class="btn tv-controls__btn"
      aria-pressed={state() === "off" ? "false" : "true"}
      data-music={state()}
      title={state() === "waiting" ? "Plays after a press: a key or a tap" : trouble()}
      onClick={press}
      ref={(el) => {
        button = el;
      }}
    >
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M7.5 14.5V5.5l9-2V13" />
        <circle cx="5.5" cy="14.5" r="2" />
        <circle cx="14.5" cy="13" r="2" />
      </svg>
      Music
    </button>
  );
}

function stateOf(on: boolean, sound: Sound): MusicState {
  if (!on) return "off";
  if (sound === "sounding") return "playing";
  return sound === "held" ? "waiting" : "starting";
}

function remembered(): boolean {
  try {
    return localStorage.getItem(KEY) === "on";
  } catch {
    return false;
  }
}

function remember(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, "on");
    else localStorage.removeItem(KEY);
  } catch {
    // Storage blocked (private mode): the choice holds for this page only.
  }
}
