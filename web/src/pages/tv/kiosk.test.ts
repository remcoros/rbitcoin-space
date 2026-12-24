import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHECK_MS,
  calm,
  changed,
  IDLE_MS,
  idleTimer,
  moved,
  NUDGES,
  nextStep,
  nudge,
  paletteBusy,
  QUIET_MS,
  readRelease,
  releaseKey,
  retryDelay,
  settle,
} from "./kiosk";

describe("the idle timer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const timer = (idle?: boolean) => {
    const heard: boolean[] = [];
    const t = idleTimer(IDLE_MS, (v) => heard.push(v), idle);
    return { t, heard };
  };

  it("shows on input and hides 3 s after the last one", () => {
    const { t, heard } = timer();
    t.poke();
    expect(heard).toStrictEqual([false]);
    vi.advanceTimersByTime(2000);
    t.poke();
    vi.advanceTimersByTime(2999);
    expect(heard).toStrictEqual([false]);
    vi.advanceTimersByTime(1);
    expect(heard).toStrictEqual([false, true]);
  });

  it("says each change once, however much input arrives", () => {
    const { t, heard } = timer();
    for (let i = 0; i < 5; i++) t.poke();
    vi.advanceTimersByTime(IDLE_MS * 2);
    expect(heard).toStrictEqual([false, true]);
  });

  it("stays while held, and waits afresh once released", () => {
    const { t, heard } = timer();
    t.poke();
    t.hold(true);
    vi.advanceTimersByTime(IDLE_MS * 10);
    expect(heard).toStrictEqual([false]);
    t.hold(false);
    vi.advanceTimersByTime(IDLE_MS - 1);
    expect(heard).toStrictEqual([false]);
    vi.advanceTimersByTime(1);
    expect(heard).toStrictEqual([false, true]);
  });

  it("shows when held from idle, as focus reaching the controls does", () => {
    const { t, heard } = timer();
    t.hold(true);
    expect(heard).toStrictEqual([false]);
  });

  it("can start shown, as the cursor does, and stops for good", () => {
    const { t, heard } = timer(false);
    t.poke();
    expect(heard).toStrictEqual([]);
    t.stop();
    vi.advanceTimersByTime(IDLE_MS * 2);
    expect(heard).toStrictEqual([]);
  });
});

describe("a pointer's movement", () => {
  it("counts only a change of place", () => {
    expect(moved({ x: 10, y: 10 }, { x: 11, y: 10 })).toBe(true);
    expect(moved({ x: 10, y: 10 }, { x: 10, y: 9 })).toBe(true);
    expect(moved({ x: 10, y: 10 }, { x: 10, y: 10 })).toBe(false);
  });
  it("counts the first event as a move: a keyboard-only start still shows the cursor", () => {
    expect(moved(undefined, { x: 10, y: 10 })).toBe(true);
  });
});

describe("the burn-in nudge", () => {
  it("starts in place and comes back to it", () => {
    expect(nudge(0)).toStrictEqual([0, 0]);
    expect(nudge(NUDGES.length)).toStrictEqual([0, 0]);
    expect(nudge(-1)).toStrictEqual(NUDGES.at(-1));
  });
  it("stays within 2 px and moves at most 1 px along each axis a block", () => {
    const all = [...NUDGES, NUDGES[0]];
    for (let i = 1; i < all.length; i++) {
      const [x0, y0] = all[i - 1] ?? [0, 0];
      const [x1, y1] = all[i] ?? [0, 0];
      expect(Math.abs(x1)).toBeLessThanOrEqual(2);
      expect(Math.abs(y1)).toBeLessThanOrEqual(2);
      expect(Math.abs(x1 - x0)).toBeLessThanOrEqual(1);
      expect(Math.abs(y1 - y0)).toBeLessThanOrEqual(1);
      expect(x1 !== x0 || y1 !== y0).toBe(true);
    }
  });
  it("visits each offset once a round", () => {
    expect(new Set(NUDGES.map(([x, y]) => `${x},${y}`)).size).toBe(NUDGES.length);
  });
});

describe("the palette's hold on Escape", () => {
  it("holds while it is open, closing, or downloading to open", () => {
    expect(paletteBusy({ kind: "idle" })).toBe(false);
    expect(paletteBusy({ kind: "loading", want: false })).toBe(false);
    expect(paletteBusy({ kind: "loading", want: true })).toBe(true);
    expect(paletteBusy({ kind: "open" })).toBe(true);
    expect(paletteBusy({ kind: "closing", reopen: false })).toBe(true);
  });
});

describe("the release check", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);

  it("reads /healthz and nothing else", () => {
    expect(readRelease({ status: "ok", version: "0.6.0", revision: A })).toStrictEqual({
      revision: A,
      version: "0.6.0",
    });
    expect(readRelease({ version: 6, revision: null })).toBeUndefined();
    expect(readRelease("ok")).toBeUndefined();
    expect(readRelease(null)).toBeUndefined();
  });

  it("compares commits where both sides name one", () => {
    expect(changed({ revision: A, version: "0.6.0" }, { revision: B, version: "0.6.0" })).toBe(
      true,
    );
    expect(changed({ revision: A, version: "0.6.0" }, { revision: A, version: "0.7.0" })).toBe(
      false,
    );
  });

  it("falls back on the version without a commit, and says no when it cannot tell", () => {
    const unknown = (version: string) => ({ revision: "unknown", version });
    expect(changed(unknown("0.6.0"), unknown("0.7.0"))).toBe(true);
    expect(changed(unknown("0.6.0"), { revision: B, version: "0.6.0" })).toBe(false);
    expect(changed({ revision: "", version: "" }, unknown("0.7.0"))).toBe(false);
    expect(changed(unknown("0.6.0"), { revision: "", version: "" })).toBe(false);
  });

  it("reloads for a new release it has not tried, and asks again soon only when it would", () => {
    const page = { revision: A, version: "0.6.0" };
    const b = { revision: B, version: "0.6.0" };
    expect(releaseKey(b)).toBe(B);
    expect(releaseKey({ revision: "unknown", version: "0.7.0" })).toBe("0.7.0");
    expect(nextStep(page, b, [], false)).toBe("reload");
    expect(nextStep(page, b, [], true)).toBe("busy");
    expect(nextStep(page, page, [], false)).toBe("wait");
    // Tried already, so no reload, and no quicker asking while busy either.
    expect(nextStep(page, b, [B], true)).toBe("wait");
    // No session storage: a loop could not be told, so never.
    expect(nextStep(page, b, undefined, false)).toBe("wait");
  });

  it("forgets what it tried once the page runs one of those releases", () => {
    expect(settle([A, B], { revision: B, version: "" })).toStrictEqual([]);
    const tried = [B];
    expect(settle(tried, { revision: A, version: "" })).toBe(tried);
  });

  it("backs off from 15 s while the server does not answer, up to the usual wait", () => {
    expect([1, 2, 3, 4, 5, 6, 20].map((n) => retryDelay(n))).toStrictEqual([
      15_000,
      30_000,
      60_000,
      120_000,
      240_000,
      CHECK_MS,
      CHECK_MS,
    ]);
  });

  it("waits for a calm moment: no block, no input and nothing open", () => {
    const now = 1_000_000;
    const long = now - QUIET_MS;
    expect(calm(now, long, Number.NEGATIVE_INFINITY, false)).toBe(true);
    expect(calm(now, now - 2000, Number.NEGATIVE_INFINITY, false)).toBe(false);
    expect(calm(now, long, now - 1000, false)).toBe(false);
    expect(calm(now, long, long, true)).toBe(false);
  });
});
