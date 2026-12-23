import { describe, expect, it } from "vitest";
import {
  barsSummary,
  drawable,
  groupBars,
  isDifficultyBlocks,
  offScaleText,
  retryDelay,
} from "./difficulty-bars";

describe("groupBars", () => {
  it("averages each group of blocks, and leaves the groups to come empty", () => {
    const bars = groupBars([600, 300, 900, 1200, 0], 2, 2016);
    expect(bars).toHaveLength(1008);
    expect(bars.slice(0, 4)).toStrictEqual([
      { average: 450, mined: 2 },
      { average: 1050, mined: 2 },
      // A group part mined: the average of what is there.
      { average: 0, mined: 1 },
      { average: undefined, mined: 0 },
    ]);
  });

  it("skips the chain's first two blocks, which have no interval, and keeps a negative one", () => {
    const bars = groupBars([null, null, 700, -100, 400], 12, 2016);
    expect(bars).toHaveLength(168);
    expect(bars[0]).toStrictEqual({ average: 1000 / 3, mined: 5 });
    expect(groupBars([null], 12, 2016)[0]).toStrictEqual({ average: undefined, mined: 1 });
    expect(groupBars([null, null], 12, 2016)[0]).toStrictEqual({ average: undefined, mined: 2 });
  });
});

describe("barsSummary", () => {
  it("counts the bars drawn and how many beat ten minutes", () => {
    expect(barsSummary(groupBars([540, 660, 600], 1, 2016), 1, 600)).toBe(
      "Average time between blocks this period, 1 blocks to a bar: 3 bars so far, 1 faster than 10 minutes.",
    );
    expect(barsSummary(groupBars([540], 12, 2016), 12, 600)).toContain("1 bar so far");
  });
  it("measures Shrincsnet's bars against its 150 seconds", () => {
    const bars = groupBars([140, 160, 600], 1, 8064);
    expect(bars).toHaveLength(8064);
    expect(barsSummary(bars, 1, 150)).toBe(
      "Average time between blocks this period, 1 blocks to a bar: 3 bars so far, 1 faster than 2.5 minutes. One group averaged 10 min, off the scale.",
    );
  });
});

describe("offScaleText", () => {
  it("never reads as the scale's own top when it rounds to it", () => {
    expect(
      offScaleText(
        groupBars(
          Array.from({ length: 24 }, () => 1_201),
          24,
          2016,
        ),
        600,
      ),
    ).toBe("One group averaged just over 20 min, off the scale.");
  });
  it("names what reaches past the 20-minute top in words, and nothing else", () => {
    expect(offScaleText(groupBars([600, 1200], 1, 2016), 600)).toBeUndefined();
    expect(offScaleText(groupBars([3_600, 600], 1, 2016), 600)).toBe(
      "One group averaged 60 min, off the scale.",
    );
    expect(offScaleText(groupBars([1_500, 3_480, 600], 1, 2016), 600)).toBe(
      "2 groups off the scale, the longest averaging 58 min.",
    );
  });
});

describe("isDifficultyBlocks", () => {
  it("reads the route's shape and refuses anything else", () => {
    expect(isDifficultyBlocks({ start: 2016, intervals: [null, 600, -5] }, 2016)).toBe(true);
    expect(isDifficultyBlocks({ start: 2016, intervals: ["600"] }, 2016)).toBe(false);
    expect(isDifficultyBlocks({ intervals: [] }, 2016)).toBe(false);
    const over = { start: 0, intervals: Array.from({ length: 2017 }, () => 1) };
    expect(isDifficultyBlocks(over, 2016)).toBe(false);
    // Shrincsnet's period is four times as long.
    expect(isDifficultyBlocks(over, 8064)).toBe(true);
  });
});

describe("drawable", () => {
  const blocks = { start: 0, intervals: [600] };
  it("gives the times only beside an answer of the very hash they were accepted for", () => {
    const tip = "ab".repeat(32);
    expect(drawable({ hash: tip, blocks }, tip)).toBe(blocks);
    // The same height on another branch, or a rollback's older tip.
    expect(drawable({ hash: "cd".repeat(32), blocks }, tip)).toBeUndefined();
    // Nothing accepted yet, or an answer of unknown tip.
    expect(drawable(undefined, tip)).toBeUndefined();
    expect(drawable({ hash: tip, blocks }, undefined)).toBeUndefined();
  });
});

describe("retryDelay", () => {
  it("asks four times quickly, then slowly for about ten minutes, then gives up", () => {
    const delays = Array.from({ length: 16 }, (_, i) => retryDelay(i + 1));
    expect(delays.slice(0, 4)).toStrictEqual([1_500, 1_500, 1_500, 1_500]);
    expect(delays[4]).toBe(30_000);
    expect(delays.slice(5, 14)).toStrictEqual(Array.from({ length: 9 }, () => 60_000));
    expect(delays[14]).toBeUndefined();
    expect(delays.slice(0, 14).reduce((a, b) => (a ?? 0) + (b ?? 0), 0)).toBe(576_000);
  });
});
