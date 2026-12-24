// The TV view's kiosk behaviour, as small pure parts (docs/DESIGN.md "TV view"): when the controls
// and the cursor go, how the stage shifts against burn-in, and when a new release reloads it.
import type { Opener } from "../../palette/opener";

/** How long the controls and the cursor stay after the last input, in ms. */
export const IDLE_MS = 3000;

/** What an idle timer is told: input arrived, or something must stay shown until released. */
export interface IdleTimer {
  /** Input: show at once, and go idle `ms` after the last one. */
  poke: () => void;
  /** Kept shown while held (focus in the controls); the wait starts again on release. */
  hold: (on: boolean) => void;
  stop: () => void;
}

/**
 * Says when input has stopped for `ms`. `set` hears each change only: `false` on input, `true`
 * once the wait is over. `idle` is where it starts.
 */
export function idleTimer(ms: number, set: (idle: boolean) => void, idle = true): IdleTimer {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let held = false;
  let now = idle;
  const to = (next: boolean) => {
    if (next === now) return;
    now = next;
    set(next);
  };
  const arm = () => {
    clearTimeout(timer);
    timer = held ? undefined : setTimeout(() => to(true), ms);
  };
  return {
    poke() {
      to(false);
      arm();
    },
    hold(on) {
      held = on;
      if (on) to(false);
      arm();
    },
    stop() {
      clearTimeout(timer);
    },
  };
}

export interface Point {
  x: number;
  y: number;
}

/**
 * Whether a pointer event moved the pointer. Browsers send a move at the same place when the page
 * changes under a still mouse (a tile sliding in), and that must not wake the controls. The first
 * event has nothing to compare with: it is the mouse's first move since the page loaded, so it
 * counts, or a keyboard-only start would never show the cursor again.
 */
export function moved(before: Point | undefined, after: Point): boolean {
  return before === undefined || before.x !== after.x || before.y !== after.y;
}

/**
 * Whether the palette is open, closing, or downloading to open after a press: Escape is then
 * the palette's. A download for a hover's warm-up alone is not.
 */
export function paletteBusy(state: Opener): boolean {
  return state.kind === "loading" ? state.want : state.kind !== "idle";
}

/**
 * The stage's offsets in CSS px, one a block, against burn-in on a screen left on for days: a
 * walk round a 5 px square from where it started, at most 1 px along each axis a step, so no
 * static edge (a label, a rule, the "now" line) stays on the same pixels.
 */
export const NUDGES: readonly (readonly [number, number])[] = [
  [0, 0],
  [1, 0],
  [2, 1],
  [1, 2],
  [0, 2],
  [-1, 1],
  [-2, 0],
  [-1, -1],
  [0, -2],
  [1, -1],
];

/** The offset after `blocks` new blocks. */
export function nudge(blocks: number): readonly [number, number] {
  const n = NUDGES.length;
  return NUDGES[((blocks % n) + n) % n] ?? [0, 0];
}

/** A release as the server names it: its commit, or `unknown`, and its version. */
export interface Release {
  revision: string;
  version: string;
}

const COMMIT = /^[0-9a-f]{40}$/;

/** `/healthz`'s answer, read as a release; undefined for anything else. The body is untrusted. */
export function readRelease(body: unknown): Release | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const revision = "revision" in body && typeof body.revision === "string" ? body.revision : "";
  const version = "version" in body && typeof body.version === "string" ? body.version : "";
  return revision === "" && version === "" ? undefined : { revision, version };
}

/**
 * Whether the server runs another release than the page. By commit where both name one (a build
 * from a checkout or the image); else by version, which a build of `master` between releases
 * does not change; with neither on both sides it cannot tell, so it says no.
 */
export function changed(page: Release, served: Release): boolean {
  if (COMMIT.test(page.revision) && COMMIT.test(served.revision)) {
    return page.revision !== served.revision;
  }
  return page.version !== "" && served.version !== "" && page.version !== served.version;
}

/** What names a release for the reload guard: its commit, or its version without one. */
export function releaseKey(r: Release): string {
  return COMMIT.test(r.revision) ? r.revision : r.version;
}

/**
 * What the release check does with an answer: wait for the next ask, ask again soon because the
 * page is busy, or reload. `tried` is every release this tab reloaded for that did not arrive;
 * one of them answered again means something in between (a cache) still serves the old page, and
 * reloading again would loop, however the releases alternate. Without the list (no session
 * storage) it cannot tell a loop, so it never reloads. The guard comes before `busy`, so a release
 * it will not reload for is asked about at the usual pace, not every few seconds.
 */
export function nextStep(
  page: Release,
  served: Release,
  tried: readonly string[] | undefined,
  busy: boolean,
): "wait" | "busy" | "reload" {
  const key = releaseKey(served);
  if (!changed(page, served) || tried === undefined || key === "" || tried.includes(key)) {
    return "wait";
  }
  return busy ? "busy" : "reload";
}

/** The tried list once the page runs one of them: that reload arrived, so none of it holds now. */
export function settle(tried: readonly string[], page: Release): readonly string[] {
  return tried.includes(releaseKey(page)) ? [] : tried;
}

/** How often the server's release is asked for, in ms: a deploy shows within five minutes. */
export const CHECK_MS = 5 * 60_000;
/** The wait before asking again while the page is busy, in ms. */
export const CALM_RETRY_MS = 15_000;

/**
 * The wait after `failures` failed asks in a row (the server down, mid-deploy): 15 s, doubling,
 * never longer than the usual {@link CHECK_MS}.
 */
export function retryDelay(failures: number): number {
  return Math.min(CHECK_MS, 15_000 * 2 ** Math.max(0, failures - 1));
}

/** How long after a block or the last input the page counts as busy, in ms. */
export const QUIET_MS = 10_000;

/**
 * Whether now is a calm moment to reload: no block in the last {@link QUIET_MS} (its sequence and
 * the figures it moves have long settled), nobody at the controls, and nothing open over the page.
 */
export function calm(now: number, lastBlock: number, lastInput: number, open: boolean): boolean {
  return !open && now - lastBlock >= QUIET_MS && now - lastInput >= QUIET_MS;
}
