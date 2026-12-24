// The fees and rates pair and a route's failures, against a fetch that answers when told.
import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Stamped } from "../../lib/api";
import type { Network } from "../../lib/network";
import { createMiningData, createMiningPair, OTHER_TIP, PAIR_TRIES, pairSide } from "./data";

/** Each request asked for, with how to answer it. */
interface Asked {
  path: string;
  cached: boolean;
  reply: (value: unknown, tip?: string, snapshot?: string) => void;
  fail: (e: unknown) => void;
}
let asked: Asked[] = [];

vi.mock(import("../../lib/api"), async (original) => ({
  ...(await original()),
  fetchStamped: <T,>(
    _n: Network,
    path: string,
    ask?: { signal?: AbortSignal; cached?: boolean },
  ): Promise<Stamped<T>> =>
    new Promise<Stamped<T>>((resolve, reject) => {
      ask?.signal?.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError")),
      );
      asked.push({
        path,
        cached: ask?.cached === true,
        reply: (value, tip, snapshot) =>
          // The test's own replies, of whatever shape the route under test checks for.
          resolve({
            value: value as T,
            tip: tip === undefined ? undefined : { hash: tip, height: 1 },
            ...(snapshot === undefined ? {} : { snapshot }),
          }),
        fail: reject,
      });
    }),
}));

afterEach(() => {
  asked = [];
});

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    flush();
    await Promise.resolve();
  }
  flush();
};
const isList = (v: unknown): v is number[] => Array.isArray(v);
const TIP_A = "a".repeat(64);
const TIP_B = "b".repeat(64);
/** The latest request for `path`. */
const last = (path: string): Asked | undefined => {
  for (let i = asked.length - 1; i >= 0; i--) if (asked[i]?.path === path) return asked[i];
  return undefined;
};

function pairOf(start: string) {
  const [period, setPeriod] = createSignal(start);
  const key = () => `fees/${period()}`;
  const [p, dispose] = createRoot((d) => {
    const pair = createMiningPair(
      () => "mainnet",
      () => ({ key: key(), a: `/fees/${period()}`, b: `/rates/${period()}` }),
      isList,
      isList,
    );
    return [{ pair, fees: pairSide(pair, key, "a"), rates: pairSide(pair, key, "b") }, d] as const;
  });
  return { ...p, setPeriod, key, dispose };
}

describe("the fees and rates pair", () => {
  it("settles both together under the period's key, from one tip", async () => {
    const t = pairOf("1w");
    await settle();
    last("/fees/1w")?.reply([1], TIP_A);
    await settle();
    // The fees alone are not a pair: nothing settles until the rates are here too.
    expect(t.pair.pair()).toBeUndefined();
    last("/rates/1w")?.reply([2], TIP_A);
    await settle();
    const p = t.pair.pair();
    expect(p?.key).toBe("fees/1w");
    expect(p?.a.ok && p.b.ok).toBe(true);
    expect(asked.map((a) => [a.path, a.cached])).toStrictEqual([
      ["/fees/1w", true],
      ["/rates/1w", true],
    ]);
    t.dispose();
  });

  it("asks for both again, past the cache, when they come from two tips", async () => {
    const t = pairOf("1w");
    await settle();
    last("/fees/1w")?.reply([1], TIP_A);
    last("/rates/1w")?.reply([2], TIP_B);
    await settle();
    expect(t.pair.pair()).toBeUndefined();
    expect(asked.slice(2).map((a) => [a.path, a.cached])).toStrictEqual([
      ["/fees/1w", false],
      ["/rates/1w", false],
    ]);
    last("/fees/1w")?.reply([1], TIP_B);
    last("/rates/1w")?.reply([2], TIP_B);
    await settle();
    expect(t.pair.pair()?.b.ok).toBe(true);
    t.dispose();
  });

  it(`gives up on the rates after ${PAIR_TRIES} tries of two tips`, async () => {
    const t = pairOf("1w");
    await settle();
    for (let i = 0; i < PAIR_TRIES; i++) {
      last("/fees/1w")?.reply([1], TIP_A);
      last("/rates/1w")?.reply([2], i % 2 === 0 ? TIP_B : TIP_A.replace("a", "c"));
      await settle();
    }
    const p = t.pair.pair();
    expect(p?.a.ok).toBe(true);
    expect(p?.b.ok === false && p.b.error instanceof Error && p.b.error.message).toBe(OTHER_TIP);
    expect(asked).toHaveLength(2 * PAIR_TRIES);
    t.dispose();
  });

  it("never joins two computations at one tip: asks again, then gives up on the rates", async () => {
    // A refresh at the same tip moved the month's first point: same tip, other blocks.
    const t = pairOf("1m");
    await settle();
    last("/fees/1m")?.reply([1], TIP_A, "100");
    last("/rates/1m")?.reply([2], TIP_A, "200");
    await settle();
    expect(t.pair.pair()).toBeUndefined();
    expect(asked.slice(2).map((a) => [a.path, a.cached])).toStrictEqual([
      ["/fees/1m", false],
      ["/rates/1m", false],
    ]);
    for (let i = 1; i < PAIR_TRIES; i++) {
      last("/fees/1m")?.reply([1], TIP_A, "300");
      last("/rates/1m")?.reply([2], TIP_A, String(400 + i));
      await settle();
    }
    const p = t.pair.pair();
    expect(p?.a.ok).toBe(true);
    expect(p?.b.ok === false && p.b.error instanceof Error && p.b.error.message).toBe(OTHER_TIP);
    // One snapshot is a pair.
    const u = pairOf("3m");
    await settle();
    last("/fees/3m")?.reply([1], TIP_A, "500");
    last("/rates/3m")?.reply([2], TIP_A, "500");
    await settle();
    expect(u.pair.pair()?.b.ok).toBe(true);
    t.dispose();
    u.dispose();
  });

  it("keeps a failure to the period it came from, and an old period's late reply out", async () => {
    const t = pairOf("1w");
    await settle();
    last("/fees/1w")?.reply([1]);
    last("/rates/1w")?.fail(new ApiError(500, "boom"));
    await settle();
    expect(t.rates.error()).toBeInstanceOf(ApiError);
    // A new period, its rates held back: the last period's failure is not this one's.
    t.setPeriod("24h");
    await settle();
    expect(t.rates.error()).toBeUndefined();
    expect(t.pair.pair()?.key).toBe("fees/1w");
    last("/fees/24h")?.reply([3]);
    await settle();
    expect(t.pair.pair()?.key).toBe("fees/1w");
    last("/rates/24h")?.reply([4]);
    await settle();
    expect(t.pair.pair()?.key).toBe("fees/24h");
    expect(t.rates.answer()?.path).toBe("/rates/24h");
    t.dispose();
  });

  it("asks nothing new when the same period is asked for again", async () => {
    const t = pairOf("1w");
    await settle();
    t.setPeriod("1w");
    await settle();
    expect(asked).toHaveLength(2);
    t.dispose();
  });
});

describe("a route's failure", () => {
  it("belongs to the route it came from", async () => {
    const [path, setPath] = createSignal("/a");
    const [data, dispose] = createRoot((d) => [createMiningData(() => "mainnet", path, isList), d]);
    await settle();
    last("/a")?.fail(new ApiError(500, "boom"));
    await settle();
    expect(data.error()).toBeInstanceOf(ApiError);
    setPath("/b");
    await settle();
    expect(data.error()).toBeUndefined();
    dispose();
  });
});
