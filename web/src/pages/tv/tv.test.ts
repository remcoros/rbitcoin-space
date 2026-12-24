import { describe, expect, it } from "vitest";
import { seriesOf } from "../mempool/history";
import { history, point, T0 } from "../mempool/testdata";
import {
  ageOf,
  agoLabel,
  arriving,
  blocksWorth,
  chartFloor,
  chartFrame,
  chartNote,
  chartTitle,
  clockText,
  lateness,
  lateNote,
  STALE_AFTER,
  floorNote,
  mirrored,
  sinceText,
  subsidyText,
  VIEW,
} from "./tv";

/** A slab of 26 MvB at 0.12 to 0.15 sat/vB, with a little above it. */
const SLAB = [0, 26_000_000, 2_000_000, 500_000, 0, 0, 0, 0, 0, 0, 0, 0];
/** The same everywhere: no slab to cut. */
const EVEN = [0, 0, 0, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 0];

describe("the mirrored time axis", () => {
  const sx = mirrored(T0, T0 + 7200, 0, VIEW);
  it("puts now at the left edge and the oldest moment at the right", () => {
    expect(sx(T0 + 7200)).toBe(0);
    expect(sx(T0)).toBe(VIEW);
    expect(sx(T0 + 5400)).toBe(VIEW / 4);
  });
  it("runs the past to the right", () => {
    expect(sx(T0 + 60)).toBeGreaterThan(sx(T0 + 120));
  });
});

describe("where the chart starts", () => {
  it("leaves out the cheap slab the mempool page's filter offers, and says how much", () => {
    const h = history({ points: [point(T0, { bands: SLAB })] });
    const f = chartFloor(seriesOf(h));
    expect(f.band).toBe(2);
    expect(f.from).toBe(0.15);
    expect(f.hidden).toBe(26_000_000);
    expect(floorNote(f)).toBe("26.00 MvB below 0.15 sat/vB not drawn");
    expect(chartTitle(f)).toBe("Mempool, from 0.15 sat/vB up, back 2 hours");
  });
  it("draws everything when there is nothing sensible to cut", () => {
    const f = chartFloor(seriesOf(history({ points: [point(T0, { bands: EVEN })] })));
    expect(f).toStrictEqual({ band: 0, from: undefined, hidden: 0 });
    expect(floorNote(f)).toBeUndefined();
    expect(chartTitle(f)).toBe("Mempool, back 2 hours");
  });
  it("draws everything with no points", () => {
    expect(chartFloor(seriesOf(history({ points: [] }))).band).toBe(0);
  });
  it("counts an old point's unsplit layer among what is left out", () => {
    // Ten bands: all under 0.2 in the first.
    const bands = [27_000_000, 500_000, 500_000, 0, 0, 0, 0, 0, 0, 0];
    const f = chartFloor(seriesOf(history({ points: [point(T0, { bands })] })));
    expect(f.from).toBe(0.2);
    expect(f.hidden).toBe(27_000_000);
  });
});

describe("the time since the last block", () => {
  it("ticks in seconds", () => {
    expect(sinceText(T0, T0 + 252)).toBe("4 min 12 s");
    expect(sinceText(T0, T0 + 253)).toBe("4 min 13 s");
    expect(sinceText(T0, T0 + 45)).toBe("45 s");
    expect(sinceText(T0, T0 + 3900)).toBe("1 h 5 min");
  });
  it("reads just now at first, and for a block timed in the future", () => {
    expect(sinceText(T0, T0 + 3)).toBe("just now");
    expect(sinceText(T0 + 120, T0)).toBe("just now");
    expect(sinceText(Number.NaN, T0)).toBe("just now");
  });
});

describe("what stands in the chart's place", () => {
  const state = { off: false, noStore: false, failed: false };
  it("draws two points or more", () => {
    const h = history({ points: [point(T0), point(T0 + 60)] });
    expect(chartNote({ ...state, history: h })).toBeUndefined();
  });
  it("says why there is nothing to draw, never drawing zeros", () => {
    expect(chartNote({ ...state, off: true, history: undefined })).toMatch(/does not track/);
    expect(chartNote({ ...state, noStore: true, failed: true, history: undefined })).toMatch(
      /keeps no mempool history/,
    );
    expect(chartNote({ ...state, failed: true, history: undefined })).toMatch(
      /could not be loaded/,
    );
    expect(chartNote({ ...state, history: history({ first: null, points: [] }) })).toMatch(
      /^Nothing recorded yet/,
    );
    expect(chartNote({ ...state, history: history({ first: T0 + 7140 }) })).toMatch(
      /^One minute recorded/,
    );
    expect(chartNote({ ...state, history: history({ first: T0 - 86_400 }) })).toBe(
      "Too little recorded in the last 2 hours to draw.",
    );
  });
  it("shows nothing while the first answer is on its way", () => {
    expect(chartNote({ ...state, history: undefined })).toBe("");
  });
});

