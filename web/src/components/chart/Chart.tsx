// A time-series chart in SVG: lines, areas, steps, percentile bands and stacked shares, with a
// readout that follows the pointer, the finger or the arrow keys (docs/FRONTEND.md "Charts").
// The default export so pages load it with lazy().
import { useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onSettled,
  Show,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import { FEE_KEY_BOUNDS } from "../../lib/format";
import { onNetwork } from "../../lib/network";
import { useNetwork } from "../../lib/page";
import { type Column, DataTable } from "../DataTable";
import { Link } from "../Link";
import { chartColumns, chartCsv, csvFileName, saveCsv } from "./csv";
import {
  areaPath,
  columnPaths,
  columnSlots,
  layerAt,
  linePath,
  maxGap,
  nearestIndex,
  nearestPx,
  offScale,
  pointPx,
  sorted,
  stackLayout,
  type Value,
} from "./geometry";
import {
  describeSeries,
  formatDay,
  type Scale,
  scale,
  timeTicks,
  endLabels,
  valueAxis,
} from "./scale";
import "./Chart.css";

export interface ChartAxis {
  /** Tick labels. */
  format: (v: number) => string;
  /** A log scale; `"auto"` when the data spans more than three decades. */
  log?: boolean | "auto";
  /** Keep 0 in view (linear only). */
  zero?: boolean;
  /** A fixed domain, such as `[0, 1]` for shares. */
  domain?: readonly [number, number];
  /** Fee rates: the fee scale's colors run along the axis, as the fee key. */
  fee?: boolean;
  /**
   * Where the axis stops (linear only), below the largest value: a column above it is drawn to the
   * top, marked, and the largest such are labelled with their value, "off the scale".
   */
  cap?: number | undefined;
}

export interface ChartSeries {
  name: string;
  values: readonly Value[];
  /**
   * `step-area`: a step with the area under it, for counts that change at a moment. `columns`: a
   * bar from zero at each point, as wide as the points' usual step.
   */
  draw: "line" | "area" | "step" | "step-area" | "columns";
  /** Which value axis; `right` needs the chart's `right` axis. */
  axis?: "left" | "right";
  /** 1 is the main series (solid, text color), 2 a second one (dashed, muted). */
  tone?: 1 | 2;
  /** The value in the readout and the figures. */
  format: (v: number) => string;
  /**
   * The unit `format` leaves out: the readout writes it after the figure, the figures table in
   * its header ("Capacity, BTC"), so its cells are bare numbers.
   */
  unit?: string;
  /** The unit of the raw values, for the CSV's header ("sat" where `unit` is "BTC"). */
  rawUnit?: string;
  /**
   * Its points are samples, the moments something was looked at: each is marked with a dot when
   * they stand {@link MARK_SPACING} px or more apart, so a line between two reads as two looks.
   */
  marks?: boolean;
  /** Incomplete samples on a line keep their values but stand alone as hollow diamonds. */
  partial?: readonly boolean[];
  /** A step holds its last value on to this time (a balance that has not changed since). */
  until?: number;
  /** Columns: each point's fee band (1–12), which fills its column; null for none (muted). */
  fees?: readonly (number | null)[];
}

/** A stretch of time shaded behind the plot, named at its top where it is wide enough. */
export interface ChartSpan {
  from: number;
  to: number;
  /** Shaded in series 1 or 2. */
  tone: 1 | 2;
  label: string;
  sub?: string;
}

/** A band between two series, such as the 10th to 90th percentile. Bands lie under the lines. */
export interface ChartBand {
  name: string;
  lo: readonly Value[];
  hi: readonly Value[];
  /** 1 is the outer, paler band, 2 the inner one. */
  tone?: 1 | 2;
  format: (v: number) => string;
  /** As a series' `unit`: once after the range in the readout, in the figures' header. */
  unit?: string;
  /** A shorter name for the figures' header on a phone ("Middle 80%"). */
  narrow?: string;
  /** The unit of the raw values, for the CSV's header ("sat" where `unit` is "BTC"). */
  rawUnit?: string;
}

/**
 * Where the layers change how they divide the same total at one moment (a change of bookkeeping,
 * not of the data): at `index`, the run arrives at `before` and leaves at `after` (one value per
 * layer, each the point's own values when absent), changing on vertical edges, so the top of the
 * stack never moves. Only the drawing changes: the readout and the figures keep the point's own.
 */
export interface ChartJoin {
  index: number;
  before?: readonly number[];
  after?: readonly number[];
}

/** One stacked layer on the left axis, the first at the bottom: shares (0–1) or amounts. */
export interface ChartLayer {
  name: string;
  values: readonly Value[];
  /** A fee band (1–10): the layer is that band's fee color, for amounts by fee rate. */
  fee?: number;
  /** A mining pool's place (1–6, 0 for the rest): its categorical colour (`--pool-n`). */
  pool?: number;
  /** A shorter name for the readout, where the key says the rest; `name` is read aloud. */
  short?: string;
  /**
   * Held by only some points (the lowest band before it was split): read out last, and only at a
   * point that has it, its place kept so the plot never moves.
   */
  rare?: boolean;
}

/** A figure the readout and the table show at each point, without drawing it. */
export interface ChartNote {
  name: string;
  values: readonly Value[];
  format: (v: number) => string;
  /** The unit of the raw values, for the CSV's header ("sat" where `unit` is "BTC"). */
  rawUnit?: string;
}

/** One stacked part of a lane: a count in each span, in its colour (a token's `var()`). */
export interface ChartLaneLayer {
  name: string;
  values: readonly number[];
  fill: string;
}

/** What the readout and the lane's table say of a span: a name, its key's colour, its words. */
export interface ChartLaneReading {
  name: string;
  fill: string;
  text: (i: number) => string;
  /** The widest words it is expected to take, held in the readout before its data has come. */
  reserve?: string;
}

/**
 * A lane under the plot, on the same time scale: counts in spans of time drawn up from a zero
 * line (`up`) and down from it (`down`), each stacked from the line out. A span is read by its own
 * time: the pointer over it, or the keyboard, which steps through the points and the spans'
 * starts together; and each drawn span is a row of its own table in the figures.
 */
export interface ChartLane {
  /** Each span's start, unix seconds, ascending; each `step` long. */
  x: readonly number[];
  step: number;
  up: readonly ChartLaneLayer[];
  down: readonly ChartLaneLayer[];
  /** The words beside the two halves, such as "opened" and "closed". */
  labels: readonly [string, string];
  /** Spans that end before this time are unknown: hatched, not drawn as nothing. */
  from?: number | undefined;
  /** A span's figures in the readout and its table. */
  readings: readonly ChartLaneReading[];
  /** How a span's time reads: its day and hours. */
  time: (t: number) => string;
  /** The caption of the spans' table. */
  caption: string;
  /**
   * Its counts have not come yet: its room in the drawing and the readout is held, unseen and
   * unannounced, so their arrival moves nothing. It has no spans, stops or figures until then.
   */
  pending?: boolean;
}

export interface ChartProps {
  /** What the chart shows, as its accessible name: "Hashrate and difficulty, last year". */
  label: string;
  /** The points' times, unix seconds, ascending. */
  x: readonly number[];
  /** The time range drawn; the points' extent when not given. */
  domain?: readonly [number, number] | undefined;
  /**
   * The earliest time the data reaches (docs/API.md "Coverage"). The part of `domain` before it
   * is hatched and says no data is stored there, rather than showing a false zero.
   */
  dataFrom?: number | undefined;
  left: ChartAxis;
  right?: ChartAxis;
  series?: readonly ChartSeries[];
  bands?: readonly ChartBand[];
  layers?: readonly ChartLayer[];
  /** A layer's value in the readout and the figures. */
  layerFormat?: (v: number) => string;
  /** The unit of the layers' raw values, for the CSV's header ("share, 0-1"). */
  layerUnit?: string;
  /** Figures read out after the series, not drawn: a count beside a size. */
  notes?: readonly ChartNote[];
  /** Counts in spans under the plot, between it and the time axis ({@link ChartLane}). */
  lane?: ChartLane | undefined;
  /**
   * What the chart is showing, such as its period and figure: a new one clears the reader's
   * selection, so a point of one view is never read beside a span of another. Left out, the
   * selection is kept as the data changes.
   */
  view?: string | undefined;
  /**
   * The longest step between neighbouring points that is still one line, when the data has a
   * fixed step: wider is a gap. Three times the median step when not given.
   */
  gap?: number | undefined;
  /** Stretches shaded behind everything (a difficulty period), oldest first. */
  spans?: readonly ChartSpan[] | undefined;
  /** Vertical joins between the layers' bookkeepings ({@link ChartJoin}). */
  joins?: readonly ChartJoin[] | undefined;
  /** How a point's time reads: a day by default. */
  time?: (t: number) => string;
  /** Replaces the summary written from the series. */
  summary?: string;
  /** Plot height in px. */
  height?: number;
  /**
   * Where a point leads (a path from `paths`), when each point is an item of its own: a click,
   * a second tap on the point a finger picked, or Enter opens it, and its row in the figures links
   * to it.
   */
  href?: (i: number) => string | undefined;
  /**
   * The table "Show the figures" opens, in place of a row per point: for a chart whose points are
   * not all its records (a fee's steps, broken at gaps), so the table lists only the records.
   */
  table?: () => JSX.Element;
}

/** How far from the picked point, in px, a second tap still means that point: half a thumb's
 * target (`--touch`) either side. */
const TAP_SLOP = 22;
/** Samples this far apart on screen, or farther, are each marked (`ChartSeries.marks`). */
const MARK_SPACING = 24;
const partialAt = (s: ChartSeries, i: number) => s.draw === "line" && s.partial?.[i] === true;

const MARGIN = { top: 10, bottom: 26, left: 66, right: 14, rightAxis: 58 };
/** A lane's height under the plot, px, with the room above it. */
const LANE = { height: 64, gap: 12 };
/** Shades of the text color for stacked layers, alternating so neighbours stand apart. */
const LAYER_MIX = [72, 30, 56, 16, 44, 24, 64, 36, 10, 50];

/** A value as the readout says it, or that there is none. */
const reading = (v: Value | undefined, format: (v: number) => string) =>
  typeof v === "number" ? format(v) : "no data";

const layerMix = (k: number) => `${LAYER_MIX[k % LAYER_MIX.length] ?? 50}%`;

/** A layer's fill: its fee colour, its pool's colour, or its shade of series 1 (Chart.css). */
const layerStyle = (l: ChartLayer | undefined, k: number) => {
  if (l?.fee !== undefined) return { "--fill": `var(--fee-${l.fee})` };
  if (l?.pool !== undefined)
    return { "--fill": l.pool > 0 ? `var(--pool-${l.pool})` : "var(--pool-other)" };
  return { "--mix": layerMix(k) };
};
/** A layer with a colour of its own rather than a shade. */
const filled = (l: ChartLayer | undefined) => l?.fee !== undefined || l?.pool !== undefined;

/**
 * How wide the widest of `labels` draws as a tick label, in px: set in a hidden label beside the
 * plot, so the page's own fonts measure it (a canvas's `system-ui` is another face in Firefox).
 */
function labelWidth(labels: readonly string[], el: Element | undefined): number {
  if (!el || labels.length === 0) return 0;
  const ruler = document.createElement("span");
  ruler.className = "chart__label chart__ruler";
  el.append(ruler);
  let widest = 0;
  for (const label of labels) {
    ruler.textContent = label;
    widest = Math.max(widest, ruler.getBoundingClientRect().width);
  }
  ruler.remove();
  return widest;
}

/** How tall a tick label's line is, in px, measured as `labelWidth` measures. */
function labelHeight(el: Element | undefined): number {
  if (!el) return 0;
  const ruler = document.createElement("span");
  ruler.className = "chart__label chart__ruler";
  ruler.textContent = "0";
  el.append(ruler);
  const h = ruler.getBoundingClientRect().height;
  ruler.remove();
  return Math.ceil(h);
}

/**
 * A lane's bars under a plot whose floor is at `floor`: one scale for both halves, so a span's
 * opens and closes compare, with the zero line where the taller half leaves room for the other.
 */
function laneLayout(lane: ChartLane, sx: Scale, left: number, right: number, floor: number) {
  const top = floor + LANE.gap;
  const bottom = top + LANE.height;
  // A span before the record is not drawn, so it does not set the scale either.
  const known = (t: number) => lane.from === undefined || t + lane.step > lane.from;
  const sum = (layers: readonly ChartLaneLayer[], i: number) =>
    layers.reduce((n, l) => n + (l.values[i] ?? 0), 0);
  const most = (layers: readonly ChartLaneLayer[]) =>
    Math.max(0, ...lane.x.map((t, i) => (known(t) ? sum(layers, i) : 0)));
  const [up, down] = [most(lane.up), most(lane.down)];
  // Each half keeps at least 30% of the lane, so its label has room when it holds nothing.
  const share = up + down > 0 ? Math.min(0.7, Math.max(0.3, up / (up + down))) : 0.5;
  const zero = top + LANE.height * share;
  const per = Math.min(
    up > 0 ? (zero - top) / up : Number.POSITIVE_INFINITY,
    down > 0 ? (bottom - zero) / down : Number.POSITIVE_INFINITY,
  );
  const bars: { x: number; y: number; w: number; h: number; fill: string }[] = [];
  lane.x.forEach((t, i) => {
    const x0 = Math.max(left, sx(t));
    const x1 = Math.min(right, sx(t + lane.step));
    // A span outside the plot, or one before the record, draws nothing.
    if (x1 - x0 < 1 || !known(t)) return;
    // A seam of the panel between neighbours, as the closes' bars have, while there is room.
    const w = x1 - x0 > 4 ? x1 - x0 - 1 : x1 - x0;
    const stack = (layers: readonly ChartLaneLayer[], dir: 1 | -1) => {
      let at = zero;
      for (const l of layers) {
        const h = Number.isFinite(per) ? (l.values[i] ?? 0) * per : 0;
        if (h <= 0) continue;
        bars.push({ x: x0, y: dir < 0 ? at - h : at, w, h, fill: l.fill });
        at += dir * h;
      }
    };
    stack(lane.up, -1);
    stack(lane.down, 1);
  });
  const hatch =
    lane.from !== undefined && sx(lane.from) > left
      ? Math.min(right, sx(lane.from)) - left
      : undefined;
  return { top, bottom, zero, bars, hatch };
}

export default function Chart(props: ChartProps) {
  const id = createUniqueId();
  const [width, setWidth] = createSignal(0);
  /** The point the reader is on; undefined shows the latest. */
  const [picked, setPicked] = createSignal<number>();
  const [hoverLayer, setHoverLayer] = createSignal(-1);
  /**
   * With a lane, the one selection is a time (the pointer's, or a keyboard step's): the point
   * read is the one nearest it and the span the one holding it, so the two never disagree.
   * Without a lane, `picked` is the selection, as it always was.
   */
  const [laneAt, setLaneAt] = createSignal<number>();
  const [figures, setFigures] = createSignal(false);
  const navigate = useNavigate();
  const network = useNetwork();
  /** The point picked before the press under way, and where the press began. */
  let press: { was: number | undefined; x: number } | undefined;
  let box: HTMLDivElement | undefined;

  onSettled(() => {
    if (!box) return undefined;
    const plot = box;
    setWidth(box.clientWidth);
    const ro = new ResizeObserver(() => setWidth(box?.clientWidth ?? 0));
    ro.observe(box);
    // A finger's reading stays after it lifts; a press anywhere outside the plot lets it go.
    const away = (e: PointerEvent) => {
      if (e.target instanceof Node && !plot.contains(e.target)) {
        setPicked(undefined);
        setLaneAt(undefined);
        setHoverLayer(-1);
      }
    };
    document.addEventListener("pointerdown", away, true);
    return () => {
      ro.disconnect();
      document.removeEventListener("pointerdown", away, true);
    };
  });

  const height = () => props.height ?? 240;
  const series = createMemo(() => props.series ?? []);
  const bands = createMemo(() => props.bands ?? []);
  const layers = createMemo(() => props.layers ?? []);
  const notes = createMemo(() => props.notes ?? []);

  const frame = createMemo(() => {
    const w = width();
    const xs = props.x;
    const first = xs[0];
    const last = xs.at(-1);
    if (w <= 0 || first === undefined || last === undefined) return undefined;
    const h = height();
    const bottom = h - MARGIN.bottom;
    const domain = props.domain ?? [first, first === last ? first + 1 : last];
    const yRange = [bottom, MARGIN.top] as const;
    const count = Math.max(2, Math.round((bottom - MARGIN.top) / 50));
    const stack = stackLayout(
      layers().map((l) => l.values),
      xs.length,
    );
    // Each join's values stacked as the layers are, for each layer's path.
    const stacked = (values: readonly number[] | undefined) => {
      if (!values) return undefined;
      let floor = 0;
      return layers().map((_, k) => {
        const lo = floor;
        floor += values[k] ?? 0;
        return { hi: floor, lo };
      });
    };
    const joinStacks = (props.joins ?? []).map((j) => ({
      index: j.index,
      in: stacked(j.before),
      out: stacked(j.after),
    }));
    const joinsOf = (k: number) =>
      new Map(joinStacks.map((j) => [j.index, { in: j.in?.[k], out: j.out?.[k] }] as const));
    const on = (side: "left" | "right") =>
      series()
        .filter((s) => (s.axis ?? "left") === side)
        .map((s) => s.values);
    const yl = valueAxis(
      props.left,
      [...on("left"), ...bands().flatMap((b) => [b.lo, b.hi]), ...stack.map((s) => s.hi)],
      yRange,
      count,
    );
    const yr = props.right ? valueAxis(props.right, on("right"), yRange, count) : undefined;
    // Each value axis as wide as its longest label needs (0.0000002 BTC on regtest), never
    // narrower than it always was: labels sit 10 px left of the plot and 8 px right of it.
    const room = (axis: ChartAxis | undefined, ticks: readonly number[]) =>
      Math.ceil(labelWidth(axis ? ticks.map((t) => axis.format(t)) : [], box)) + 1;
    const left = Math.max(MARGIN.left, room(props.left, yl.ticks) + 10);
    const right =
      w -
      (props.right && yr
        ? Math.max(MARGIN.rightAxis, room(props.right, yr.ticks) + 8)
        : MARGIN.right);
    const sx = scale(domain, [left, right]);
    const gap = props.gap ?? maxGap(xs);
    // A fixed step makes a lone point a real sample between known gaps: show it as a sliver.
    const sliver = props.gap === undefined ? 0 : 2;
    const yOf = (s: ChartSeries) => ((s.axis ?? "left") === "right" && yr ? yr : yl).scale;
    const floor = yl.scale(yl.scale.domain[0]);
    const r = (v: number) => Math.round(v * 10) / 10;
    // A step's last value held flat on to its `until`: the line, or with `base` its area down there.
    const held = (s: ChartSeries, sy: (v: number) => number, base?: number) => {
      const v = s.values.at(-1);
      if (s.draw !== "step" && s.draw !== "step-area") return "";
      if (s.until === undefined || s.until <= last || typeof v !== "number") return "";
      const x1 = r(sx(s.until));
      if (base === undefined) return `H${x1}`;
      const x0 = r(sx(last));
      return `M${x0} ${r(sy(v))}H${x1}V${r(sy(base))}H${x0}Z`;
    };
    const time = timeTicks(domain[0], domain[1], Math.max(2, Math.floor((right - left) / 84)));
    // Too narrow for ticks a reader can place (a phone): the axis names its two ends instead.
    const ends = right - left < 420 ? endLabels(domain[0], domain[1], right - left) : undefined;
    // At a large text size the two may not fit side by side: each takes a line of its own, the
    // first from the drawing's left edge and the last to its right, both under the axes' zeros,
    // and the drawing grows by two lines.
    const under =
      ends === undefined ||
      labelWidth([ends[0]], box) + labelWidth([ends[1]], box) + 8 <= right - left
        ? 0
        : labelHeight(box);
    const covered = props.dataFrom;
    // Where each column stands, tied points side by side: drawn there, and picked there.
    const slots = series().some((s) => s.draw === "columns")
      ? columnSlots(xs, sx, maxGap(xs) / 3)
      : undefined;
    const lane = props.lane ? laneLayout(props.lane, sx, left, right, bottom) : undefined;
    // The median step on screen: samples far apart are few, and each is marked.
    const spread = (maxGap(xs) / 3) * ((right - left) / Math.max(1, domain[1] - domain[0]));
    const laneRoom = lane ? LANE.height + LANE.gap : 0;
    return {
      w,
      h: h + 2 * under + laneRoom,
      under,
      lane,
      /** Where the time axis's labels hang from: under the lane, if there is one. */
      axis: bottom + laneRoom,
      left,
      right,
      bottom,
      sx,
      yl,
      yr,
      yOf,
      time,
      ends,
      hatch:
        covered !== undefined && covered > domain[0]
          ? { x: left, w: Math.min(right, sx(covered)) - left }
          : undefined,
      layers: stack.map((s, k) => areaPath(xs, s.hi, s.lo, sx, yl.scale, gap, sliver, joinsOf(k))),
      stack,
      bands: bands().map((b) => areaPath(xs, b.hi, b.lo, sx, yl.scale, gap, sliver)),
      // An area only over an axis from zero: filled down to a cut axis, it would overstate a change.
      areas: series().map((s) =>
        (s.draw === "area" || s.draw === "step-area") && yOf(s).domain[0] === 0
          ? areaPath(
              xs,
              s.values,
              yOf(s).domain[0],
              sx,
              yOf(s),
              gap,
              sliver,
              undefined,
              s.draw === "step-area",
            ) + held(s, yOf(s), yOf(s).domain[0])
          : "",
      ),
      columns: series().flatMap((s) =>
        s.draw === "columns" && slots ? [columnPaths(slots, s, yOf(s))] : [],
      ),
      slots: slots?.map((c) => c.x),
      over: series().flatMap((s) =>
        s.draw === "columns" && slots
          ? offScale(
              slots.map((c) => c.x),
              s,
              yOf(s),
              (t) => labelWidth([t], box),
              left,
              right,
            )
          : [],
      ),
      spans: (props.spans ?? []).flatMap((p) => {
        const x0 = Math.max(left, sx(p.from));
        const x1 = Math.min(right, sx(p.to));
        if (x1 <= x0) return [];
        const wide = Math.max(labelWidth([p.label], box), p.sub ? labelWidth([p.sub], box) : 0);
        return [{ ...p, x0, x1, named: x1 - x0 >= wide + 12 }];
      }),
      lines: series().map((s) => {
        if (s.draw === "columns") return "";
        const values = s.partial ? s.values.map((v, i) => (partialAt(s, i) ? null : v)) : s.values;
        return (
          linePath(xs, values, sx, yOf(s), gap, s.draw === "step" || s.draw === "step-area") +
          held(s, yOf(s))
        );
      }),
      partialScale: Math.min(1, spread / 11),
      partials: series().flatMap((s) =>
        s.partial
          ? xs.flatMap((x, i) => {
              const v = s.values[i];
              return partialAt(s, i) && typeof v === "number" ? [{ x: sx(x), y: yOf(s)(v) }] : [];
            })
          : [],
      ),
      marks: series().map((s) =>
        s.marks === true && spread >= MARK_SPACING
          ? xs.flatMap((x, i) => {
              const v = s.values[i];
              if (partialAt(s, i)) return [];
              return typeof v === "number" ? [{ x: sx(x), y: yOf(s)(v) }] : [];
            })
          : [],
      ),
      floor,
      fee: props.left.fee === true ? feeStrip(yl.scale) : [],
    };
  });

  /** The latest point any series has data for. */
  const latest = () => {
    for (let i = props.x.length - 1; i >= 0; i--) {
      if (
        series().some((s) => typeof s.values[i] === "number") ||
        bands().some((b) => typeof b.hi[i] === "number") ||
        layers().some((l) => typeof l.values[i] === "number")
      )
        return i;
    }
    return props.x.length - 1;
  };
  /** The time drawn across: the chart's domain, or its points' extent. */
  const drawnRange = (): readonly [number, number] => {
    const first = props.x[0] ?? 0;
    return props.domain ?? [first, props.x.at(-1) ?? first];
  };
  /** The lane's selected time, while it lies in what is drawn (a refresh can move past it). */
  const laneTime = () => {
    const t = props.lane ? laneAt() : undefined;
    const [lo, hi] = drawnRange();
    return t !== undefined && t >= lo && t <= hi ? t : undefined;
  };
  const index = () => {
    const t = laneTime();
    return t === undefined
      ? Math.min(picked() ?? latest(), props.x.length - 1)
      : nearestIndex(props.x, t);
  };
  // Another view, or a lane come or gone, starts the selection afresh; a refresh keeps it.
  createEffect(
    () => `${props.view ?? ""}|${props.lane?.step ?? "no lane"}`,
    () => {
      setPicked(undefined);
      setLaneAt(undefined);
    },
  );
  const timestamps = createMemo(() => props.x);
  const when = (i: number) => {
    const t = timestamps()[i];
    return t === undefined ? "" : (props.time ?? formatDay)(t);
  };
  const layerFormat = (v: number) => (props.layerFormat ?? String)(v);

  /** The figures at one point, as the readout shows them, with the key each is drawn with. */
  const readings = (i: number) => [
    ...bands().map((b) => ({
      kind: `band-${b.tone ?? 1}`,
      band: false,
      style: undefined,
      layer: -1,
      name: b.name,
      short: undefined,
      value:
        typeof b.lo[i] !== "number" || typeof b.hi[i] !== "number"
          ? "no data"
          : `${b.format(b.lo[i] ?? 0)} to ${b.format(b.hi[i] ?? 0)}${b.unit === undefined ? "" : ` ${b.unit}`}`,
      empty: false,
      rare: false,
    })),
    ...series().map((s) => ({
      kind: s.draw === "columns" ? "fee" : partialAt(s, i) ? "partial" : `line-${s.tone ?? 1}`,
      band: false,
      style: s.draw === "columns" ? columnStyle(s.fees?.[i]) : undefined,
      layer: -1,
      name: s.name,
      short: undefined,
      value:
        reading(s.values[i], s.format) +
        (s.unit !== undefined && typeof s.values[i] === "number" ? ` ${s.unit}` : ""),
      empty: false,
      rare: false,
    })),
    ...notes().map((s) => ({
      kind: "note",
      band: false,
      style: undefined,
      layer: -1,
      name: s.name,
      short: undefined,
      value: reading(s.values[i], s.format),
      empty: false,
      rare: false,
    })),
    ...layers().map((l, k) => ({
      kind: filled(l) ? "fee" : "layer",
      band: l.fee !== undefined,
      style: layerStyle(l, k),
      layer: k,
      name: l.name,
      short: l.short,
      value: reading(l.values[i], layerFormat),
      empty: l.values[i] === 0,
      rare: l.rare === true,
    })),
  ];

  /**
   * Each reading's widest figure over the whole chart, laid out unseen under the one shown, so the
   * readout keeps its lines at every point: an exact amount's length varies, and a line more would
   * move the plot from under the pointer. Width is reckoned in characters, a group's space as half
   * of one; a sign is reserved both ways (`signs`), as `+` and `−` are not as wide in every font.
   */
  const widest = createMemo(() => {
    const span = (t: string) => t.length - (t.match(/[ \u202F]/g)?.length ?? 0) / 2;
    const out = readings(0).map((r) => r.value);
    for (let i = 1; i < timestamps().length; i++) {
      readings(i).forEach((r, k) => {
        if (span(r.value) > span(out[k] ?? "")) out[k] = r.value;
      });
    }
    return out;
  });
  /** A reserve as its figure breaks (after its point), and with its sign the other way. */
  const reserve = (t: string) => t.replace(".", ".\u200B");
  const signs = (t: string) =>
    /^[+−]/.test(t) ? `${t.startsWith("+") ? "−" : "+"}${t.slice(1)}` : "";

  /** The lane's spans a reader can read: the drawn ones, at least partly inside the domain. */
  const laneSpans = createMemo((): number[] => {
    const l = props.lane;
    if (!l || l.pending === true || props.x.length === 0) return [];
    const [lo, hi] = drawnRange();
    return l.x.flatMap((t, i) =>
      t + l.step > lo && t < hi && (l.from === undefined || t + l.step > l.from) ? [i] : [],
    );
  });
  /** The span holding the reader's time (the latest point's when none), and whether it is drawn. */
  const laneSpan = () => {
    const l = props.lane;
    const first = l?.x[0];
    const t = laneTime() ?? props.x[index()];
    if (!l || first === undefined || t === undefined || t < first) return undefined;
    const i = Math.floor((t - first) / l.step);
    return i < l.x.length ? { i, drawn: laneSpans().includes(i) } : undefined;
  };
  /** Where the keyboard stops with a lane: the points and the drawn spans' starts, in time order. */
  const laneStops = createMemo((): number[] => {
    const l = props.lane;
    if (!l) return [];
    // A span cut by the domain's start stops where it is first drawn, so the stop is selectable.
    const lo = drawnRange()[0];
    return sorted(
      new Set([...props.x, ...laneSpans().map((i) => Math.max(l.x[i] ?? 0, lo))]),
      (a, b) => a - b,
    );
  });
  /** The last stop at or before the reader's time (the latest point's when none): the slider's value. */
  const lanePosition = () => {
    const now = laneTime() ?? props.x[index()] ?? 0;
    return Math.max(0, laneStops().filter((t) => t <= now).length - 1);
  };
  /**
   * Every form each lane field can take (the span's time, then each reading), each once: laid
   * unseen in one cell under the live one, the cell is as wide as the widest as rendered.
   */
  const laneForms = createMemo(() => {
    const l = props.lane;
    if (!l) return { time: [] as string[], values: [] as string[][] };
    // Every span the domain can hold, whether or not its counts have come: the same before and after.
    const [lo, hi] = drawnRange();
    const times: string[] = [];
    for (let t = Math.floor(lo / l.step) * l.step; t < hi && times.length < 1000; t += l.step) {
      const form = l.time(t);
      if (!times.includes(form)) times.push(form);
    }
    return {
      time: times,
      values: l.readings.map((r) => {
        const forms = r.reserve === undefined ? ["no data"] : ["no data", r.reserve];
        for (const i of laneSpans()) {
          const t = r.text(i);
          if (!forms.includes(t)) forms.push(t);
        }
        return forms;
      }),
    };
  });
  /** Where the span read is shaded in the lane, if it is drawn. */
  const laneAtBox = () => {
    const f = frame();
    const l = props.lane;
    const s = laneSpan();
    if (!f || !l || !s?.drawn) return undefined;
    const t = l.x[s.i] ?? 0;
    const x0 = Math.max(f.left, f.sx(t));
    return { x: x0, w: Math.max(0, Math.min(f.right, f.sx(t + l.step)) - x0) };
  };
  /** The spans' table: its time, then each reading. */
  const laneColumns = (): Column<number>[] => {
    const l = props.lane;
    if (!l) return [];
    return [
      { header: "Time", cell: (i: number) => l.time(l.x[i] ?? 0) },
      ...l.readings.map((r): Column<number> => ({ header: r.name, numeric: true, cell: r.text })),
    ];
  };
  const laneReading = () => {
    const l = props.lane;
    if (!l) return undefined;
    const s = l.pending === true ? undefined : laneSpan();
    // Pending, or no span holds the point: the line keeps its room, unseen, so nothing moves.
    if (!s) {
      return {
        hidden: true,
        time: laneForms().time[0] ?? "",
        values: l.readings.map((r) => ({ name: r.name, fill: r.fill, value: "no data" })),
      };
    }
    return {
      hidden: false,
      time: l.time(l.x[s.i] ?? 0),
      values: l.readings.map((r) => ({
        name: r.name,
        fill: r.fill,
        value: s.drawn ? r.text(s.i) : "no data",
      })),
    };
  };

  const valueText = () => {
    const i = index();
    const read = laneReading();
    const lane = read?.hidden === true ? undefined : read;
    return `${when(i)}: ${readings(i)
      .filter((r) => !(r.rare && r.empty))
      .map((r) => `${r.name} ${r.value}`)
      .join(", ")}${
      lane ? `; ${lane.time}: ${lane.values.map((v) => `${v.name} ${v.value}`).join(", ")}` : ""
    }`;
  };

  const summary = () =>
    props.summary ??
    [
      ...series().map((s) => describeSeries(s.name, props.x, s.values, s.format)),
      ...bands().map((b) => describeSeries(`${b.name}, upper`, props.x, b.hi, b.format)),
    ].join(" ");

  const download = () =>
    saveCsv(
      chartCsv(props.x, chartColumns(props)),
      csvFileName(props.label, network(), new Date()),
    );

  const pick = (e: PointerEvent) => {
    const f = frame();
    const el = e.currentTarget;
    if (!f || !(el instanceof Element)) return;
    const r = el.getBoundingClientRect();
    const px = e.clientX - r.left;
    const t = f.sx.invert(px);
    const i = f.slots ? nearestPx(f.slots, px) : nearestIndex(props.x, t);
    // With a lane the selection is a time; without, the point picked, as it always was.
    if (props.lane) setLaneAt(Math.min(Math.max(t, f.sx.domain[0]), f.sx.domain[1]));
    else if (i >= 0) setPicked(i);
    setHoverLayer(layerAt(f.stack, i, f.yl.scale.invert(e.clientY - r.top)));
  };
  const open = (i: number | undefined) => {
    const to = i === undefined ? undefined : props.href?.(i);
    if (to !== undefined) navigate(onNetwork(network(), to));
  };
  const down = (e: PointerEvent) => {
    press = { was: picked(), x: e.clientX };
    pick(e);
  };
  // A press that ends where it began, on the point already picked (by the hover a mouse brings,
  // or a finger's first tap), opens it: the first tap only reads it, so a tap never navigates.
  const up = (e: PointerEvent) => {
    const f = frame();
    const el = e.currentTarget;
    const p = press;
    press = undefined;
    if (!props.href || !f || !p || p.was === undefined || !(el instanceof Element)) return;
    const at = f.sx(props.x[p.was] ?? Number.NaN) + el.getBoundingClientRect().left;
    if (Math.abs(e.clientX - p.x) <= TAP_SLOP && Math.abs(e.clientX - at) <= TAP_SLOP) open(p.was);
  };
  const leave = (e: PointerEvent) => {
    // A finger lifts: keep its reading, as a tap shows it.
    if (e.pointerType === "touch") return;
    setPicked(undefined);
    setLaneAt(undefined);
    setHoverLayer(-1);
  };
  /**
   * With a lane, the keyboard steps through the points and the drawn spans' starts in time order,
   * so a span between two points is reached too; each step reads the point nearest it.
   */
  const laneKey = (e: KeyboardEvent, step: number | undefined) => {
    if (!props.lane) return false;
    const stops = laneStops();
    const at = lanePosition();
    let next: number | undefined;
    if (step !== undefined) next = at + step;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = stops.length - 1;
    const t = next === undefined ? undefined : stops[Math.max(0, Math.min(stops.length - 1, next))];
    if (t === undefined) return false;
    e.preventDefault();
    setLaneAt(t);
    return true;
  };
  const key = (e: KeyboardEvent) => {
    const n = props.x.length;
    const steps: Record<string, number> = {
      ArrowLeft: -1,
      ArrowDown: -1,
      ArrowRight: 1,
      ArrowUp: 1,
      PageDown: -10,
      PageUp: 10,
    };
    const step = steps[e.key];
    if (laneKey(e, step)) return;
    let next: number | undefined;
    if (step !== undefined) next = index() + step;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = n - 1;
    else if (e.key === "Enter") {
      open(index());
      return;
    } else if (e.key === "Escape") {
      setPicked(undefined);
      setLaneAt(undefined);
      return;
    }
    if (next === undefined) return;
    e.preventDefault();
    setPicked(Math.max(0, Math.min(n - 1, next)));
  };

  // Times that say UTC say it once, in the header, so a phone's column is two short lines.
  const utc = () => timestamps().some((_, i) => when(i).endsWith(" UTC"));
  // On a phone the time of day takes a line under the day, so the figures beside it fit; the day
  // breaks before its year only where even that is too wide (the widest fonts, at 320 px).
  const cellTime = (i: number) => {
    const [day = "", clock] = when(i).replace(/ UTC$/, "").split(", ");
    const cut = day.lastIndexOf(" ");
    return (
      <>
        <Show when={cut > 0} fallback={day}>
          <span class="chart__nowrap">{day.slice(0, cut)}</span>{" "}
          <span class="chart__nowrap">{day.slice(cut + 1)}</span>
        </Show>
        <Show when={clock}>
          {(c) => (
            <>
              {/* The comma goes where the time of day takes its own line. */}
              <span class="chart__when-comma">,</span>{" "}
              <span class="chart__nowrap chart__when-clock">{c()}</span>
            </>
          )}
        </Show>
      </>
    );
  };
  // DataTable asks for its columns in every row. Format only the figure each cell needs.
  const columns = createMemo((): Column<number>[] => {
    if (!figures() || props.table) return [];
    const header = (name: string, unit?: string) =>
      unit === undefined ? name : `${name}, ${unit}`;
    const scalar = (s: ChartNote, unit?: string): Column<number> => ({
      header: header(s.name, unit),
      numeric: true,
      cell: (i) => reading(s.values[i], s.format),
    });
    return [
      {
        header: utc() ? "Time, UTC" : "Time",
        cell: (i: number) => (
          <Show when={props.href?.(i)} fallback={cellTime(i)}>
            {(to) => <Link href={to()}>{cellTime(i)}</Link>}
          </Show>
        ),
      },
      ...bands().map((b) => {
        const column: Column<number> = {
          header: header(b.name, b.unit),
          numeric: true,
          cell: (i) => {
            const lo = b.lo[i];
            const hi = b.hi[i];
            if (typeof lo !== "number" || typeof hi !== "number") return "no data";
            // A range may break before its upper end on a phone, never inside a figure.
            return (
              <span class="chart__range">
                <span class="chart__nowrap">{`${b.format(lo)} to`}</span>{" "}
                <span class="chart__nowrap">{b.format(hi)}</span>
              </span>
            );
          },
        };
        if (b.narrow !== undefined) column.short = header(b.narrow, b.unit);
        return column;
      }),
      ...series().map((s) => scalar(s, s.unit)),
      ...notes().map((n) => scalar(n)),
      ...layers().map((l) => scalar({ name: l.name, values: l.values, format: layerFormat })),
    ];
  });

  return (
    <figure class="chart">
      <div class="chart__readout" aria-hidden="true">
        <span class="chart__when num">{when(index())}</span>
        <ul class="chart__values">
          <For keyed={false} each={readings(index())}>
            {(r, k) => (
              <li
                class={[
                  "chart__value",
                  {
                    "chart__value--on": r().layer >= 0 && r().layer === hoverLayer(),
                    "chart__value--empty": r().empty,
                    "chart__value--band": r().band,
                    "chart__value--rare": r().rare,
                  },
                ]}
              >
                <Show when={r().kind !== "note"}>
                  <span class={`chart__key chart__key--${r().kind}`} style={r().style} />
                </Show>
                <span class="chart__name">{r().short ?? r().name}</span>
                {/* Over the reading's widest figure, drawn unseen by CSS so it is in no text. */}
                <span
                  class="chart__figure num"
                  data-widest={reserve(widest()[k] ?? "")}
                  data-widest-signed={reserve(signs(widest()[k] ?? ""))}
                >
                  <span class="chart__now">
                    <Figure text={r().value} />
                  </span>
                </span>
              </li>
            )}
          </For>
          {/* A narrow chart names one fee band at a time: its line is held for it, saying how. */}
          <Show when={layers().some((l) => l.fee !== undefined)}>
            <li class="chart__value chart__hint">Tap a layer to name it</li>
          </Show>
        </ul>
        {/* Read from the memo, never a Show's accessor: the lane can go while a period changes. */}
        <Show when={laneReading() !== undefined}>
          <p
            class={[
              "chart__lane-readout",
              { "chart__lane--pending": laneReading()?.hidden === true },
            ]}
          >
            {/* Each field over all its forms, unseen: as wide as the widest, so no line is added. */}
            {/* A span's time is a phrase, free to wrap between its words like any time. */}
            <span class="chart__when chart__when--span">
              <Stacked forms={laneForms().time} now={laneReading()?.time ?? ""} />
            </span>
            <For each={laneReading()?.values ?? []}>
              {(v, k) => (
                <span class="chart__value">
                  <span class="chart__key chart__key--fee" style={{ "--fill": v.fill }} />
                  <span class="chart__name">{v.name}</span>
                  <span class="chart__figure num">
                    <Stacked forms={laneForms().values[k()] ?? []} now={v.value} />
                  </span>
                </span>
              )}
            </For>
          </p>
        </Show>
      </div>
      <div
        class={["chart__plot", { "chart__plot--links": props.href !== undefined }]}
        ref={box}
        style={{ "--h": `${frame()?.h ?? height()}px` }}
        tabindex="0"
        role="slider"
        aria-label={props.label}
        aria-describedby={`${id}-summary`}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, (props.lane ? laneStops() : props.x).length - 1)}
        aria-valuenow={props.lane ? lanePosition() : index()}
        aria-valuetext={valueText()}
        onKeyDown={key}
      >
        <Show when={frame()}>
          {(f) => (
            <svg
              class="chart__svg"
              width={f().w}
              height={f().h}
              viewBox={`0 0 ${f().w} ${f().h}`}
              aria-hidden="true"
              onPointerMove={pick}
              onPointerDown={down}
              onPointerUp={up}
              onPointerLeave={leave}
            >
              <defs>
                <pattern
                  id={`${id}-hatch`}
                  width="6"
                  height="6"
                  patternUnits="userSpaceOnUse"
                  patternTransform="rotate(45)"
                >
                  <line class="chart__hatch-line" x1="0" y1="0" x2="0" y2="6" />
                </pattern>
              </defs>
              <For each={f().yl.ticks}>
                {(t) => (
                  <g class="chart__tick">
                    <line
                      class="chart__grid"
                      x1={f().left}
                      x2={f().right}
                      y1={f().yl.scale(t)}
                      y2={f().yl.scale(t)}
                    />
                    <text
                      class="chart__label"
                      x={f().left - 10}
                      y={f().yl.scale(t)}
                      text-anchor="end"
                      dy="0.32em"
                    >
                      {props.left.format(t)}
                    </text>
                  </g>
                )}
              </For>
              <Show when={f().yr}>
                {(yr) => (
                  <For each={yr().ticks}>
                    {(t) => (
                      <text
                        class="chart__label chart__label--right"
                        x={f().right + 8}
                        y={yr().scale(t)}
                        dy="0.32em"
                      >
                        {props.right?.format(t)}
                      </text>
                    )}
                  </For>
                )}
              </Show>
              <For each={f().fee}>
                {(b) => (
                  <rect
                    class="chart__fee"
                    x={f().left - 5}
                    width="3"
                    y={b.y}
                    height={b.h}
                    style={{ fill: `var(--fee-${b.band})` }}
                  />
                )}
              </For>
              <For each={f().spans}>
                {(p) => (
                  <g class={`chart__span chart__span--${p.tone}`}>
                    <rect
                      x={p.x0}
                      y={MARGIN.top}
                      width={p.x1 - p.x0}
                      height={f().bottom - MARGIN.top}
                    />
                    <line x1={p.x0} x2={p.x0} y1={MARGIN.top} y2={f().bottom} />
                    <Show when={p.named}>
                      <text class="chart__label chart__span-label" x={p.x0 + 6} y={MARGIN.top + 12}>
                        {p.label}
                      </text>
                      <Show when={p.sub}>
                        {(sub) => (
                          <text
                            class="chart__label chart__span-label"
                            x={p.x0 + 6}
                            y={MARGIN.top + 26}
                          >
                            {sub()}
                          </text>
                        )}
                      </Show>
                    </Show>
                  </g>
                )}
              </For>
              <Show when={f().hatch}>
                {(hatch) => (
                  <g class="chart__nodata">
                    <rect
                      x={hatch().x}
                      y={MARGIN.top}
                      width={Math.max(0, hatch().w)}
                      height={f().bottom - MARGIN.top}
                      fill={`url(#${id}-hatch)`}
                    />
                    <Show when={hatch().w > 110}>
                      <text
                        class="chart__nodata-text"
                        x={hatch().x + hatch().w / 2}
                        y={(f().bottom + MARGIN.top) / 2}
                        text-anchor="middle"
                      >
                        No data stored
                      </text>
                    </Show>
                  </g>
                )}
              </Show>
              <For each={f().layers}>
                {(d, k) => (
                  <path
                    class={[
                      "chart__layer",
                      {
                        "chart__layer--fee": filled(layers()[k()]),
                        "chart__layer--on": hoverLayer() === k(),
                      },
                    ]}
                    d={d}
                    style={layerStyle(layers()[k()], k())}
                  />
                )}
              </For>
              <For each={f().bands}>
                {(d, k) => (
                  <path class={`chart__band chart__band--${bands()[k()]?.tone ?? 1}`} d={d} />
                )}
              </For>
              <For each={f().areas}>{(d) => <path class="chart__area" d={d} />}</For>
              <For each={f().columns}>
                {(paths) => (
                  <For each={paths}>
                    {(b) => (
                      <path
                        class="chart__column"
                        d={b.d}
                        style={{ fill: b.band === null ? NO_RATE : `var(--fee-${b.band})` }}
                      />
                    )}
                  </For>
                )}
              </For>
              <line
                class="chart__axis"
                x1={f().left}
                x2={f().right}
                y1={f().bottom}
                y2={f().bottom}
              />
              {/* On a dense plot a diamond must leave the next day's lone tick visible. */}
              <For each={f().partials}>
                {(p) => (
                  <path
                    class="chart__partial"
                    transform={`translate(${p.x} ${p.y}) scale(${f().partialScale} 1)`}
                    d="M0 -4l4 4-4 4-4-4Z"
                  />
                )}
              </For>
              <For each={f().lines}>
                {(d, k) => (
                  <path class={`chart__line chart__line--${series()[k()]?.tone ?? 1}`} d={d} />
                )}
              </For>
              <For each={f().marks}>
                {(points, k) => (
                  <For each={points}>
                    {(p) => (
                      <circle
                        class={`chart__mark chart__mark--${series()[k()]?.tone ?? 1}`}
                        cx={p.x}
                        cy={p.y}
                        r="2.5"
                      />
                    )}
                  </For>
                )}
              </For>
              <For each={f().over}>
                {(o) => (
                  <g class="chart__over">
                    <path
                      d={`M${o.x - 4} ${MARGIN.top + 5}L${o.x} ${MARGIN.top}L${o.x + 4} ${MARGIN.top + 5}Z`}
                    />
                    <Show when={o.label}>
                      {(text) => (
                        <text
                          class="chart__label chart__over-label"
                          x={o.end ? o.x - 7 : o.x + 7}
                          y={MARGIN.top + 6}
                          text-anchor={o.end ? "end" : "start"}
                        >
                          {text()}
                        </text>
                      )}
                    </Show>
                  </g>
                )}
              </For>
              <Show when={f().lane}>
                {(l) => (
                  <g
                    class={[
                      "chart__lane",
                      { "chart__lane--pending": props.lane?.pending === true },
                    ]}
                  >
                    <Show when={l().hatch}>
                      {(w) => (
                        <rect
                          x={f().left}
                          y={l().top}
                          width={w()}
                          height={l().bottom - l().top}
                          fill={`url(#${id}-hatch)`}
                        />
                      )}
                    </Show>
                    <Show when={laneAtBox()}>
                      <rect
                        class="chart__lane-at"
                        x={laneAtBox()?.x ?? 0}
                        y={l().top}
                        width={laneAtBox()?.w ?? 0}
                        height={l().bottom - l().top}
                      />
                    </Show>
                    <For each={l().bars}>
                      {(b) => (
                        <rect
                          class="chart__lane-bar"
                          x={b.x}
                          y={b.y}
                          width={b.w}
                          height={b.h}
                          style={{ fill: b.fill }}
                        />
                      )}
                    </For>
                    <line
                      class="chart__lane-zero"
                      x1={f().left}
                      x2={f().right}
                      y1={l().zero}
                      y2={l().zero}
                    />
                    <text class="chart__label" x={f().left - 10} y={l().zero - 8} text-anchor="end">
                      {props.lane?.labels[0]}
                    </text>
                    <text
                      class="chart__label"
                      x={f().left - 10}
                      y={l().zero + 8}
                      text-anchor="end"
                      dy="0.7em"
                    >
                      {props.lane?.labels[1]}
                    </text>
                  </g>
                )}
              </Show>
              <Show
                when={f().ends}
                fallback={
                  <For each={f().time.ticks}>
                    {(t) => (
                      <text
                        class="chart__label"
                        x={f().sx(t)}
                        y={f().axis + 18}
                        text-anchor="middle"
                      >
                        {f().time.label(t)}
                      </text>
                    )}
                  </For>
                }
              >
                {(ends) => (
                  <>
                    <text
                      class="chart__label"
                      x={f().under > 0 ? 0 : f().left}
                      y={f().under > 0 ? f().axis + 1.2 * f().under : f().axis + 18}
                      text-anchor="start"
                    >
                      {ends()[0]}
                    </text>
                    <text
                      class="chart__label"
                      x={f().under > 0 ? f().w : f().right}
                      y={f().under > 0 ? f().axis + 2.2 * f().under : f().axis + 18}
                      text-anchor="end"
                    >
                      {ends()[1]}
                    </text>
                  </>
                )}
              </Show>
              <Show when={props.x[index()] !== undefined}>
                <g class="chart__cursor">
                  <line
                    x1={pointPx(f().slots, props.x, f().sx, index())}
                    x2={pointPx(f().slots, props.x, f().sx, index())}
                    y1={MARGIN.top}
                    y2={
                      props.lane?.pending === true ? f().bottom : (f().lane?.bottom ?? f().bottom)
                    }
                  />
                  <For each={series()}>
                    {(s) => (
                      <Show when={typeof s.values[index()] === "number" && !partialAt(s, index())}>
                        <circle
                          class={`chart__dot chart__dot--${s.tone ?? 1}`}
                          cx={pointPx(f().slots, props.x, f().sx, index())}
                          cy={Math.max(MARGIN.top, f().yOf(s)(s.values[index()] ?? 0))}
                          r="3.5"
                        />
                      </Show>
                    )}
                  </For>
                </g>
              </Show>
            </svg>
          )}
        </Show>
      </div>
      <figcaption class="chart__caption">
        <p id={`${id}-summary`} class="visually-hidden">
          {summary()}
        </p>
        {/* Floated to the end of the figures' line, so the chart is no taller for it. */}
        <Show when={props.x.length > 0}>
          <button
            type="button"
            class="chart__csv"
            aria-label={`Download CSV: ${props.label}`}
            onClick={download}
          >
            Download CSV
          </button>
        </Show>
        <details class="chart__figures" onToggle={(e) => setFigures(e.currentTarget.open)}>
          <summary>Show the figures</summary>
          <Show when={figures()}>
            {/* It scrolls, so it takes focus: the keyboard can scroll it too. */}
            <div
              class="chart__table"
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region must take focus to be scrolled by keyboard
              tabindex="0"
              role="region"
              aria-label={`${props.label}, figures`}
            >
              <Show
                when={props.table}
                fallback={
                  <DataTable
                    caption={props.label}
                    columns={columns()}
                    rows={Array.from(
                      { length: timestamps().length },
                      (_, i) => timestamps().length - 1 - i,
                    )}
                    {...(props.href ? { rowHref: props.href } : {})}
                  />
                }
              >
                {(t) => t()()}
              </Show>
              <Show when={props.lane !== undefined && props.lane.pending !== true}>
                <DataTable
                  caption={props.lane?.caption ?? ""}
                  columns={laneColumns()}
                  rows={sorted(laneSpans(), (a, b) => b - a)}
                />
              </Show>
            </div>
          </Show>
        </details>
      </figcaption>
    </figure>
  );
}

