// The difficulty panel's bars: the period's block intervals (docs/API.md "Difficulty adjustment"),
// grouped so each bar is the average time between the blocks of a few in a row.
/** `/app/difficulty/blocks`: `intervals[i]` is the seconds block `start + i` took, or null. */
export interface DifficultyBlocks {
  start: number;
  intervals: (number | null)[];
}

/** `period`: the blocks in the network's difficulty period, the most a reply can hold. */
export function isDifficultyBlocks(v: unknown, period: number): v is DifficultyBlocks {
  if (typeof v !== "object" || v === null) return false;
  const d = v as Record<string, unknown>;
  return (
    typeof d["start"] === "number" &&
    Array.isArray(d["intervals"]) &&
    d["intervals"].length <= period &&
    d["intervals"].every((s) => s === null || (typeof s === "number" && Number.isFinite(s)))
  );
}

/** One bar: a group of the period's blocks. */
export interface Bar {
  /** Average seconds between its blocks mined so far, or undefined while none has an interval. */
  average: number | undefined;
  /** How many of its blocks are mined. */
  mined: number;
}

/**
 * The period's `period / perBar` bars, oldest first: a group of blocks still to come has none
 * mined. Timestamps need not rise, so an average can be under zero; the drawing floors it.
 */
export function groupBars(
  intervals: readonly (number | null)[],
  perBar: number,
  period: number,
): Bar[] {
  return Array.from({ length: Math.ceil(period / perBar) }, (_, i) => {
    const group = intervals.slice(i * perBar, (i + 1) * perBar);
    const known = group.filter((s): s is number => s !== null);
    return {
      average: known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : undefined,
      mined: group.length,
    };
  });
}

/**
 * The top of the bars' scale, seconds: twice `spacing`, the network's target time between blocks,
 * so the target is half way up.
 */
export const top = (spacing: number): number => 2 * spacing;

/** Whether a bar's average reaches past the scale, so it is drawn cut, with a mark. */
export const offScale = (b: Bar, spacing: number): boolean => (b.average ?? 0) > top(spacing);

/**
 * The bars past the scale in words, so they are never told by shape alone: `One group averaged
 * 60 min, off the scale.`; undefined when none is.
 */
export function offScaleText(bars: readonly Bar[], spacing: number): string | undefined {
  const over = bars.filter((b) => offScale(b, spacing));
  if (over.length === 0) return undefined;
  let most = 0;
  for (const b of over) most = Math.max(most, b.average ?? 0);
  // Rounded to the minute it could read as the scale's own top: say it is past it.
  const minutes = Math.round(most / 60);
  const longest =
    minutes * 60 <= top(spacing) ? `just over ${top(spacing) / 60} min` : `${minutes} min`;
  return over.length === 1
    ? `One group averaged ${longest}, off the scale.`
    : `${over.length} groups off the scale, the longest averaging ${longest}.`;
}

/** The bars in words, for a screen reader: `52 bars so far, 30 faster than 10 minutes`. */
export function barsSummary(bars: readonly Bar[], perBar: number, spacing: number): string {
  const drawn = bars.filter((b) => b.average !== undefined);
  const faster = drawn.filter((b) => (b.average ?? 0) < spacing).length;
  const off = offScaleText(bars, spacing);
  return `Average time between blocks this period, ${perBar} blocks to a bar: ${drawn.length} ${
    drawn.length === 1 ? "bar" : "bars"
  } so far, ${faster} faster than ${spacing / 60} minutes.${off ? ` ${off}` : ""}`;
}

/** Block times as accepted: the tip hash they were stamped with. */
export interface Accepted {
  hash: string;
  blocks: DifficultyBlocks;
}

/**
 * The times to draw beside an answer as of `shown`: only those accepted for that very block, by
 * hash. Times from a branch that left the chain, from before a rollback, or beside an answer whose
 * tip is unknown are never drawn as current; the bars show their empty slots instead.
 */
export function drawable(
  accepted: Accepted | undefined,
  shown: string | undefined,
): DifficultyBlocks | undefined {
  return shown !== undefined && accepted?.hash === shown ? accepted.blocks : undefined;
}

/** A quick burst while the server finishes reading, then a slow ask until about a block passes. */
const QUICK_MS = 1_500;
const QUICK_TRIES = 4;
const SLOW_MS = [30_000, ...Array.from({ length: 9 }, () => 60_000)];

/**
 * How long to wait before ask number `asked + 1` for times of one tip, after `asked` answers that
 * were not of it (another tip, or a failure); undefined once the schedule is spent, about ten
 * minutes in, when the next block normally brings a new tip to ask for.
 */
export function retryDelay(asked: number): number | undefined {
  if (asked <= QUICK_TRIES) return QUICK_MS;
  return SLOW_MS[asked - QUICK_TRIES - 1];
}
