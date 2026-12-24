// What lets the TV view run unattended on a wall screen (docs/DESIGN.md "TV view"): controls that
// show on input, a cursor that hides, Escape to leave, the palette's shortcut, the screen kept
// awake, music on request, and a reload once the server runs a new release. All of it ends when
// the page is left.
import { useNavigate } from "@solidjs/router";
import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { loadConfig } from "../../lib/config";
import { type Network, onNetwork, paths } from "../../lib/network";
import { underBase } from "../../lib/site";
import { IDLE, type Opener } from "../../palette/opener";
import { PaletteKey } from "../../palette/PaletteKey";
import { ThemeToggle } from "../../shell/ThemeToggle";
import {
  calm,
  IDLE_MS,
  idleTimer,
  moved,
  paletteBusy,
  type Point,
  type Release,
  readRelease,
} from "./kiosk";
import { MusicToggle } from "./Music";
import { watchRelease } from "./release";

/** The root's class while the cursor is hidden (TvPage.css). */
const CURSORLESS = "tv-cursorless";
/** Session storage: the releases this tab reloaded for, by commit or version, space-separated. */
const RELOADED = "tv-reload";
/** An Escape this soon after full screen ended was the one that ended it. */
const FULL_ESCAPE_MS = 1000;

/**
 * Whether a note is open: the only pop-up on this page, its element in the page only while it
 * shows. Its Escape closes it, and a reload waits for it.
 */
const noteOpen = () => document.querySelector(".note") !== null;

export function KioskMode(props: {
  network: Network;
  tip: () => string | undefined;
  /** The tip's height, the next block's median fee rate and the arrival rate, for the music. */
  height: () => number | undefined;
  fees: () => number | undefined;
  arrivals: () => number | undefined;
}) {
  const navigate = useNavigate();
  const root = document.documentElement;
  const canFull = document.fullscreenEnabled && typeof root.requestFullscreen === "function";
  const [shown, setShown] = createSignal(false);
  const [full, setFull] = createSignal(document.fullscreenElement !== null);
  let bar: HTMLDivElement | undefined;
  /** The palette's state, from its opener: open, closing or downloading to open holds Escape. */
  let palette: Opener = IDLE;
  /** Whether full screen is this page's doing, so leaving the page ends it. */
  let entered = false;
  /** Whether the full screen ending now is the button's doing, not the browser's Escape. */
  let ours = false;
  /** Whether the page has been left, for a full screen the browser grants only after that. */
  let gone = false;
  const open = () => paletteBusy(palette) || noteOpen();
  /** When the last block and the last input came, for the reload's calm moment. */
  let lastBlock = Number.NEGATIVE_INFINITY;
  let lastInput = Number.NEGATIVE_INFINITY;

  // The first tip is the page arriving, not a block.
  createEffect(props.tip, (now, before) => {
    if (before !== undefined && now !== undefined && now !== before) lastBlock = Date.now();
  });

  const leave = () => navigate(onNetwork(props.network, paths.home()));
  // Refused (no user gesture, a policy): the button stays as it was, quietly.
  const toggleFull = async () => {
    if (full()) {
      ours = true;
      try {
        await document.exitFullscreen();
      } catch {
        ours = false;
      }
      return;
    }
    entered = true;
    try {
      await root.requestFullscreen();
      // Granted after a link led off: the next page is an ordinary one.
      if (gone) await document.exitFullscreen();
    } catch {
      // Refused, or already ended.
    }
  };

  onSettled(() => {
    const controls = idleTimer(IDLE_MS, (idle) => {
      setShown(!idle);
      // A button a mouse pressed keeps focus, out of sight once the bar goes: let it go too.
      const focused = document.activeElement;
      if (idle && focused instanceof HTMLElement && bar?.contains(focused)) focused.blur();
    });
    const cursor = idleTimer(IDLE_MS, (idle) => root.classList.toggle(CURSORLESS, idle), false);
    cursor.poke();
    const input = () => {
      lastInput = Date.now();
      controls.poke();
    };

    let at: Point | undefined;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const now = { x: e.screenX, y: e.screenY };
      const real = moved(at, now);
      at = now;
      if (!real) return;
      cursor.poke();
      input();
    };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== "touch") cursor.poke();
      input();
    };
    let fullEnded = Number.NEGATIVE_INFINITY;
    // A wheel is someone reading: it puts the reload off, though it shows nothing.
    const onWheel = () => {
      lastInput = Date.now();
    };
    const onKey = (e: KeyboardEvent) => {
      input();
      if (e.key !== "Escape" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      // A fresh press only, with nothing open or opening: a held key's repeats after a note or the
      // palette closed are still that closing.
      if (e.repeat || e.isComposing || open()) return;
      // In full screen the browser's Escape ends full screen, and only that.
      if (document.fullscreenElement !== null || Date.now() - fullEnded < FULL_ESCAPE_MS) return;
      leave();
    };
    const onFull = () => {
      const on = document.fullscreenElement !== null;
      if (!on) {
        // The browser's Escape ended it: that press is spent. The button's ending spends none.
        if (!ours) fullEnded = Date.now();
        ours = false;
        entered = false;
      }
      setFull(on);
    };
    // Keyboard focus in the bar keeps it; a mouse's press leaves it free to go.
    const onFocusIn = (e: FocusEvent) =>
      controls.hold(e.target instanceof Element && e.target.matches(":focus-visible"));
    const onFocusOut = (e: FocusEvent) =>
      controls.hold(e.relatedTarget instanceof Node && bar?.contains(e.relatedTarget) === true);

    document.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerdown", onDown, { passive: true });
    document.addEventListener("wheel", onWheel, { passive: true });
    // Capture, before a note's own Escape closes it and leaves nothing to tell it was open.
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("fullscreenchange", onFull);
    bar?.addEventListener("focusin", onFocusIn);
    bar?.addEventListener("focusout", onFocusOut);
    const awake = keepAwake();
    // The version the tab first read, wanted only where a side has no commit: taken when it
    // comes, never waited for, so a config that never answers holds nothing up.
    let version = "";
    void loadConfig().then((c) => {
      version = c?.version ?? "";
    });
    // Someone with keyboard focus in the bar is using it, however long they stay.
    const inBar = () => bar?.contains(document.activeElement) === true;
    const release = watchRelease({
      page: () => ({ revision, version }),
      ask: servedRelease,
      tried: readTried,
      keep: keepTried,
      busy: () => !calm(Date.now(), lastBlock, lastInput, open() || inBar()),
      reload: () => window.location.reload(),
    });
    return () => {
      controls.stop();
      cursor.stop();
      root.classList.remove(CURSORLESS);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("fullscreenchange", onFull);
      bar?.removeEventListener("focusin", onFocusIn);
      bar?.removeEventListener("focusout", onFocusOut);
      awake();
      release();
      gone = true;
      // Full screen this page entered ends with it: a link followed from here (the logo, a tile)
      // leads to an ordinary page.
      if (entered && document.fullscreenElement !== null) {
        void document.exitFullscreen().catch(() => undefined);
      }
    };
  });

  return (
    <>
      {/* The header carries the palette's shortcut on every other page. */}
      <PaletteKey
        typed={() => ""}
        query={() => ""}
        keyOnly
        onState={(state) => {
          palette = state;
        }}
      />
      <div
        ref={bar}
        class={["tv-controls", { "tv-controls--shown": shown() }]}
        role="group"
        aria-label="TV view controls"
      >
        <Show when={canFull}>
          <button
            type="button"
            class="btn tv-controls__btn"
            aria-pressed={full() ? "true" : "false"}
            onClick={() => void toggleFull()}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M3.5 8V3.5H8M12 3.5h4.5V8M16.5 12v4.5H12M8 16.5H3.5V12" />
            </svg>
            Full screen
          </button>
        </Show>
        <MusicToggle
          controls={shown}
          height={props.height}
          fees={props.fees}
          arrivals={props.arrivals}
        />
        <ThemeToggle />
        <button type="button" class="btn tv-controls__btn" onClick={leave}>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M8 4.5H4.5v11H8M9 10h7.5M13.5 7l3 3-3 3" />
          </svg>
          Leave TV view
        </button>
      </div>
    </>
  );
}

