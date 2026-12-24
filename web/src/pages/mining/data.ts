// Loading a mining route: retried while the server is not ready, checked, with its coverage.
import { type Accessor, createEffect, createSignal, onCleanup } from "solid-js";
import {
  ApiError,
  type Coverage,
  fetchAppStamped,
  fetchStamped,
  type Stamped,
} from "../../lib/api";
import type { Network } from "../../lib/network";

/** The server keeps no block table, so it has no mining history at all (docs/API.md "Mining"). */
export class NoHistoryError extends Error {
  constructor() {
    super("This server keeps no mining history.");
    this.name = "NoHistoryError";
  }
}

/** The server's refusal when it runs without `DATA_DIR`: waiting will not change it. */
export const isNoTable = (e: unknown): boolean =>
  e instanceof ApiError && e.status === 503 && /block table/i.test(e.message);

export interface Answer<T> {
  value: T;
  coverage: Coverage | undefined;
  /** The route this answer came from, so what is said about it names its own period. */
  path: string;
}

export interface MiningData<T> {
  /** The last answer; kept while the next one loads, so a new period never empties the page. */
  answer: Accessor<Answer<T> | undefined>;
  /** Why the route asked for now failed; never another route's failure. */
  error: Accessor<unknown>;
  loading: Accessor<boolean>;
  retry: () => void;
}

const unreadable = () => new ApiError(200, "The server sent a reply that could not be read.");
/** Busy refusals are retried inside; a server without a table is not, since it will not grow one. */
const failure = (e: unknown) => (isNoTable(e) ? new NoHistoryError() : e);

/**
 * Runs `load` with what `input` reads once for each new key (network and route) it names: a key
 * asked for again unchanged (a tab switched back to) asks nothing new; `retry` does.
 */
function onKey<K>(input: () => K, key: (k: K) => string, load: (k: K) => void) {
  let asked: string | undefined;
  createEffect(input, (k) => {
    if (key(k) === asked) return;
    asked = key(k);
    load(k);
  });
}

/**
 * One mining route on the page's network, fetched again whenever `path` changes. Return
 * undefined from `path` to wait. A 503 before the server's first answer is retried as it says
 * (`lib/api.ts`). `app`: a route of our own under `/app`, not `/api`.
 */
export function createMiningData<T>(
  network: Accessor<Network>,
  path: () => string | undefined,
  check: (v: unknown) => v is T,
  app = false,
): MiningData<T> {
  const [answer, setAnswer] = createSignal<Answer<T>>();
  const [failed, setFailed] = createSignal<{ path: string; error: unknown }>();
  const [loading, setLoading] = createSignal(false);
  let controller: AbortController | undefined;

  const input = () => ({ n: network(), p: path() });
  const load = ({ n, p }: { n: Network; p: string | undefined }) => {
    controller?.abort();
    if (p === undefined) return;
    const c = new AbortController();
    controller = c;
    setLoading(true);
    (app ? fetchAppStamped<unknown> : fetchStamped<unknown>)(n, p, {
      signal: c.signal,
      cached: true,
    }).then(
      (r) => {
        if (c.signal.aborted) return;
        setLoading(false);
        if (check(r.value)) {
          setAnswer({ value: r.value, coverage: r.coverage, path: p });
          setFailed(undefined);
        } else setFailed({ path: p, error: unreadable() });
      },
      (e: unknown) => {
        if (c.signal.aborted) return;
        setLoading(false);
        setFailed({ path: p, error: failure(e) });
      },
    );
  };

  onKey(input, ({ n, p }) => `${n} ${p ?? ""}`, load);
  onCleanup(() => controller?.abort());
  // A failure belongs to the route it came from: once another is asked for, it is not this one's.
  const error = () => {
    const f = failed();
    return f !== undefined && f.path === path() ? f.error : undefined;
  };
  return { answer, error, loading, retry: () => load(input()) };
}

/** One side of a pair: its answer, or why it failed. */
export type Outcome<T> = { ok: true; answer: Answer<T> } | { ok: false; error: unknown };

/** Two routes asked for together, settled together under one key. */
export interface Pair<A, B> {
  key: string;
  a: Outcome<A>;
  b: Outcome<B>;
}

export interface MiningPair<A, B> {
  /** The last pair settled, whatever its key; compare it with the key asked for now. */
  pair: Accessor<Pair<A, B> | undefined>;
  loading: Accessor<boolean>;
  retry: () => void;
}

