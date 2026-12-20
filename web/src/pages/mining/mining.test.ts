import { describe, expect, it } from "vitest";
import type { Outcome, Pair } from "./data";
import {
  type Adjustment,
  adjustmentPercent,
  axisCap,
  type BlockPool,
  byTime,
  coverageNote,
  difficultyPeriods,
  feeState,
  fillWeeks,
  hashrateInterval,
  hashrateSeries,
  healthCoverage,
  healthSeries,
  isAdjustments,
  isBlockPools,
  isPredictions,
  isPoolStats,
  isRanking,
  MAX_WEAVE_ROWS,
  weaveMaxRows,
  networkHashrate,
  networkNote,
  OTHER_POOLS,
  parsePeriod,
  periodBlocks,
  periodDomain,
  poolLayers,
  type Ranking,
  rewardFigures,
  safeLink,
  sharesOverTime,
  thin,
  trimmedTop,
  weaveRow,
  weaveRows,
} from "./mining";

const DAY = 86_400;

describe("periods", () => {
  it("reads the period from the address, with a week by default", () => {
    expect(parsePeriod("1m").id).toBe("1m");
    expect(parsePeriod(["1y"]).id).toBe("1y");
    expect(parsePeriod("10y").id).toBe("1w");
    expect(parsePeriod(undefined).id).toBe("1w");
  });
  it("shows at least a week of hashrate, and shares only by the month or longer", () => {
    expect(hashrateInterval(parsePeriod("24h"))).toBe("1w");
    expect(hashrateInterval(parsePeriod("1y"))).toBe("1y");
    expect(sharesOverTime(parsePeriod("1w"))).toBe(false);
    expect(sharesOverTime(parsePeriod("1m"))).toBe(true);
  });
  it("draws the whole period, or the data's extent for all time", () => {
    const now = 100 * DAY;
    expect(periodDomain(parsePeriod("1m"), [90 * DAY, 99 * DAY], now)).toStrictEqual([
      70 * DAY,
      now,
    ]);
    expect(periodDomain(parsePeriod("all"), [1, 2], now)).toBeUndefined();
    expect(periodDomain(parsePeriod("1m"), [], now)).toBeUndefined();
  });
});

describe("hashrate and difficulty", () => {
  it("gives each point the difficulty in force, and the one before the first retarget", () => {
    const s = hashrateSeries({
      hashrates: [
        { timestamp: 30, avgHashrate: 3 },
        { timestamp: 10, avgHashrate: 1 },
        { timestamp: 20, avgHashrate: 2 },
      ],
      difficulty: [{ time: 15, height: 2016, difficulty: 110, adjustment: 1.1 }],
      currentHashrate: 3,
      currentDifficulty: 110,
    });
    expect(s.x).toStrictEqual([10, 20, 30]);
    expect(s.hashrate).toStrictEqual([1, 2, 3]);
    expect(s.difficulty[0]).toBeCloseTo(100);
    expect(s.difficulty.slice(1)).toStrictEqual([110, 110]);
  });
  it("uses the current difficulty when no retarget falls in the period", () => {
    const s = hashrateSeries({
      hashrates: [{ timestamp: 10, avgHashrate: 1 }],
      difficulty: [],
      currentHashrate: 1,
      currentDifficulty: 148,
    });
    expect(s.difficulty).toStrictEqual([148]);
  });
});

