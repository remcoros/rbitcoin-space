// Paths, gaps, the stacked layout and hit testing for the charts. Pure.

import type { Scale } from "./scale";

/** A value, or null where there is no data: the line breaks there rather than dropping to zero. */
export type Value = number | null;

type Px = (v: number) => number;

/** A sorted copy. */
export function sorted<T>(xs: Iterable<T>, by: (a: T, b: T) => number): T[] {
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh array; toSorted is newer than the browsers we build for
  return [...xs].sort(by);
}

/**
 * The longest step between neighbouring points that is still one line: three times the median
 * step. Farther apart, the points are two runs with no data between them.
 */
export function maxGap(xs: readonly number[]): number {
  if (xs.length < 2) return Number.POSITIVE_INFINITY;
  const steps = sorted(
    xs.slice(1).map((x, i) => x - (xs[i] ?? x)),
    (a, b) => a - b,
  );
  return (steps[Math.floor(steps.length / 2)] ?? 0) * 3;
}

/** Index ranges `[start, end]` of consecutive points with data and no gap wider than `gap`. */
export function runs(
  xs: readonly number[],
  has: (i: number) => boolean,
  gap: number,
): [number, number][] {
  const out: [number, number][] = [];
  let start = -1;
  for (let i = 0; i < xs.length; i++) {
    const ok = has(i);
    const joined = start !== -1 && (xs[i] ?? 0) - (xs[i - 1] ?? 0) <= gap;
    if (start !== -1 && (!ok || !joined)) {
      out.push([start, i - 1]);
      start = -1;
    }
    if (ok && start === -1) start = i;
  }
  if (start !== -1) out.push([start, xs.length - 1]);
  return out;
}

const n = (v: number) => (Math.round(v * 10) / 10).toString();

/** A line through the points, broken at gaps. `step` holds each value until the next point. */
export function linePath(
  xs: readonly number[],
  ys: readonly Value[],
  sx: Px,
  sy: Px,
  gap: number,
  step = false,
): string {
  let d = "";
  for (const [a, b] of runs(xs, (i) => typeof ys[i] === "number", gap)) {
    for (let i = a; i <= b; i++) {
      const x = sx(xs[i] ?? 0);
      const y = sy(ys[i] ?? 0);
      if (i === a) d += `M${n(x)} ${n(y)}`;
      else if (step) d += `H${n(x)}V${n(y)}`;
      else d += `L${n(x)} ${n(y)}`;
    }
    // A lone point still shows: a short tick.
    if (a === b) d += "h0.1";
  }
  return d;
}

/**
 * The area between `hi` and `lo` (a constant baseline when `lo` is a number), broken at gaps:
 * filled areas under a line, and bands between percentiles. With `sliver`, a lone point is a
 * sliver that many px wide; without, it draws nothing, as the mining charts always have. With
 * `step`, each point holds until the next, as `linePath`'s step does.
 */
/** Where a layer arrives at a point (`in`) and leaves it (`out`), when not at its own values. */
export interface Join {
  in?: { hi: number; lo: number } | undefined;
  out?: { hi: number; lo: number } | undefined;
}