/** Tries at one pair whose two replies are of different chain tips, before giving up on `b`. */
export const PAIR_TRIES = 3;

/** `b` came from another chain tip or computation than `a` on every try: no join. */
export const OTHER_TIP = "The two answers were of different blocks.";

/**
 * Two mining routes that are only read together (a block series and the rates that colour it),
 * fetched together whenever `routes` changes and settled once, both outcomes under one key, so a
 * reader never joins one period's or one tip's answer with another's. Replies stamped with
 * different chain tips (a block arrived between them) or snapshots (`X-Data-Snapshot`: another
 * computation, as after a refresh at the same tip) are asked for again, both, past the browser's
 * cache; after {@link PAIR_TRIES}, `b` fails with {@link OTHER_TIP}.
 */
export function createMiningPair<A, B>(
  network: Accessor<Network>,
  routes: () => { key: string; a: string; b: string } | undefined,
  checkA: (v: unknown) => v is A,
  checkB: (v: unknown) => v is B,
): MiningPair<A, B> {
  const [pair, setPair] = createSignal<Pair<A, B>>();
  const [loading, setLoading] = createSignal(false);
  let controller: AbortController | undefined;

  const settle = <T>(
    r: PromiseSettledResult<Stamped<unknown>>,
    path: string,
    check: (v: unknown) => v is T,
  ): Outcome<T> => {
    if (r.status === "rejected") return { ok: false, error: failure(r.reason) };
    if (!check(r.value.value)) return { ok: false, error: unreadable() };
    return { ok: true, answer: { value: r.value.value, coverage: r.value.coverage, path } };
  };

  const input = () => ({ n: network(), r: routes() });
  const load = ({ n, r }: { n: Network; r: { key: string; a: string; b: string } | undefined }) => {
    controller?.abort();
    if (r === undefined) return;
    const c = new AbortController();
    controller = c;
    setLoading(true);
    const run = async (tries: number): Promise<void> => {
      const ask = { signal: c.signal, cached: tries === 1 };
      const [ra, rb] = await Promise.allSettled([
        fetchStamped<unknown>(n, r.a, ask),
        fetchStamped<unknown>(n, r.b, ask),
      ]);
      if (c.signal.aborted) return;
      const a = settle(ra, r.a, checkA);
      let b = settle(rb, r.b, checkB);
      // One chain tip is not enough: a refresh at the same tip moves a period's start with the
      // clock, so the same point can hold other blocks. The snapshot names the computation.
      const differ = (of: (s: Stamped<unknown>) => string | undefined) => {
        const x = ra.status === "fulfilled" ? of(ra.value) : undefined;
        const y = rb.status === "fulfilled" ? of(rb.value) : undefined;
        return x !== undefined && y !== undefined && x !== y;
      };
      if (a.ok && b.ok && (differ((s) => s.tip?.hash) || differ((s) => s.snapshot))) {
        if (tries < PAIR_TRIES) return run(tries + 1);
        b = { ok: false, error: new Error(OTHER_TIP) };
      }
      setPair({ key: r.key, a, b });
      setLoading(false);
    };
    void run(1);
  };

  onKey(input, ({ n, r }) => `${n} ${r?.key ?? ""}`, load);
  onCleanup(() => controller?.abort());
  return { pair, loading, retry: () => load(input()) };
}

/**
 * One side of a pair as a single route's data, for what reads only it: its last answer (kept
 * while the next loads, as any route's), and its failure only for the key asked for now.
 */
export function pairSide<A, B, S extends "a" | "b">(
  p: MiningPair<A, B>,
  key: () => string,
  side: S,
): MiningData<S extends "a" ? A : B> {
  type T = S extends "a" ? A : B;
  const [last, setLast] = createSignal<Answer<T>>();
  createEffect(
    () => p.pair(),
    (pr) => {
      const o = pr?.[side] as Outcome<T> | undefined;
      if (o?.ok === true) setLast(() => o.answer);
    },
  );
  return {
    answer: last,
    error: () => {
      const pr = p.pair();
      const o = pr?.[side];
      return pr !== undefined && pr.key === key() && o?.ok === false ? o.error : undefined;
    },
    loading: p.loading,
    retry: p.retry,
  };
}