describe("pool layers", () => {
  const week = (timestamp: number, poolName: string, share: number) => ({
    timestamp,
    poolName,
    share,
    avgHashrate: 0,
  });
  it("stacks the coloured pools, biggest at the bottom, and every other pool as one layer", () => {
    const weeks = [
      week(2, "AntPool", 0.5),
      week(2, "Luxor", 0.3),
      week(2, "Unknown", 0.1),
      week(2, "F2Pool", 0.1),
      week(1, "AntPool", 0.4),
      week(1, "F2Pool", 0.6),
    ];
    const { x, layers } = poolLayers(weeks);
    expect(x).toStrictEqual([1, 2]);
    expect(layers.map((l) => l.name)).toStrictEqual(["AntPool", "F2Pool", "Luxor", OTHER_POOLS]);
    expect(layers[0]?.values).toStrictEqual([0.4, 0.5]);
    expect(layers[3]?.values[1]).toBeCloseTo(0.1);
    // A pool's colour is its own, whatever its rank: AntPool is 2, F2Pool 3, Luxor 7, everywhere.
    expect(layers.map((l) => l.pool)).toStrictEqual([2, 3, 7, 0]);
  });
  it("picks and orders the pools by the table's blocks, not by summed weekly shares", () => {
    // Five pools at 17% both weeks; MARA 12% of a 1,000-block week and 1% of a 100-block one,
    // Luxor 3% and 14%: MARA has 121 blocks to Luxor's 44, so MARA is drawn, not Luxor.
    const five = ["Foundry USA", "AntPool", "F2Pool", "ViaBTC", "SpiderPool"];
    const weeks = [1, 2].flatMap((t) => five.map((name) => week(t, name, 0.17)));
    weeks.push(
      week(1, "MARA Pool", 0.12),
      week(1, "Luxor", 0.03),
      week(2, "MARA Pool", 0.01),
      week(2, "Luxor", 0.14),
    );
    const table = [...five, "MARA Pool", "Luxor"];
    expect(poolLayers(weeks, table).layers.map((l) => l.name)).toStrictEqual([
      ...five,
      "MARA Pool",
      OTHER_POOLS,
    ]);
    // Without the table, the weekly sums are all there is.
    expect(poolLayers(weeks).layers.map((l) => l.name)).toContain("Luxor");
  });

  it("keeps the rest when the table names a pool the weeks do not hold", () => {
    // Foundry mined only in the period's opening part-week, which the weekly answer leaves out.
    const weeks = [week(1, "AntPool", 0.8), week(1, "Unknown", 0.2)];
    const { layers } = poolLayers(weeks, ["Foundry USA", "AntPool", "Unknown"]);
    expect(layers.map((l) => [l.name, l.values[0]])).toStrictEqual([
      ["Foundry USA", 0],
      ["AntPool", 0.8],
      [OTHER_POOLS, 0.2],
    ]);
  });

  it("draws only the period's six largest coloured pools, so it agrees with the table", () => {
    const names = ["Luxor", "Foundry USA", "Ocean.xyz", "AntPool", "SecPool", "F2Pool", "ViaBTC"];
    const weeks = names.map((name, i) => week(1, name, (10 - i) / 100));
    const { layers } = poolLayers(weeks);
    expect(layers.map((l) => l.name)).toStrictEqual([...names.slice(0, 6), OTHER_POOLS]);
    expect(layers.at(-1)?.values[0]).toBeCloseTo(0.04);
  });
  it("leaves out the grey layer when every pool has a colour", () => {
    const { layers } = poolLayers([week(1, "ViaBTC", 0.7), week(1, "Foundry USA", 0.3)]);
    expect(layers.map((l) => [l.name, l.pool])).toStrictEqual([
      ["ViaBTC", 4],
      ["Foundry USA", 1],
    ]);
  });
});

describe("figures", () => {
  const ranking: Ranking = {
    pools: [],
    blockCount: 10,
    lastEstimatedHashrate: 1,
    lastEstimatedHashrate3d: 2,
    lastEstimatedHashrate1w: 3,
  };
  it("takes the network's hashrate over the same stretch as the shares", () => {
    expect(networkHashrate(parsePeriod("24h"), ranking, undefined)).toBe(1);
    expect(networkHashrate(parsePeriod("1w"), ranking, undefined)).toBe(3);
    const h = {
      hashrates: [
        { timestamp: 1, avgHashrate: 4 },
        { timestamp: 2, avgHashrate: 6 },
      ],
      difficulty: [],
      currentHashrate: 6,
      currentDifficulty: 1,
    };
    expect(networkHashrate(parsePeriod("1y"), ranking, h)).toBe(5);
  });
  it("splits a reward into subsidy and fees", () => {
    expect(
      rewardFigures({
        startBlock: 1,
        endBlock: 4,
        totalReward: "1250001000",
        totalFee: "1000",
        totalTx: "40",
      }),
    ).toStrictEqual({
      blocks: 4,
      reward: 1_250_001_000,
      fees: 1000,
      subsidy: 1_250_000_000,
      txs: 40,
      feeShare: 1000 / 1_250_001_000,
      perBlock: 312_500_250,
    });
  });
});