describe("the chart's frame", () => {
  const points = [
    point(T0 + 3600, { bands: SLAB, mined_count: 0 }),
    point(T0 + 3660, { bands: SLAB, mined_count: 3000 }),
    point(T0 + 7200, { bands: SLAB, mined_count: 0 }),
  ];
  const h = history({ first: T0 + 3600, points });
  const s = seriesOf(h);
  const f = chartFrame(h, s, chartFloor(s).band);
  it("draws the layers from the floor up", () => {
    expect(f.layers.map((l) => l.band)).toStrictEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
  it("marks a block's minute, now at the left", () => {
    expect(f.blocks).toHaveLength(1);
    expect(f.blocks[0]).toBeCloseTo(VIEW * (3540 / 7200));
    expect(f.times[0]).toStrictEqual({ x: 0, label: "now", anchor: "start" });
    expect(f.times.at(-1)).toStrictEqual({ x: VIEW, label: "2 h ago", anchor: "end" });
    expect(f.times.map((t) => t.label)).toStrictEqual([
      "now",
      "30 min ago",
      "1 h ago",
      "1 h 30 min ago",
      "2 h ago",
    ]);
  });
  it("puts the window's named end at the far edge when the window falls a step short", () => {
    const short = history({ from: T0 + 57, first: T0 + 3600, points });
    const g = chartFrame(short, seriesOf(short), 0);
    expect(g.times.at(-1)).toStrictEqual({ x: VIEW, label: "2 h ago", anchor: "end" });
    expect(g.times.at(-2)?.anchor).toBe("middle");
  });
  it("says a record that is not current is old, never now", () => {
    expect(lateness(h, T0 + 7200 + 119)).toBe(0);
    expect(lateness(h, T0 + 7200 + STALE_AFTER)).toBe(0);
    expect(lateness(h, T0 + 7200 + 14 * 60 + 20)).toBe(14 * 60);
    expect(lateNote(0)).toBeUndefined();
    expect(lateNote(14 * 60)).toBe("Last recorded 14 min ago, not current.");
    // An answer kept through failures: the record and the axis are both 14 minutes behind.
    const at = T0 + 7200 + 14 * 60 + 20;
    const old = chartFrame(h, s, chartFloor(s).band, lateness(h, at), ageOf(h.to, at));
    expect(old.latest?.label).toBe("14 min ago");
    expect(old.times[0]?.label).toBe("14 min ago");
    expect(old.times[1]?.label).toBe("44 min ago");
    // A fresh answer from a server that stopped recording: the axis is now, the newest total old.
    const late = 29 * 60;
    const stopped = history({ from: T0 + late, to: T0 + 7200 + late, first: T0 + 3600, points });
    const g = chartFrame(stopped, seriesOf(stopped), 0, lateness(stopped, stopped.to + 10), 0);
    expect(ageOf(stopped.to, stopped.to + 10)).toBe(0);
    expect(g.latest?.label).toBe("29 min ago");
    expect(g.times[0]?.label).toBe("now");
    expect(g.times[1]?.label).toBe("30 min ago");
    expect(f.latest?.label).toBe("now");
  });
  it("labels the newest total and hatches the stretch before the record began", () => {
    expect(f.latest?.total).toBe(2_500_000);
    expect(f.unrecorded).toStrictEqual({ x0: VIEW / 2, x1: VIEW });
  });
});

describe("the figures", () => {
  it("means the arrival rate over the last ten minutes, by samples", () => {
    const h = history({
      points: [
        point(T0, { in_vsize: 600_000 }),
        point(T0 + 6660, { in_vsize: 60_000, samples: 1 }),
        point(T0 + 7200, { in_vsize: 120_000, samples: 3 }),
      ],
    });
    // (60 000 × 1 + 120 000 × 3) / 4 a minute.
    expect(arriving(h, T0 + 7260)).toBe(1750);
    expect(arriving(history({ points: [] }), T0)).toBeUndefined();
    // The sampler stalled: an old rate is not what is arriving now.
    expect(arriving(h, T0 + 7200 + STALE_AFTER + 1)).toBeUndefined();
  });
  it("counts blocks' worth up", () => {
    expect(blocksWorth(0)).toBe("nothing waiting");
    expect(blocksWorth(400_000)).toBe("≈ 1 block's worth");
    expect(blocksWorth(31_770_000)).toBe("≈ 32 blocks' worth");
  });
  it("says the axis back from now", () => {
    expect(agoLabel(0)).toBe("now");
    expect(agoLabel(1800)).toBe("30 min ago");
    expect(agoLabel(5400)).toBe("1 h 30 min ago");
  });
  it("writes a subsidy exactly, without trailing zeros", () => {
    expect(subsidyText(312_500_000)).toBe("3.125");
    expect(subsidyText(156_250_000)).toBe("1.5625");
    expect(subsidyText(5_000_000_000)).toBe("50");
    expect(subsidyText(1)).toBe("0.00000001");
    expect(subsidyText(0)).toBe("0");
  });
  it("shows the clock to the minute", () => {
    expect(clockText(new Date(2026, 11, 2, 9, 5))).toBe("09:05");
  });
});
