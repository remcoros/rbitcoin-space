// The chime the transaction page plays when a transaction confirms while it is open. Drawn by the
// browser (Web Audio), so there is no file to fetch and nothing to license. Browsers let a page
// make a sound only after the reader has pressed or typed on it, and iOS only once the audio was
// started inside such a press: `arm` listens for one while the page waits.
import { createSignal } from "solid-js";

const KEY = "chime";

function stored(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    // Storage blocked (private mode): on, the default.
    return true;
  }
}

/** Whether it plays, read as it is set: a signal's write shows only at the next flush. */
let enabled = stored();
const [on, setOn] = createSignal(enabled);

/** Whether the chime plays, for the page to draw: on unless the reader turned it off. */
export { on as chimeOn };

function apply(next: boolean): void {
  enabled = next;
  setOn(next);
}

// Turned on or off in another tab: that tab's transaction pages follow it at once.
window.addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === null) apply(stored());
});

/** Turns the chime on or off here and on every transaction page after. */
export function setChime(next: boolean): void {
  apply(next);
  try {
    if (next) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, "off");
  } catch {
    // Storage blocked: the choice still holds on this page.
  }
  if (next) unlock();
}

/** The two notes, rising a fourth (G5, C6), and when each starts after the first, in seconds. */
const NOTES = [
  { hz: 783.99, at: 0 },
  { hz: 1046.5, at: 0.13 },
] as const;
/** How long each note rings down, in seconds. */
const RING_S = 1.3;
/** Loud enough to hear in another tab, never startling. */
const PEAK = 0.16;
/** A chime the browser lets start later than this is news no longer, and is dropped. */
const LATE_MS = 2000;

let ctx: AudioContext | undefined;
let rest: ReturnType<typeof setTimeout> | undefined;

/**
 * The page's one audio context, made only once the browser lets it make a sound: inside a press
 * or a key (`pressed`), or after one.
 */
function context(pressed = false): AudioContext | undefined {
  if (ctx) return ctx;
  if (typeof AudioContext === "undefined") return undefined;
  // Made before any press, Chrome would start it silenced and warn in the console. Firefox
  // before 120 has no `userActivation`: there it is made only inside a press.
  const active =
    pressed || ("userActivation" in navigator && navigator.userActivation.hasBeenActive);
  if (!active) return undefined;
  try {
    ctx = new AudioContext();
  } catch {
    return undefined;
  }
  return ctx;
}

/** Inside a press or a key: starts the audio, which iOS allows only there. */
function unlock(): void {
  const c = context(true);
  if (!c || c.state === "running") return;
  // iOS starts the audio only once something has played inside the press: one silent sample.
  const src = c.createBufferSource();
  src.buffer = c.createBuffer(1, 1, c.sampleRate);
  src.connect(c.destination);
  src.start();
  c.resume().catch(() => undefined);
}

/**
 * Listens for the reader's first press or key, so a chime can play later; while a transaction
 * waits and the chime is on. Returns a function that stops listening and lets the audio rest.
 */
export function arm(): () => void {
  const opts = { capture: true, passive: true } as const;
  const once = () => {
    unlock();
    stop();
  };
  // `click` and `keydown` are the events browsers count as the reader's activation on every
  // input: a touch's `pointerdown` is not one.
  const stop = () => {
    document.removeEventListener("click", once, opts);
    document.removeEventListener("keydown", once, opts);
  };
  document.addEventListener("click", once, opts);
  document.addEventListener("keydown", once, opts);
  return () => {
    stop();
    if (rest === undefined) suspend();
  };
}

function suspend(): void {
  // Not only when running: a `resume` from the same press may not have taken effect yet, and a
  // suspend asked now is queued behind it.
  if (ctx && ctx.state !== "closed") ctx.suspend().catch(() => undefined);
}

/** Keeps the audio awake for `ms` from now, then lets it rest: one timer, the newest wins. */
function awake(ms: number): void {
  if (rest !== undefined) clearTimeout(rest);
  rest = setTimeout(() => {
    rest = undefined;
    suspend();
  }, ms);
}

/** Plays the chime, once, if it is on and the browser allows a sound. */
export function chime(): void {
  if (!enabled) return;
  const c = context();
  if (!c) return;
  // Awake while the browser starts the audio, so a page that stops waiting as it confirms does
  // not silence it; a start that never comes lets it rest at the deadline.
  awake(LATE_MS);
  // A browser can hold `resume` until the reader's next press, perhaps on another page by then.
  // Elapsed time, not the wall clock, which the system may set forward or back meanwhile.
  const asked = performance.now();
  c.resume().then(
    () => {
      if (!enabled || performance.now() - asked >= LATE_MS) return;
      ring(c);
      // Awake from the first note to the last one's end, however late the start came.
      awake(((NOTES.at(-1)?.at ?? 0) + RING_S + 0.5) * 1000);
    },
    () => undefined,
  );
}

function ring(c: AudioContext): void {
  const start = c.currentTime + 0.02;
  for (const { hz, at } of NOTES) {
    const t = start + at;
    // A bell is its note and a quieter partial an octave up that fades sooner.
    for (const [mul, peak, len] of [
      [1, PEAK, RING_S],
      [2, PEAK / 4, RING_S / 2],
    ] as const) {
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = "sine";
      osc.frequency.value = hz * mul;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(peak, t + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + len);
      osc.connect(gain).connect(c.destination);
      osc.start(t);
      osc.stop(t + len + 0.05);
    }
  }
}