describe("coverage", () => {
  const year = parsePeriod("1y");
  it("says nothing when the data covers the period", () => {
    expect(coverageNote(undefined, year)).toBeUndefined();
    expect(coverageNote({ complete: true, fromHeight: 0, fromTime: 0 }, year)).toBeUndefined();
  });
  it("says where the data starts when it does not", () => {
    const text = coverageNote(
      { complete: false, fromHeight: 968_000, fromTime: Date.UTC(2026, 8, 22) / 1000 },
      year,
    );
    expect(text).toBe("Data from 22 Sep 2026 onward.");
  });
  it("says when nothing is stored", () => {
    expect(
      coverageNote({ complete: false, fromHeight: undefined, fromTime: undefined }, year),
    ).toBe("No blocks are stored for the last year yet.");
  });
});

describe("networks", () => {
  it("explains each test network and leaves mainnet alone", () => {
    expect(networkNote("mainnet")).toBeUndefined();
    expect(networkNote("signet")).toContain("signers");
    expect(networkNote("testnet4")).toContain("minimum difficulty");
    // Testnet 5 has no minimum-difficulty exception: no note.
    expect(networkNote("testnet5")).toBeUndefined();
    expect(networkNote("shrincsnet")).toContain("signers");
    expect(networkNote("regtest")).toContain("no pools");
  });
});

describe("data-derived links", () => {
  it("allows plain http and https only", () => {
    expect(safeLink("https://www.foundrydigital.com/")).toStrictEqual({
      href: "https://www.foundrydigital.com/",
      host: "foundrydigital.com",
    });
    // oxlint-disable-next-line no-script-url -- hostile data the check must refuse
    expect(safeLink("javascript:alert(1)")).toBeUndefined();
    expect(safeLink("data:text/html,<b>x</b>")).toBeUndefined();
    expect(safeLink("https://user:pass@example.com")).toBeUndefined();
    expect(safeLink("not a url")).toBeUndefined();
    expect(safeLink("")).toBeUndefined();
  });
});

describe("reply checks", () => {
  it("accepts the ranking's shape and refuses others", () => {
    expect(
      isRanking({
        pools: [
          {
            poolId: 0,
            name: "Unknown",
            link: "",
            blockCount: 1,
            rank: 1,
            emptyBlocks: 0,
            slug: "unknown",
          },
        ],
        blockCount: 1,
        lastEstimatedHashrate: null,
        lastEstimatedHashrate3d: null,
        lastEstimatedHashrate1w: null,
      }),
    ).toBe(true);
    expect(isRanking({ pools: [{ name: 1 }], blockCount: 1 })).toBe(false);
    expect(isRanking(null)).toBe(false);
  });
  it("refuses a pool whose totals are not whole numbers", () => {
    const stats = {
      pool: { id: 1, name: "A", link: "", addresses: [], regexes: [], slug: "a" },
      blockCount: { all: 1, "24h": 1, "1w": 1 },
      blockShare: { all: 1, "24h": 1, "1w": 1 },
      estimatedHashrate: null,
      totalReward: "625000000",
    };
    expect(isPoolStats(stats)).toBe(true);
    expect(isPoolStats({ ...stats, totalReward: "1e9" })).toBe(false);
  });
});