/**
 * Keeps the screen on while the page is visible, asking again each time it is shown, since the
 * browser lets the lock go when it is hidden. Where the API is missing (an insecure origin, an
 * older browser) or refuses, nothing happens and nothing is said. Returns what lets it go.
 */
function keepAwake(): () => void {
  if (!("wakeLock" in navigator)) return () => undefined;
  let lock: WakeLockSentinel | undefined;
  let asking = false;
  let alive = true;
  const ask = async () => {
    if (!alive || asking || document.visibilityState !== "visible") return;
    if (lock !== undefined && !lock.released) return;
    asking = true;
    try {
      const got = await navigator.wakeLock.request("screen");
      if (alive) lock = got;
      else void got.release().catch(() => undefined);
    } catch {
      // Refused (battery saver, a policy, no permission): the screen may sleep, as on any page.
    } finally {
      asking = false;
    }
  };
  const onVisible = () => void ask();
  document.addEventListener("visibilitychange", onVisible);
  void ask();
  return () => {
    alive = false;
    document.removeEventListener("visibilitychange", onVisible);
    void lock?.release().catch(() => undefined);
  };
}

/** The page's commit, as the server wrote it into the page. */
const revision = document.querySelector('meta[name="revision"]')?.getAttribute("content") ?? "";

/** The release the server runs now, from `/healthz`; undefined when it cannot be had. */
async function servedRelease(signal: AbortSignal): Promise<Release | undefined> {
  try {
    const res = await fetch(underBase("/healthz"), {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal,
    });
    return res.ok ? readRelease(await res.json()) : undefined;
  } catch {
    return undefined;
  }
}

/** The releases this tab reloaded for, or undefined without session storage. */
function readTried(): readonly string[] | undefined {
  try {
    return (sessionStorage.getItem(RELOADED) ?? "").split(" ").filter((k) => k !== "");
  } catch {
    return undefined;
  }
}

function keepTried(tried: readonly string[]): boolean {
  try {
    sessionStorage.setItem(RELOADED, tried.join(" "));
    return true;
  } catch {
    return false;
  }
}