export function areaPath(
  xs: readonly number[],
  hi: readonly Value[],
  lo: readonly Value[] | number,
  sx: Px,
  sy: Px,
  gap: number,
  sliver = 0,
  joins?: ReadonlyMap<number, Join>,
  step = false,
): string {
  const low = (i: number) => (typeof lo === "number" ? lo : lo[i]);
  let d = "";
  for (const [a, b] of runs(
    xs,
    (i) => typeof hi[i] === "number" && typeof low(i) === "number",
    gap,
  )) {
    if (a === b && sliver > 0) {
      const x = sx(xs[a] ?? 0);
      const w = sliver / 2;
      const t = n(sy(hi[a] ?? 0));
      const f = n(sy(low(a) ?? 0));
      d += `M${n(x - w)} ${t}L${n(x + w)} ${t}L${n(x + w)} ${f}L${n(x - w)} ${f}Z`;
      continue;
    }
    let top = "";
    let bottom = "";
    for (let i = a; i <= b; i++) {
      const x = n(sx(xs[i] ?? 0));
      // A join: the run arrives at `in`, is the point's own values, and leaves at `out`, each
      // change on a vertical edge.
      const j = joins?.get(i);
      if (step && i > a) top += `L${x} ${n(sy(hi[i - 1] ?? 0))}`;
      if (j?.in && i > a) top += `L${x} ${n(sy(j.in.hi))}`;
      top += `${i === a ? "M" : "L"}${x} ${n(sy(hi[i] ?? 0))}`;
      if (j?.out && i < b) top += `L${x} ${n(sy(j.out.hi))}`;
    }
    for (let i = b; i >= a; i--) {
      const x = n(sx(xs[i] ?? 0));
      const j = joins?.get(i);
      if (j?.out && i < b) bottom += `L${x} ${n(sy(j.out.lo))}`;
      bottom += `L${x} ${n(sy(low(i) ?? 0))}`;
      if (j?.in && i > a) bottom += `L${x} ${n(sy(j.in.lo))}`;
      if (step && i > a) bottom += `L${x} ${n(sy(low(i - 1) ?? 0))}`;
    }
    d += `${top}${bottom}Z`;
  }
  return d;
}

/**
 * Stacked shares: for each layer, its floor and ceiling at each point, the first layer at the
 * bottom. A point where no layer has data is a gap in every layer.
 */
export function stackLayout(
  layers: readonly (readonly Value[])[],
  length: number,
): {
  lo: Value[];
  hi: Value[];
}[] {
  const floor: Value[] = Array.from({ length }, (_, i) =>
    layers.some((l) => typeof l[i] === "number") ? 0 : null,
  );
  return layers.map((l) => {
    const lo = [...floor];
    const hi = floor.map((f, i) => (f === null ? null : f + (l[i] ?? 0)));
    for (const [i, h] of hi.entries()) floor[i] = h;
    return { lo, hi };
  });
}

/** The index of the point nearest `x` in ascending `xs`, or -1 when there are none. */
export function nearestIndex(xs: readonly number[], x: number): number {
  if (xs.length === 0) return -1;
  let lo = 0;
  let hi = xs.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if ((xs[mid] ?? 0) <= x) lo = mid;
    else hi = mid;
  }
  return Math.abs((xs[hi] ?? 0) - x) < Math.abs(x - (xs[lo] ?? 0)) ? hi : lo;
}

/** Which stacked layer holds the value `y` at point `i`, or -1 for none. */
export function layerAt(
  stack: readonly { lo: readonly Value[]; hi: readonly Value[] }[],
  i: number,
  y: number,
): number {
  return stack.findIndex((l) => {
    const lo = l.lo[i];
    const hi = l.hi[i];
    return typeof lo === "number" && typeof hi === "number" && hi > lo && y >= lo && y <= hi;
  });
}

/** The smallest and largest of the values with data, or undefined when none has. */
export function extent(...lists: readonly (readonly Value[])[]): [number, number] | undefined {
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const l of lists) {
    for (const v of l) {
      if (typeof v === "number" && Number.isFinite(v)) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
  }
  return lo <= hi ? [lo, hi] : undefined;
}

/** Where a column stands and how wide it is, in px. */
export interface ColumnSlot {
  x: number;
  w: number;
}

/**
 * Each point's column: as wide as the points' usual `step` less a hair, so neighbours stay apart.
 * Points at one time share that width side by side in their order, so none hides another.
 */
export function columnSlots(xs: readonly number[], sx: Scale, step: number): ColumnSlot[] {
  const px = Number.isFinite(step) ? Math.abs(sx(xs[0] ?? 0) - sx((xs[0] ?? 0) + step)) : 8;
  const w = Math.max(0.5, Math.min(12, px * 0.85));
  const out: ColumnSlot[] = [];
  for (let i = 0; i < xs.length;) {
    let j = i;
    while (j + 1 < xs.length && xs[j + 1] === xs[i]) j += 1;
    const tied = j - i + 1;
    const each = w / tied;
    for (let k = 0; k < tied; k++) {
      out.push({ x: sx(xs[i] ?? 0) + (k - (tied - 1) / 2) * each, w: Math.max(0.5, each) });
    }
    i = j + 1;
  }
  return out;
}