describe("ordering and gaps", () => {
  it("orders block points by time, which can run backwards across heights", () => {
    const pts = [
      { avgHeight: 1, timestamp: 100 },
      { avgHeight: 2, timestamp: 300 },
      { avgHeight: 3, timestamp: 200 },
    ];
    expect(byTime(pts)?.map((p) => p.avgHeight)).toStrictEqual([1, 3, 2]);
    expect(byTime(undefined)).toBeUndefined();
  });
  it("fills a pool's weeks without a block as zero, inventing none outside its stored weeks", () => {
    const W = 7 * DAY;
    const week = (timestamp: number, share: number) => ({
      timestamp,
      share,
      avgHashrate: share * 1e21,
      poolName: "A",
    });
    const filled = fillWeeks([week(3 * W, 0.2), week(W, 0.3)]);
    expect(filled.map((w) => [w.timestamp, w.share])).toStrictEqual([
      [W, 0.3],
      [2 * W, 0],
      [3 * W, 0.2],
    ]);
    expect(fillWeeks([])).toStrictEqual([]);
  });
});

describe("difficulty adjustments and block health", () => {
  it("reads the routes' tuples and nothing else", () => {
    expect(isAdjustments([[1_793_301_298, 973_728, 1.48e14, 1.05539]])).toBe(true);
    expect(isAdjustments([[1, 2, 3]])).toBe(false);
    expect(isAdjustments([[1, 2, 3, "1.05"]])).toBe(false);
    expect(isPredictions([[1_794_482_500, 975_542, 100]])).toBe(true);
    expect(isPredictions([[1, 2, null]])).toBe(false);
    expect(isPredictions({})).toBe(false);
    expect(adjustmentPercent(1.05539)).toBeCloseTo(5.539, 9);
    expect(adjustmentPercent(0.98688)).toBeCloseTo(-1.312, 9);
  });

  it("draws a block per point, with a gap wherever a block between two has no audit", () => {
    const h = healthSeries([
      [1_000, 100, 99.5],
      [1_600, 101, 97],
      // 102 was not audited; 103 was stamped before 101.
      [1_500, 103, 100],
      [2_000, 104, 60],
    ]);
    expect(h.per).toBe(1);
    expect(h.count).toBe(4);
    expect(h.first).toBe(1_000);
    expect(h.rate).toStrictEqual([99.5, 97, null, 100, 60]);
    expect(h.height).toStrictEqual([100, 101, null, 103, 104]);
    // Times ascend: the block stamped early is drawn at the time of the one before it.
    expect(h.x).toStrictEqual([1_000, 1_600, 1_600, 1_600, 2_000]);
  });

  it("past its limit, a point is the lowest block of a run, and opens that one", () => {
    const points = Array.from(
      { length: 10 },
      (_, i) => [i * 600, 200 + i, i === 3 ? 40 : 99] as const,
    );
    const h = healthSeries(points, 5);
    expect(h.per).toBe(2);
    expect(h.rate).toStrictEqual([99, 40, 99, 99, 99]);
    expect(h.height).toStrictEqual([200, 203, 204, 206, 208]);
    expect(h.audited).toStrictEqual([2, 2, 2, 2, 2]);
    expect(healthSeries([]).x).toStrictEqual([]);
    // A block without an audit inside a run still breaks the line, after that run.
    const holed = healthSeries(
      Array.from({ length: 1002 }, (_, k) => [k * 600, k, 99] as const).filter(
        ([, k]) => k !== 501,
      ),
    );
    expect(holed.per).toBe(2);
    const gap = holed.rate.indexOf(null);
    expect(holed.height[gap - 1]).toBe(500);
    expect(holed.audited[gap - 1]).toBe(1);
    expect(holed.rate.filter((r) => r === null)).toHaveLength(1);
  });

  it("finds the first audit in a record longer than a call takes arguments", () => {
    const many = Array.from({ length: 200_000 }, (_, i) => [1_000 + i, i, 100] as const);
    expect(healthSeries(many).first).toBe(1_000);
  });

  it("says what share of the period's blocks have an audit, and from when", () => {
    const now = Date.UTC(2026, 10, 13) / 1000;
    const h = healthSeries([[Date.UTC(2026, 10, 12, 11, 14) / 1000, 975_542, 100]]);
    expect(healthCoverage(h, 1_008, now)).toBe("Under 1% audited, from 12 Nov, 11:14 UTC.");
    expect(healthCoverage(h, 5, now)).toBe("20% audited, from 12 Nov, 11:14 UTC.");
    expect(healthCoverage(h, undefined, now)).toBe("Audited from 12 Nov, 11:14 UTC.");
    expect(healthCoverage(h, 1, now)).toBeUndefined();
    expect(healthCoverage(h, 5, Date.UTC(2027, 0, 2) / 1000)).toBe(
      "20% audited, from 12 Nov 2026, 11:14 UTC.",
    );
    expect(healthCoverage(healthSeries([]), 5, now)).toBeUndefined();
  });

  it("counts the period's blocks only from a ranking of that period that covers all of it", () => {
    const week = parsePeriod("1w");
    const ranking = (path: string, complete: boolean | undefined) => ({
      path,
      value: { blockCount: 144 },
      coverage: complete === undefined ? undefined : { fromHeight: 0, fromTime: 0, complete },
    });
    expect(periodBlocks(ranking("/v1/mining/pools/1w", true), week)).toBe(144);
    // Backfill has stored only the latest day: 144 is not the week's count.
    expect(periodBlocks(ranking("/v1/mining/pools/1w", false), week)).toBeUndefined();
    expect(periodBlocks(ranking("/v1/mining/pools/1w", undefined), week)).toBeUndefined();
    expect(periodBlocks(ranking("/v1/mining/pools/24h", true), week)).toBeUndefined();
    expect(periodBlocks(undefined, week)).toBeUndefined();
  });
});

