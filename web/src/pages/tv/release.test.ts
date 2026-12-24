import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALM_RETRY_MS, CHECK_MS, type Release } from "./kiosk";
import { ASK_TIMEOUT_MS, type ReleaseWatch, watchRelease } from "./release";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const at = (revision: string): Release => ({ revision, version: "0.6.0" });

/**
 * A tab whose session storage outlives its reloads, as a browser tab's does. `serve` is what the
 * server says, ask by ask (undefined: the ask hangs until aborted); `page` the release each load
 * of the page runs.
 */
function tab(opts: {
  page: string;
  serve: () => string | undefined;
  busy?: () => boolean;
  tried?: readonly string[];
}) {
  let stored: readonly string[] = opts.tried ?? [];
  let stop: (() => void) | undefined;
  const reloads: string[] = [];
  const asks: AbortSignal[] = [];
  const load = () => {
    const w: ReleaseWatch = {
      page: () => at(opts.page),
      ask: (signal) => {
        asks.push(signal);
        const r = opts.serve();
        if (r !== undefined) return Promise.resolve(at(r));
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
      tried: () => stored,
      keep: (t) => {
        stored = t;
        return true;
      },
      busy: opts.busy ?? (() => false),
      reload: () => {
        reloads.push(stored.at(-1) ?? "");
        // The page is loaded again: its watcher starts afresh, the storage stays.
        stop?.();
        load();
      },
    };
    stop = watchRelease(w);
  };
  load();
  return { reloads, asks, stop: () => stop?.(), stored: () => stored };
}

describe("the reload after a deploy", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reloads once the server runs another release, and not before the first ask", async () => {
    const t = tab({ page: A, serve: () => B });
    await vi.advanceTimersByTimeAsync(CHECK_MS - 1);
    expect(t.asks).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.reloads).toStrictEqual([B]);
    t.stop();
  });

  it("holds however the releases alternate while something in between serves the old page", async () => {
    // A cache keeps serving release A's page, whatever the server runs: B, then C, then B again.
    const answers = [B, C, B, C, B];
    const t = tab({ page: A, serve: () => answers.shift() ?? B });
    await vi.advanceTimersByTimeAsync(CHECK_MS * 8);
    expect(t.reloads).toStrictEqual([B, C]);
    t.stop();
  });

  it("forgets what it tried once a reload arrives, so a return to an old release reloads", async () => {
    // It once tried A and it never came, then reloaded for B, which this page runs: B arrived, so
    // the server going back to A is a release to reload for.
    const t = tab({ page: B, serve: () => A, tried: [A, B] });
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(t.reloads).toStrictEqual([A]);
    t.stop();
  });

  it("gives an ask that never answers 10 s, then asks again sooner", async () => {
    const answers: (string | undefined)[] = [undefined, B];
    const t = tab({ page: A, serve: () => answers.shift() });
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(t.asks).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(ASK_TIMEOUT_MS);
    expect(t.asks[0]?.aborted).toBe(true);
    expect(t.reloads).toStrictEqual([]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(t.asks).toHaveLength(2);
    expect(t.reloads).toStrictEqual([B]);
    t.stop();
  });

  it("aborts the ask in flight when the page is left, and asks nothing more", async () => {
    const t = tab({ page: A, serve: () => undefined });
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    t.stop();
    expect(t.asks[0]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(CHECK_MS * 4);
    expect(t.asks).toHaveLength(1);
  });

  it("waits for a calm moment, asking again every 15 s", async () => {
    let busy = true;
    const t = tab({ page: A, serve: () => B, busy: () => busy });
    await vi.advanceTimersByTimeAsync(CHECK_MS + CALM_RETRY_MS * 2);
    expect(t.asks).toHaveLength(3);
    expect(t.reloads).toStrictEqual([]);
    busy = false;
    await vi.advanceTimersByTimeAsync(CALM_RETRY_MS);
    expect(t.reloads).toStrictEqual([B]);
    t.stop();
  });

  it("asks at the usual pace about a release it will not reload for, busy or not", async () => {
    const t = tab({ page: A, serve: () => B, busy: () => true, tried: [B] });
    await vi.advanceTimersByTimeAsync(CHECK_MS * 3);
    expect(t.asks).toHaveLength(3);
    expect(t.reloads).toStrictEqual([]);
    t.stop();
  });

  it("never reloads where the list cannot be kept", async () => {
    let asks = 0;
    const reloads: number[] = [];
    const stop = watchRelease({
      page: () => at(A),
      ask: () => {
        asks++;
        return Promise.resolve(at(B));
      },
      tried: () => undefined,
      keep: () => false,
      busy: () => false,
      reload: () => reloads.push(1),
    });
    await vi.advanceTimersByTimeAsync(CHECK_MS * 2);
    expect(asks).toBe(2);
    expect(reloads).toStrictEqual([]);
    stop();
  });

  it("does nothing more once stopped while an ask that ignores the abort is still out", async () => {
    // An ask that answers late whatever the signal says, as a body already arriving may.
    let kept = 0;
    let reloads = 0;
    let asks = 0;
    const stop = watchRelease({
      page: () => at(A),
      ask: () => {
        asks++;
        return new Promise((resolve) => {
          setTimeout(() => resolve(at(B)), 1000);
        });
      },
      tried: () => [],
      keep: () => {
        kept++;
        return true;
      },
      busy: () => false,
      reload: () => reloads++,
    });
    await vi.advanceTimersByTimeAsync(CHECK_MS + 500);
    stop();
    await vi.advanceTimersByTimeAsync(CHECK_MS * 3);
    expect({ asks, kept, reloads }).toStrictEqual({ asks: 1, kept: 0, reloads: 0 });
  });

  it("asks on time with the page's commit alone, the version not yet known", async () => {
    let asks = 0;
    const reloads: number[] = [];
    const stop = watchRelease({
      page: () => ({ revision: A, version: "" }),
      ask: () => {
        asks++;
        return Promise.resolve(at(B));
      },
      tried: () => [],
      keep: () => true,
      busy: () => false,
      reload: () => reloads.push(1),
    });
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(asks).toBe(1);
    expect(reloads).toStrictEqual([1]);
    stop();
  });

  it("forgets what it tried only once a page without a commit knows its version", async () => {
    // Reloaded for 0.6.0 and then 0.7.0; this page is 0.7.0, its config answering after a check.
    let version = "";
    let served = "0.7.0";
    let tried: readonly string[] = ["0.6.0", "0.7.0"];
    let reloads = 0;
    const stop = watchRelease({
      page: () => ({ revision: "unknown", version }),
      ask: () => Promise.resolve({ revision: "unknown", version: served }),
      tried: () => tried,
      keep: (next) => {
        tried = next;
        return true;
      },
      busy: () => false,
      reload: () => reloads++,
    });
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(tried).toStrictEqual(["0.6.0", "0.7.0"]);
    version = "0.7.0";
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(tried).toStrictEqual([]);
    // A rollback to a release it once reloaded for still reloads.
    served = "0.6.0";
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(reloads).toBe(1);
    expect(tried).toStrictEqual(["0.6.0"]);
    stop();
  });
});
