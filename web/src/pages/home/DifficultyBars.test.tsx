// The bars' state machine (docs/DESIGN.md "Home"): what is drawn beside which answer, and which
// request or timer runs, for each event.
import { createSignal } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "../../components/test-utils";
import { clearApiCache } from "../../lib/api";
import { DifficultyBars } from "./DifficultyBars";

const A = "aa".repeat(32);
const B = "bb".repeat(32);
/** 1 796 blocks into the period at 11 minutes: 150 bars drawn of 168. */
const BLOCKS = { start: 973_728, intervals: Array.from({ length: 1796 }, () => 660) };

/** What the server stamps its next answers with, and every ask it was sent. */
let served: string;
let asks: number;
let hidden: boolean;
let dispose: (() => void) | undefined;

function serve() {
  vi.stubGlobal("fetch", async (url: string) => {
    expect(url).toBe("/signet/app/difficulty/blocks");
    asks++;
    return Response.json(BLOCKS, {
      headers: { "x-bitcoin-chain-tip": served, "x-bitcoin-chain-tip-height": "975523" },
    });
  });
}

function mountBars(tip: string | undefined) {
  const [shown, setShown] = createSignal(tip);
  const el = document.createElement("div");
  document.body.append(el);
  dispose = render(() => <DifficultyBars network="signet" tip={shown} />, el);
  const bars = () => el.querySelectorAll(".home-diffbars__bar").length;
  return { setShown, bars };
}