describe("the weave", () => {
  it("has a row a day from a week to a month, three hours over a day, and none beyond", () => {
    expect(weaveRow(parsePeriod("24h"))).toBe(3 * 3600);
    expect(weaveRow(parsePeriod("1w"))).toBe(DAY);
    expect(weaveRow(parsePeriod("1m"))).toBe(DAY);
    expect(weaveRow(parsePeriod("1y"))).toBeUndefined();
    expect(weaveRow(parsePeriod("all"))).toBeUndefined();
  });
  const shape = (w: ReturnType<typeof weaveRows>) =>
    w?.rows.map((r) => [r.start / DAY, r.blocks.map((b) => b[1])]);

  it("puts each block in its own UTC day's row, in height order within it", () => {
    const mid = 20 * DAY;
    const blocks: BlockPool[] = [
      [mid + 10, 102, 3],
      [mid - 600, 100, 1],
      [mid - 60, 101, 2],
      [mid + DAY + 5, 103, 1],
    ];
    // The window is the period ending at the tip (103's time), whatever the reader's clock says.
    expect(shape(weaveRows(blocks, DAY, 2 * DAY))).toStrictEqual([
      [19, [100, 101]],
      [20, [102]],
      [21, [103]],
    ]);
  });
  it("puts a block stamped before midnight in that day's row, after the next day's first", () => {
    // 101 follows 100 but is stamped a minute before midnight: its own day, not 100's.
    const w = weaveRows(
      [
        [DAY + 60, 100, 0],
        [DAY - 60, 101, 0],
        [DAY + 120, 102, 0],
      ],
      DAY,
      DAY,
    );
    expect(shape(w)).toStrictEqual([
      [0, [101]],
      [1, [100, 102]],
    ]);
  });
  it("gives a day with no block an empty row of its own, back to the period's first day", () => {
    const w = weaveRows(
      [
        [3 * DAY + 5, 1, 0],
        [5 * DAY + 5, 2, 0],
      ],
      DAY,
      4 * DAY,
    );
    expect(shape(w)).toStrictEqual([
      [1, []],
      [2, []],
      [3, [1]],
      [4, []],
      [5, [2]],
    ]);
  });
  it("takes a block by its own time: a second inside either edge in, a second outside out", () => {
    const H3 = 3 * 3600;
    // The tip mid-bucket, so both edges fall inside buckets that have rows.
    const tip = 10 * DAY + 3600;
    const filler = Array.from({ length: 40 }, (_, i): BlockPool => [tip - 600 * i, 100 + i, 0]);
    const edge = (t: number, h: number) =>
      weaveRows([...filler, [tip, 1000, 0], [t, h, 0]], H3, DAY);
    const has = (w: ReturnType<typeof weaveRows>, h: number) =>
      w?.rows.some((r) => r.blocks.some((b) => b[1] === h)) ?? false;
    // The period's start, a day before the tip.
    expect(has(edge(tip - DAY, 50), 50)).toBe(true);
    const early = edge(tip - DAY - 1, 50);
    expect([has(early, 50), early?.dropped]).toStrictEqual([false, 1]);
    // Two hours past the tip.
    expect(has(edge(tip + 7200, 50), 50)).toBe(true);
    const late = edge(tip + 7201, 50);
    expect([has(late, 50), late?.dropped]).toStrictEqual([false, 1]);
  });
  it("never draws more rows than it holds while loading", () => {
    expect(weaveMaxRows(DAY, 3 * 3600)).toBe(10);
    expect(weaveMaxRows(7 * DAY, DAY)).toBe(9);
    expect(weaveMaxRows(30 * DAY, DAY)).toBe(32);
    // A tip just before a bucket ends, a block two hours past it in the next: the most rows.
    for (const [period, seconds] of [
      [DAY, 3 * 3600],
      [7 * DAY, DAY],
      [30 * DAY, DAY],
    ] as const) {
      const tip = 50 * DAY - 1;
      const blocks: BlockPool[] = [
        [tip - period, 1, 0],
        ...Array.from({ length: 40 }, (_, i): BlockPool => [tip - i * 60, 10 + i, 0]),
        [tip, 100, 0],
        [tip + 7200, 99, 0],
      ];
      const w = weaveRows(blocks, seconds, period);
      expect(w?.dropped).toBe(0);
      expect(w?.rows.length).toBe(weaveMaxRows(period, seconds));
    }
  });
  it("is bounded whatever the timestamps, and gives way to the bar when many are outside", () => {
    // A current tip, and a tenth of the blocks stamped across fifty years before it.
    const now = 1_796_000_000;
    const ok = Array.from({ length: 900 }, (_, i): BlockPool => [now - 60 * i, 10_000 - i, 0]);
    const odd = Array.from({ length: 100 }, (_, i): BlockPool => [i * 15_000_000, i, 0]);
    const w = weaveRows([...ok, ...odd], 3 * 3600, DAY);
    expect(w?.rows.length).toBeLessThanOrEqual(MAX_WEAVE_ROWS);
    expect(w?.dropped).toBe(100);
    // More outside than a tenth: no weave.
    expect(weaveRows([...ok.slice(0, 800), ...odd], 3 * 3600, DAY)).toBeUndefined();
    // A tip stamped far past the rest leaves every other block outside its window: the bar.
    expect(weaveRows([...ok, [now + 9e9, 20_000, 0]], DAY, 30 * DAY)).toBeUndefined();
    // A hundred thousand blocks: no spread of a large array, so no throw.
    const many = Array.from({ length: 100_000 }, (_, i): BlockPool => [now - i, 200_000 - i, 0]);
    expect(() => weaveRows(many, 3 * 3600, DAY)).not.toThrow();
  });
  it("reads three whole numbers a block, and has no rows without blocks", () => {
    expect(weaveRows([], DAY, DAY)).toStrictEqual({ rows: [], dropped: 0 });
    expect(weaveRows([[1, 1, 0]], 0, DAY)).toBeUndefined();
    expect(isBlockPools([[1, 2, 3]])).toBe(true);
    expect(isBlockPools([[1, 2]])).toBe(false);
    expect(isBlockPools([[1, 2, "Foundry"]])).toBe(false);
  });
});

