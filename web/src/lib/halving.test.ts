import { describe, expect, it } from "vitest";
import { eraPercent, halvingAt, halvingDay, nextHalving, untilFar } from "./halving";

const DAY = 86_400_000;

describe("nextHalving", () => {
  it("counts to the next multiple of the interval, as mempool.space showed at 978 484", () => {
    const h = nextHalving(978_484, 210_000);
    expect(h).toStrictEqual({
      height: 1_050_000,
      remaining: 71_516,
      mined: 138_484,
      interval: 210_000,
      subsidy: 312_500_000,
      next: 156_250_000,
    });
    expect(h && eraPercent(h)).toBe("65.94%");
  });

  it("starts a fresh era on the halving's own block", () => {
    const h = nextHalving(840_000, 210_000);
    expect(h?.height).toBe(1_050_000);
    expect(h?.remaining).toBe(210_000);
    expect(h && eraPercent(h)).toBe("0.00%");
  });

  it("keeps a share that is exact to the hundredth", () => {
    const h = nextHalving(978_537, 210_000);
    expect(h && eraPercent(h)).toBe("65.97%");
  });

  it("never rounds the share up to 100 on the last block before", () => {
    const h = nextHalving(1_049_999, 210_000);
    expect(h?.remaining).toBe(1);
    expect(h && eraPercent(h)).toBe("99.99%");
  });

  it("refuses heights that cannot be", () => {
    expect(nextHalving(-1, 210_000)).toBeUndefined();
    expect(nextHalving(1.5, 210_000)).toBeUndefined();
    expect(nextHalving(Number.NaN, 210_000)).toBeUndefined();
    expect(nextHalving(10, 0)).toBeUndefined();
  });

  it("counts down to the last sat, then to nothing", () => {
    // 50 BTC is 33 bits of sats: era 32 pays 1 sat, era 33 none.
    expect(nextHalving(210_000 * 32, 210_000)).toMatchObject({ subsidy: 1, next: 0 });
    expect(nextHalving(210_000 * 33, 210_000)?.subsidy).toBe(0);
  });
});

describe("the estimate", () => {
  it("assumes ten minutes a block from now", () => {
    const h = nextHalving(978_484, 210_000);
    const now = Date.UTC(2026, 11, 2, 14, 50);
    const at = h ? halvingAt(h, now, "mainnet") : Number.NaN;
    expect(at - now).toBe(71_516 * 600_000);
    // Shrincsnet's signet aims for a block every 150 seconds.
    expect((h ? halvingAt(h, now, "shrincsnet") : Number.NaN) - now).toBe(71_516 * 150_000);
    expect(halvingDay(at)).toBe("12 Apr 2028");
    expect(untilFar(at, now)).toBe("in 1 year, 131 days");
  });

  it("reads far times in years and days, near ones in hours", () => {
    const now = 1_800_000_000_000;
    expect(untilFar(now + 30_000, now)).toBe("any moment");
    expect(untilFar(now + 5 * 3_600_000 + 20 * 60_000, now)).toBe("in 5 h 20 min");
    expect(untilFar(now + 9 * DAY, now)).toBe("in 9 days");
    expect(untilFar(now + 365 * DAY, now)).toBe("in 1 year");
    expect(untilFar(now + 366 * DAY, now)).toBe("in 1 year, 1 day");
    expect(untilFar(now + 800 * DAY, now)).toBe("in 2 years, 70 days");
    expect(untilFar(Number.NaN, now)).toBe("–");
    expect(halvingDay(Number.NaN)).toBe("–");
  });
});