/** `now` over every one of `forms`, unseen, in one grid cell: as wide as the widest rendered. */
function Stacked(props: { forms: readonly string[]; now: string }) {
  return (
    <span class="chart__stack">
      <For each={props.forms}>
        {(f) => (
          <span class="chart__stack-form" aria-hidden="true">
            {f}
          </span>
        )}
      </For>
      <span class="chart__stack-now">{props.now}</span>
    </span>
  );
}

/** The fee scale along a fee-rate axis: one strip per band, where the axis shows it. */
function feeStrip(sy: Scale): { band: number; y: number; h: number }[] {
  const [lo, hi] = sy.domain;
  return FEE_KEY_BOUNDS.flatMap((from, k) => {
    const a = Math.max(k === 0 ? lo : from, lo);
    const b = Math.min(FEE_KEY_BOUNDS[k + 1] ?? hi, hi);
    if (b <= a) return [];
    const y = sy(b);
    return [{ band: k + 1, y, h: sy(a) - y }];
  });
}

/**
 * A reading's figure, free to break after its point where the readout is too narrow for it whole
 * (an exact amount at a phone's largest text size): never inside a group of its digits.
 */
function Figure(props: { text: string }) {
  const at = () => props.text.indexOf(".");
  return (
    <Show when={at() >= 0} fallback={props.text}>
      {props.text.slice(0, at() + 1)}
      <wbr />
      {props.text.slice(at() + 1)}
    </Show>
  );
}

/** A column with no fee rate: pale, so it never reads as the lowest band's grey. */
const NO_RATE = "color-mix(in oklab, var(--color-text-muted) 30%, transparent)";

/** A column's fill: its fee band's colour, or pale with none. */
const columnStyle = (band: number | null | undefined) => ({
  "--fill": typeof band === "number" ? `var(--fee-${band})` : NO_RATE,
});