describe("the fee columns' axis", () => {
  const ordinary = Array.from({ length: 200 }, (_, i) => 1_000_000 + (i % 50) * 100_000);
  it("sets the top 1% aside, at least one value", () => {
    expect(trimmedTop([5, 1, 3, 2, 4], 0.01)).toBe(4);
    expect(trimmedTop([...Array.from({ length: 100 }, () => 100), 140], 0.01)).toBe(100);
    expect(trimmedTop([7], 0.01)).toBeUndefined();
  });
  it("is not cut when every block fits", () => {
    expect(axisCap(ordinary)).toBeUndefined();
  });
  it("is cut a quarter above the rest when one block is far above it", () => {
    // 100 blocks at 100 and one at 140: the axis stops at 125 and 140 is off the scale.
    expect(axisCap([...Array.from({ length: 100 }, () => 100), 140])).toBe(125);
    const cap = axisCap([...ordinary, 102_000_000]);
    expect(cap).toBeCloseTo(5_900_000 * 1.25);
  });
  it("is cut with as few as 20 blocks, never with fewer", () => {
    const nineteen = Array.from({ length: 19 }, () => 1);
    expect(axisCap([...nineteen, 100])).toBe(1.25);
    expect(axisCap([...nineteen.slice(1), 100])).toBeUndefined();
  });
});

