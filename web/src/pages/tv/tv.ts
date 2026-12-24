// The TV view's arithmetic (docs/DESIGN.md "TV view"): the mempool's last two hours drawn
// mirrored, so "now" stands on the page's "now" line and the past runs right as the mined tiles
// do; where the drawing starts; and the figures the rail ticks. Pure.
import { areaPath, extent, stackLayout } from "../../components/chart/geometry";
import { formatSi, linearAxis, type Scale, scale } from "../../components/chart/scale";
import {
  FEE_KEY_BOUNDS,
  formatInterval,
  formatRelative,
  formatSize,
  groupDigits,
} from "../../lib/format";
import {
  BRIDGE_STEPS,
  filterFrom,
  type History,
  layersFrom,
  recentMoment,
  type Series,
} from "../mempool/history";

/** A block's worth of virtual size. */
const BLOCK_VSIZE = 1_000_000;
/** The chart's drawing box: a viewBox the SVG stretches to its frame, so nothing is measured. */
export const VIEW = 1000;
/** Fewer points than this is no line to read: the chart says so instead. */
export const MIN_POINTS = 2;
/** The arrival rate is the mean over this many seconds: about a block's worth of minutes. */
export const ARRIVING_WINDOW = 600;
/** The time axis is marked every half hour back from now. */
const TICK_EVERY = 1800;
/**
 * A record whose newest minute is older than this is not current: the sampler stalled or the
 * last asks failed. A minute is stored a second after it ends and asked for 3 s later, so a
 * current record's newest minute is at most about two minutes old.
 */
export const STALE_AFTER = 180;

/** How long ago `at` was, in whole minutes, when that is past {@link STALE_AFTER}; else 0. */
export function ageOf(at: number, now: number): number {
  const age = now - at;
  return age > STALE_AFTER ? Math.floor(age / 60) * 60 : 0;
}

/** How old the record's newest minute is, in whole minutes, when it is not current; else 0. */
export function lateness(h: History, now: number): number {
  return ageOf(h.points.at(-1)?.time ?? h.to, now);
}

/** What the chart's head says of a record that is not current: `Last recorded 14 min ago.` */
export function lateNote(late: number): string | undefined {
  return late > 0 ? `Last recorded ${formatRelative(0, late)}, not current.` : undefined;
}

/**
 * Time on the mirrored axis: `to` (now) at `left`, `from` (the oldest moment) at `right`, so the
 * past runs to the right, as the mined tiles above it do.
 */
export function mirrored(from: number, to: number, left: number, right: number): Scale {
  return scale([to, from], [left, right]);
}

/** Where the chart's layers start, and what that leaves out at the newest point. */
export interface Floor {
  /** The fee key's index of the lowest band drawn: 0 draws every band. */
  band: number;
  /** Its lower bound in sat/vB; undefined when every band is drawn. */
  from: number | undefined;
  /** vB below it at the newest point, not drawn. */
  hidden: number;
}

/**
 * The band the drawing starts from: the one the mempool history page's "From X up" offers, worked
 * out from the newest point (the band above where nine tenths of it lie), so the block-by-block
 * clearing above a cheap slab shows. Every band when there is no such slab.
 */
export function chartFloor(s: Series): Floor {
  const band = filterFrom(s);
  const at = s.x.length - 1;
  if (band === 0 || at < 0) return { band: 0, from: undefined, hidden: 0 };
  const below =
    (s.unsplit?.[at] ?? 0) + s.bands.slice(0, band).reduce((sum, b) => sum + (b[at] ?? 0), 0);
  return { band, from: FEE_KEY_BOUNDS[band], hidden: below };
}

/** What the floor leaves out, in words: `26.40 MvB below 0.15 sat/vB not drawn`. */
export function floorNote(f: Floor): string | undefined {
  if (f.from === undefined) return undefined;
  return `${formatSize(f.hidden)} below ${String(f.from)} sat/vB not drawn`;
}

/** The chart's title: what it draws and how far back. */
export function chartTitle(f: Floor): string {
  return f.from === undefined
    ? "Mempool, back 2 hours"
    : `Mempool, from ${String(f.from)} sat/vB up, back 2 hours`;
}

/** Time on the axis as a reader counts it back from now: `now`, `30 min ago`, `1 h 30 min ago`. */
export function agoLabel(seconds: number): string {
  return seconds <= 0 ? "now" : formatRelative(0, seconds);
}

/**
 * The vB a second that entered the mempool over its last ten recorded minutes, or undefined, also
 * when the record is not current: an old rate is never shown as what is arriving.
 */
export function arriving(h: History, now: number, window = ARRIVING_WINDOW): number | undefined {
  const last = h.points.at(-1);
  if (!last || lateness(h, now) > 0) return undefined;
  let n = 0;
  let sum = 0;
  for (const p of h.points) {
    if (p.time <= last.time - window) continue;
    n += p.samples;
    sum += p.in_vsize * p.samples;
  }
  return n > 0 ? sum / n / 60 : undefined;
}

/** How many blocks the mempool would fill: `≈ 32 blocks' worth`, `≈ 1 block's worth`. */
export function blocksWorth(vsize: number): string {
  if (!(vsize > 0)) return "nothing waiting";
  const n = Math.ceil(vsize / BLOCK_VSIZE);
  return n === 1 ? "≈ 1 block's worth" : `≈ ${groupDigits(n)} blocks' worth`;
}