/** Columns from zero, one path per fee band, so a thousand columns are a dozen elements. Over
 * the axis's top a column stops at it. */
export function columnPaths(
  slots: readonly ColumnSlot[],
  s: { values: readonly Value[]; fees?: readonly (number | null)[] | undefined },
  sy: Scale,
): { band: number | null; d: string }[] {
  const floor = sy(Math.max(0, sy.domain[0]));
  const top = sy(sy.domain[1]);
  const by = new Map<number | null, string>();
  slots.forEach(({ x, w }, i) => {
    const v = s.values[i];
    if (typeof v !== "number" || v <= 0) return;
    const band = s.fees?.[i] ?? null;
    const y = Math.max(top, sy(v));
    by.set(band, `${by.get(band) ?? ""}M${n(x - w / 2)} ${n(floor)}V${n(y)}h${n(w)}V${n(floor)}Z`);
  });
  return [...by].map(([band, d]) => ({ band, d }));
}

/** Labels at most this many off-scale columns, the largest first; the rest are marked only. */
export const OVER_LABELS = 3;

/** Marks closer than this, in px, read as one: they never keep each other's label away. */
const ONE_MARK = 6;

/**
 * The columns above the axis's top (`at`, each point's column in px): each marked, and the
 * largest labelled with its value where a label fits inside the plot without meeting another
 * label or a mark, on its column's right or else its left, and as its value alone where the whole
 * label does not. Each is the point at `i`, so tied points are told apart.
 */
export function offScale(
  at: readonly number[],
  s: { values: readonly Value[]; format: (v: number) => string },
  sy: Scale,
  width: (text: string) => number,
  left: number,
  right: number,
): { i: number; x: number; label: string | undefined; end: boolean }[] {
  const top = sy.domain[1];
  const over = at.flatMap((x, i) => {
    const v = s.values[i];
    return typeof v === "number" && v > top ? [{ i, x, v }] : [];
  });
  const taken: [number, number][] = [];
  const labels = new Map<number, { text: string; end: boolean }>();
  for (const o of sorted(over, (a, b) => b.v - a.v).slice(0, OVER_LABELS)) {
    // The value alone where the whole label has no room (a phone).
    const fit = [`${s.format(o.v)}, off the scale`, s.format(o.v)].flatMap((text) => {
      const w = width(text) + 7;
      // To the column's right where that is free and inside the plot, else to its left.
      const side = [false, true].find((end) => {
        const a = end ? o.x - w : o.x;
        const b = end ? o.x : o.x + w;
        return (
          a >= left &&
          b <= right &&
          !taken.some(([p, q]) => a < q + 8 && b > p - 8) &&
          !over.some(
            (m) => Math.abs(m.x - o.x) >= ONE_MARK && m.x > a - ONE_MARK && m.x < b + ONE_MARK,
          )
        );
      });
      return side === undefined ? [] : [{ text, w, end: side }];
    })[0];
    if (!fit) continue;
    taken.push(fit.end ? [o.x - fit.w, o.x] : [o.x, o.x + fit.w]);
    labels.set(o.i, { text: fit.text, end: fit.end });
  }
  return over.map((o) => ({
    i: o.i,
    x: o.x,
    label: labels.get(o.i)?.text,
    end: labels.get(o.i)?.end ?? false,
  }));
}

/** The index of the column nearest `px`, by where it is drawn; -1 with none. */
export function nearestPx(at: readonly number[], px: number): number {
  let best = -1;
  for (let i = 0; i < at.length; i++) {
    if (best === -1 || Math.abs((at[i] ?? 0) - px) < Math.abs((at[best] ?? 0) - px)) best = i;
  }
  return best;
}

/**
 * Where point `i` is drawn, in px: its column's own place where the chart has columns (tied
 * points side by side), else its time on the axis. The cursor stands there, as the hit test reads.
 */
export function pointPx(
  slots: readonly number[] | undefined,
  xs: readonly number[],
  sx: Scale,
  i: number,
): number {
  return slots?.[i] ?? sx(xs[i] ?? 0);
}
