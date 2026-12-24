// The difficulty adjustment (docs/API.md "Difficulty adjustment"): its reply, how it reads, and
// how a page keeps it current with the tip.
import { type Accessor, createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { fetchStamped, withRetry } from "./api";
import { formatUtc, groupDigits } from "./format";
import { blockMinutes, blockSeconds, type Network } from "./network";

/** `/api/v1/difficulty-adjustment`, the fields this page reads. */
export interface DifficultyAdjustment {
  progressPercent: number;
  difficultyChange: number;
  /** Unix milliseconds. */
  estimatedRetargetDate: number;
  remainingBlocks: number;
  previousRetarget: number;
  nextRetargetHeight: number;
  expectedBlocks: number;
}

/** The target time a difficulty period takes, in seconds: two weeks on every network. */
const PERIOD_SECONDS = 14 * 24 * 60 * 60;

/** Blocks in a difficulty period: two weeks of them at the network's pace, so 8 064 on Shrincsnet. */
export const periodBlocks = (network: Network): number => PERIOD_SECONDS / blockSeconds(network);

const KEYS = [
  "progressPercent",
  "difficultyChange",
  "estimatedRetargetDate",
  "remainingBlocks",
  "previousRetarget",
  "nextRetargetHeight",
  "expectedBlocks",
] as const;

export function isDifficultyAdjustment(v: unknown): v is DifficultyAdjustment {
  if (typeof v !== "object" || v === null) return false;
  const d = v as Record<string, unknown>;
  return KEYS.every((k) => typeof d[k] === "number" && Number.isFinite(d[k]));
}

/** Whether the network retargets at all. Regtest never does; its answer is always a change of 0. */
export const retargets = (network: Network): boolean => network !== "regtest";

export interface Change {
  direction: "up" | "down" | "none";
  /** Arrow and words, for the figure: `Up 2.31%`, `Down 7.05%`, `No change`. */
  text: string;
  arrow: string;
}

/** A change in difficulty, in percent, as words. Under 0.005% prints as no change. */
export function change(percent: number): Change {
  const size = Math.abs(percent);
  if (!Number.isFinite(percent) || size < 0.005) {
    return { direction: "none", text: "No change", arrow: "→" };
  }
  const amount = `${size.toFixed(2)}%`;
  return percent > 0
    ? { direction: "up", text: `Up ${amount}`, arrow: "↑" }
    : { direction: "down", text: `Down ${amount}`, arrow: "↓" };
}

/** Time until a moment, in unix ms from now (also ms): `in 12 min`, `in 5 h 20 min`, `in 3 days`. */
export function until(at: number, now: number): string {
  if (!Number.isFinite(at) || !Number.isFinite(now)) return "–";
  const m = Math.max(0, Math.floor((at - now) / 60_000));
  if (m < 1) return "any moment";
  if (m < 60) return `in ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 === 0 ? `in ${h} h` : `in ${h} h ${m % 60} min`;
  return `in ${Math.floor(h / 24)} days`;
}

/** The estimated moment in UTC, to the minute: `13 Nov 2026, 14:14 UTC`. */
export const retargetUtc = (ms: number): string => formatUtc(Math.floor(ms / 1000), false);

/** Blocks mined in this period, from the reply: `1 795 of 2 016 blocks`. */
export function periodText(d: DifficultyAdjustment, network: Network): string {
  const all = periodBlocks(network);
  const mined = Math.min(all, Math.max(0, all - d.remainingBlocks));
  return `${groupDigits(mined)} of ${groupDigits(all)} blocks`;
}

/** Where the period would be at the network's target pace, compared with where it is. */
export function paceText(d: DifficultyAdjustment, network: Network): string {
  const mined = periodBlocks(network) - d.remainingBlocks;
  const ahead = Math.round(mined - d.expectedBlocks);
  const pace = `one every ${blockMinutes(network)} minutes`;
  if (ahead === 0) return `Blocks are arriving at the target pace of ${pace}.`;
  const n = Math.abs(ahead);
  const blocks = `${groupDigits(n)} ${n === 1 ? "block" : "blocks"}`;
  return ahead > 0
    ? `${blocks} ahead of ${pace}, so blocks are coming faster than the target.`
    : `${blocks} behind ${pace}, so blocks are coming slower than the target.`;
}

/** The answer can trail a new tip by a moment; ask again this often, this many times. */
const BEHIND_RETRY_MS = 1_500;
const BEHIND_TRIES = 4;

/** The adjustment's answer, kept current with the tip: fetched once, then again on each new tip. */
export interface AdjustmentFeed {
  data: Accessor<DifficultyAdjustment | undefined>;
  error: Accessor<unknown>;
  /** The tip the answer shown is as of, by hash. */
  answerTip: Accessor<string | undefined>;
  load: () => void;
}

/**
 * Asks for the adjustment, and again whenever `tip` moves, until the answer is as of that tip (the
 * server recomputes it a moment after a block). `needsTip`: the caller draws by the answer's tip,
 * so an answer from the page's cache, which names none, is asked for again at once.
 */
export function createAdjustment(
  network: Network,
  tip: Accessor<string | undefined>,
  needsTip = false,
): AdjustmentFeed {
  const [data, setData] = createSignal<DifficultyAdjustment>();
  const [error, setError] = createSignal<unknown>();
  let controller: AbortController | undefined;
  let behind: ReturnType<typeof setTimeout> | undefined;
  let behindTries = 0;
  /** The tip the shown answer is as of. */
  let answeredAt: string | undefined;
  const [answerTip, setAnswerTip] = createSignal<string>();

  /** Asked once already: later asks follow a new tip, which a cached answer would predate. */
  let asked = false;
  const load = () => {
    const fresh = asked;
    asked = true;
    controller?.abort();
    clearTimeout(behind);
    const c = new AbortController();
    controller = c;
    // A 503 before the server's first answer is retried as it says, without showing an error.
    withRetry(
      () =>
        fetchStamped<unknown>(network, "/v1/difficulty-adjustment", {
          signal: c.signal,
          cached: !fresh,
        }),
      c.signal,
    ).then(
      ({ value, tip: at }) => {
        if (c.signal.aborted) return;
        // The figures and the tip they are as of move together, and only for a reply that reads:
        // one that does not leaves both as they were.
        if (isDifficultyAdjustment(value)) {
          setData(value);
          setError(undefined);
          answeredAt = at?.hash;
          setAnswerTip(at?.hash);
          // From the page's cache, with no tip: a picture drawn by the tip's hash needs one now.
          if (!at && !fresh && needsTip) {
            load();
            return;
          }
        } else setError(new Error("The server sent a reply that could not be read."));
        // The answer is as of an older tip than the strip shows: the server is still recomputing.
        const want = untrack(tip);
        if (want && at && at.hash !== want && behindTries < BEHIND_TRIES) {
          behindTries++;
          behind = setTimeout(load, BEHIND_RETRY_MS);
        } else behindTries = 0;
      },
      (e: unknown) => {
        if (!c.signal.aborted) setError(e);
      },
    );
  };
  untrack(load);
  // A new tip changes the answer. The first tip only arrives with the strip, after `load` above.
  let changes = 0;
  createEffect(
    tip,
    (now) => {
      // The strip's first tip: ask again only if the answer already shown is as of another one.
      if (changes++ === 0 && (answeredAt === undefined || answeredAt === now)) return;
      behindTries = 0;
      load();
    },
    { defer: true },
  );
  onCleanup(() => {
    controller?.abort();
    clearTimeout(behind);
  });
  return { data, error, answerTip, load };
}