describe("difficulty periods", () => {
  // Newest first, as the route answers: [time, height, difficulty, ratio].
  const past: Adjustment[] = [
    [3000, 4032, 3, 1.1],
    [2000, 2016, 2, 0.9],
    [1000, 0, 1, 1],
  ];
  it("runs each from its retarget to the next, cut to the range", () => {
    const periods = difficultyPeriods(past, 1500, 3500);
    expect(periods.map((p) => [p.from, p.to, p.height])).toStrictEqual([
      [1500, 2000, 0],
      [2000, 3000, 2016],
      [3000, 3500, 4032],
    ]);
    expect(periods[1]?.percent).toBeCloseTo(-10);
    expect(periods[2]?.percent).toBeCloseTo(10);
  });
  it("leaves out periods outside the range", () => {
    expect(difficultyPeriods(past, 3100, 3200).map((p) => p.height)).toStrictEqual([4032]);
    expect(difficultyPeriods([], 0, 10)).toStrictEqual([]);
  });
});

describe("sparklines", () => {
  it("keep a short series whole and average a long one into runs", () => {
    expect(thin([1, 2, 3], 5)).toStrictEqual([1, 2, 3]);
    expect(thin([1, 3, 5, 7], 2)).toStrictEqual([2, 6]);
  });
});

describe("the fee columns' state, from the fees and rates pair", () => {
  const ok = <T>(value: T, path: string): Outcome<T> => ({
    ok: true,
    answer: { value, coverage: undefined, path },
  });
  const no = (why: string): Outcome<never> => ({ ok: false, error: new Error(why) });
  const pair = (
    key: string,
    a: Outcome<number[]>,
    b: Outcome<string[]>,
  ): Pair<number[], string[]> => ({ key, a, b });
  const fees = ok([1, 2], "/fees/1w");
  const rates = ok(["r"], "/rates/1w");
  const other = (a: Outcome<number[]>, b: Outcome<string[]>) => pair("fees/24h", a, b);
  const here = (a: Outcome<number[]>, b: Outcome<string[]>) => pair("fees/1w", a, b);
  const rows: [string, Pair<number[], string[]> | undefined, string][] = [
    ["nothing settled yet", undefined, "loading"],
    ["another period's, both loaded", other(fees, rates), "loading"],
    ["another period's, fees failed", other(no("x"), rates), "loading"],
    ["another period's, rates failed", other(fees, no("x")), "loading"],
    ["another period's, both failed", other(no("x"), no("y")), "loading"],
    ["this period's, fees failed and rates loaded", here(no("fees"), rates), "failed fees"],
    ["this period's, both failed", here(no("fees"), no("rates")), "failed fees"],
    ["this period's, both loaded", here(fees, rates), "drawn coloured"],
    ["this period's, rates failed", here(fees, no("rates")), "drawn pale: rates"],
    ["this period's, rates of another tip", here(fees, no("other tip")), "drawn pale: other tip"],
  ];
  it.each(rows)("%s", (_, p, want) => {
    const st = feeState("fees/1w", p);
    const got =
      st.kind === "loading"
        ? "loading"
        : st.kind === "failed"
          ? `failed ${st.error instanceof Error ? st.error.message : ""}`
          : st.rates === undefined
            ? `drawn pale: ${st.ratesError instanceof Error ? st.ratesError.message : ""}`
            : "drawn coloured";
    expect(got).toBe(want);
  });
});