/** Lets timers and the replies they cause run. */
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  clearApiCache();
  served = A;
  asks = 0;
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  serve();
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("the difficulty bars", () => {
  it("draw times only beside the answer of the same hash, through a same-height reorg", async () => {
    const { setShown, bars } = mountBars(A);
    await waitFor(() => expect(bars()).toBe(150));
    // The answer moves to B at the same height; the server's times are still A's.
    setShown(B);
    await pass(0);
    expect(bars()).toBe(0);
    await waitFor(() => expect(asks).toBe(2));
    expect(bars()).toBe(0);
    // The server catches up: the next ask draws them.
    served = B;
    await pass(1_600);
    await waitFor(() => expect(bars()).toBe(150));
    expect(asks).toBe(3);
    // Back to A (the reorg undone): only the last times accepted are kept, so A's are asked again.
    setShown(A);
    await pass(0);
    expect(bars()).toBe(0);
    await waitFor(() => expect(asks).toBe(4));
  });

  it("draw nothing and ask nothing beside an answer of unknown tip", async () => {
    const { bars } = mountBars(undefined);
    await pass(120_000);
    expect(asks).toBe(0);
    expect(bars()).toBe(0);
  });

  it("ask the same hash once however often it is answered again", async () => {
    const { setShown, bars } = mountBars(A);
    await waitFor(() => expect(bars()).toBe(150));
    setShown(A);
    setShown(A);
    await pass(60_000);
    expect(asks).toBe(1);
  });

  it("keep asking slowly after the quick burst, and draw once the times match", async () => {
    served = B;
    const { bars } = mountBars(A);
    // One ask, then four 1.5 s apart.
    await pass(7_000);
    expect(asks).toBe(5);
    expect(bars()).toBe(0);
    // Then 30 s on: the server has caught up.
    served = A;
    await pass(29_000);
    expect(asks).toBe(6);
    await waitFor(() => expect(bars()).toBe(150));
    // Matched: no more asking.
    await pass(15 * 60_000);
    expect(asks).toBe(6);
  });

  it("give up about ten minutes in, until the hash changes", async () => {
    served = B;
    const { setShown } = mountBars(A);
    await pass(20 * 60_000);
    // 1 + 4 quick + 10 slow (30 s, then 60 s nine times).
    expect(asks).toBe(15);
    await pass(20 * 60_000);
    expect(asks).toBe(15);
    setShown(B);
    await waitFor(() => expect(asks).toBe(16));
  });

  it("stop asking when the hash changes or the panel leaves", async () => {
    served = "cc".repeat(32);
    const { setShown } = mountBars(A);
    await pass(7_000);
    expect(asks).toBe(5);
    // A new hash cancels A's slow timer and starts B's schedule.
    setShown(B);
    await pass(0);
    expect(asks).toBe(6);
    await pass(7_000);
    expect(asks).toBe(10);
    // The panel leaves during the slow phase: nothing more.
    dispose?.();
    dispose = undefined;
    await pass(30 * 60_000);
    expect(asks).toBe(10);
  });

  it("wait while the page is hidden, and ask once it is shown", async () => {
    served = B;
    mountBars(A);
    await pass(100);
    expect(asks).toBe(1);
    hidden = true;
    await pass(10 * 60_000);
    // The timer due 1.5 s in found the page hidden, and waits.
    expect(asks).toBe(1);
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(0);
    expect(asks).toBe(2);
  });

  it("make one request an ask against a lasting 503, and none while hidden", async () => {
    let requests = 0;
    let whileHidden = 0;
    vi.stubGlobal("fetch", async () => {
      requests++;
      if (hidden) whileHidden++;
      return Response.json({ error: "not ready yet; retry" }, { status: 503 });
    });
    mountBars(A);
    await pass(7_000);
    // The schedule's first five asks, one request each: no retries inside them.
    expect(requests).toBe(5);
    hidden = true;
    await pass(5 * 60_000);
    expect(requests).toBe(5);
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(30 * 60_000);
    // The rest of the schedule, then nothing: 15 in all.
    expect(requests).toBe(15);
    expect(whileHidden).toBe(0);
  });

  it("wait at least as long as a refusal's Retry-After before asking again", async () => {
    let requests = 0;
    vi.stubGlobal("fetch", async () => {
      requests++;
      return requests === 1
        ? Response.json({ error: "busy" }, { status: 429, headers: { "retry-after": "20" } })
        : Response.json(BLOCKS, {
            headers: { "x-bitcoin-chain-tip": A, "x-bitcoin-chain-tip-height": "975523" },
          });
    });
    const { bars } = mountBars(A);
    await pass(100);
    expect(requests).toBe(1);
    // Not at the schedule's 1.5 s: the server asked for 20.
    await pass(19_000);
    expect(requests).toBe(1);
    await pass(1_500);
    expect(requests).toBe(2);
    await waitFor(() => expect(bars()).toBe(150));
  });

  it("never ask while hidden, even when a Retry-After wait ends hidden", async () => {
    let requests = 0;
    let whileHidden = 0;
    vi.stubGlobal("fetch", async () => {
      requests++;
      if (hidden) whileHidden++;
      return requests === 1
        ? Response.json({ error: "busy" }, { status: 503, headers: { "retry-after": "20" } })
        : Response.json(BLOCKS, {
            headers: { "x-bitcoin-chain-tip": B, "x-bitcoin-chain-tip-height": "975523" },
          });
    });
    const { setShown, bars } = mountBars(A);
    await pass(100);
    expect(requests).toBe(1);
    // A new tip while shown: its ask starts at once and waits out the server's 20 s.
    await pass(4_900);
    setShown(B);
    await pass(5_000);
    // Hidden before the wait ends: nothing is sent when it does.
    hidden = true;
    await pass(5 * 60_000);
    expect(requests).toBe(1);
    // Shown again: exactly one request, and the bars.
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(0);
    await waitFor(() => expect(bars()).toBe(150));
    await pass(60_000);
    expect(requests).toBe(2);
    expect(whileHidden).toBe(0);
  });

  it("cut a group past the scale short, mark it, and say its average in words", async () => {
    // The first twelve blocks an hour apart: a group averaging 60 minutes, three times the top.
    const blocks = {
      start: BLOCKS.start,
      intervals: BLOCKS.intervals.map((s, i) => (i < 12 ? 3_600 : s)),
    };
    vi.stubGlobal("fetch", async () =>
      Response.json(blocks, {
        headers: { "x-bitcoin-chain-tip": A, "x-bitcoin-chain-tip-height": "975523" },
      }),
    );
    const { bars } = mountBars(A);
    await waitFor(() => expect(bars()).toBe(150));
    const plot = document.querySelector(".home-diffbars__plot");
    const caps = plot?.querySelectorAll(".home-diffbars__cap") ?? [];
    expect(caps).toHaveLength(1);
    // The cap sits at the top over the first slot; its bar stops below it, leaving a gap.
    expect([caps[0]?.getAttribute("x"), caps[0]?.getAttribute("y")]).toStrictEqual(["0", "0"]);
    const first = plot?.querySelector(".home-diffbars__bar");
    expect(Number(first?.getAttribute("y"))).toBeGreaterThan(
      Number(caps[0]?.getAttribute("height")),
    );
    // An ordinary bar has no cap.
    expect(plot?.querySelectorAll(".home-diffbars__bar--slow")).toHaveLength(150);
    const words = "One group averaged 60 min, off the scale.";
    expect(document.querySelector(".home-diffbars__off")?.textContent).toBe(words);
    expect(plot?.getAttribute("aria-label")).toContain(words);
  });

  it("regroup on a breakpoint change without asking again", async () => {
    const listeners: ((e: { matches: boolean }) => void)[] = [];
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: (_: string, f: (e: { matches: boolean }) => void) => listeners.push(f),
      removeEventListener: () => undefined,
    }));
    const { bars } = mountBars(A);
    await waitFor(() => expect(bars()).toBe(150));
    for (const f of listeners) f({ matches: true });
    await waitFor(() => expect(bars()).toBe(75));
    expect(asks).toBe(1);
  });
});