/** How long since a block's time, ticking in seconds: `just now`, `4 min 12 s`, `1 h 5 min`. */
export function sinceText(blockTime: number, now: number): string {
  const s = Math.floor(now - blockTime);
  // Miners set block times: one timed ahead of this clock was still found before now.
  if (!Number.isFinite(s) || s < 10) return "just now";
  return formatInterval(s);
}

/** A block's time as the figure's title says it, with why it can be off. */
export function sinceTitle(height: number, blockTime: number): string {
  return `Block ${groupDigits(height)} is timed ${recentMoment(blockTime)}. Its miner sets that time, so it can be off by minutes.`;
}

/** A subsidy in BTC, exact, without the trailing zeros a full amount carries: `3.125`, `50`. */
export const subsidyText = (sats: number): string =>
  (sats / 100_000_000).toFixed(8).replace(/\.?0+$/, "");

/** The local time, to the minute: `15:42`. */
export function clockText(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** What stands in the chart's place when there is nothing honest to draw, or undefined. */
export function chartNote(state: {
  off: boolean;
  noStore: boolean;
  failed: boolean;
  history: History | undefined;
}): string | undefined {
  if (state.off) return "This server does not track the mempool on this network.";
  if (state.noStore) return "This server keeps no mempool history, so there is nothing to draw.";
  const h = state.history;
  if (!h) return state.failed ? "The mempool's history could not be loaded." : "";
  if (h.points.length >= MIN_POINTS) return undefined;
  if (h.first === null || h.first >= h.from) {
    return h.points.length === 0
      ? "Nothing recorded yet. The chart fills in a minute at a time."
      : "One minute recorded so far. The chart fills in a minute at a time.";
  }
  return "Too little recorded in the last 2 hours to draw.";
}

/** One layer's path, by the fee key's index (-1: everything under 0.2 sat/vB, from before the split). */
export interface ChartLayer {
  band: number;
  d: string;
}

export interface ChartFrame {
  layers: ChartLayer[];
  /** Value ticks, y in the viewBox. */
  values: { y: number; label: string }[];
  /** Time ticks back from now, x in the viewBox, each label held inside the frame at the ends. */
  times: { x: number; label: string; anchor: "start" | "middle" | "end" }[];
  /** Where a block took transactions out, x in the viewBox. */
  blocks: number[];
  /** The newest point's drawn total, the top of the stack there, and when: `now` or its age. */
  latest: { total: number; y: number; label: string } | undefined;
  /** The stretch before recording began, x from and to in the viewBox; undefined when none. */
  unrecorded: { x0: number; x1: number } | undefined;
}

/**
 * The chart in its viewBox: the layers from the floor up, stacked cheapest at the bottom, on the
 * mirrored time axis; the value and time ticks; a tick for each minute a block took transactions;
 * and the newest total, which is labelled at the "now" edge. A record that is not current (`late`,
 * from {@link lateness}) is labelled with its age instead; the axis runs back from when the server
 * answered, so it counts from now by that answer's own age (`behind`, {@link ageOf} its `to`).
 * Old data never reads as now.
 */
export function chartFrame(h: History, s: Series, floor: number, late = 0, behind = 0): ChartFrame {
  // A ten-band point from before the lowest band was split joins the twelve without the history
  // page's vertical edges: two hours back, that is a server older than the split, if any.
  const { layers } = layersFrom(s, floor);
  const stack = stackLayout(
    layers.map((l) => l.values),
    s.x.length,
  );
  const top = stack.at(-1)?.hi ?? [];
  const axis = linearAxis(0, extent(top)?.[1] ?? 1, 2, true);
  const sx = mirrored(h.from, h.to, 0, VIEW);
  const sy = scale(axis.domain, [VIEW, 0]);
  const gap = h.step * (BRIDGE_STEPS + 1);
  const at = s.x.length - 1;
  const total = top[at];
  const times: ChartFrame["times"] = [];
  // The window ends on a stored minute, so it can fall a step short of its name: the tick it names
  // stands at the far edge.
  const span = h.to - h.from;
  for (let back = 0; back <= span + h.step; back += TICK_EVERY) {
    const last = back + TICK_EVERY > span + h.step;
    const anchor = back === 0 ? "start" : last ? "end" : "middle";
    times.push({ x: sx(Math.max(h.from, h.to - back)), label: agoLabel(back + behind), anchor });
  }
  const start = h.first === null ? undefined : Math.floor(h.first / h.step) * h.step;
  return {
    layers: stack.map((l, k) => ({
      band: layers[k]?.band ?? 0,
      d: areaPath(s.x, l.hi, l.lo, sx, sy, gap, 1.5),
    })),
    values: axis.ticks.map((t) => ({ y: sy(t), label: t === 0 ? "0" : formatSi(t, "vB") })),
    times,
    blocks: h.points.filter((p) => p.mined_count > 0).map((p) => sx(p.time)),
    latest: typeof total === "number" ? { total, y: sy(total), label: agoLabel(late) } : undefined,
    unrecorded:
      start !== undefined && start > h.from ? { x0: sx(start), x1: sx(h.from) } : undefined,
  };
}
