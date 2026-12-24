// The subsidy schedule and the countdown to the next halving, worked out from the tip's height.
import { MISSING, MONTHS } from "./format";
import { blockSeconds, type Network } from "./network";

/** Blocks between halvings. Regtest halves every 150 blocks so tests can reach late eras. */
export const HALVING_INTERVAL: Record<Network, number> = {
  mainnet: 210_000,
  signet: 210_000,
  testnet4: 210_000,
  testnet5: 210_000,
  shrincsnet: 210_000,
  regtest: 150,
};

/** The new coins a block at `height` may create, in sats: 50 BTC halved once per interval, 0 after 64 halvings. */
export function subsidy(height: number, interval: number): number {
  if (!Number.isSafeInteger(height) || height < 0 || !(interval > 0)) return 0;
  const halvings = Math.floor(height / interval);
  // Dividing by a power of two is exact in a double, so floor matches Core's right shift.
  return halvings >= 64 ? 0 : Math.floor(5_000_000_000 / 2 ** halvings);
}

export interface Halving {
  /** The first block of the next era, the one that pays the halved subsidy. */
  height: number;
  /** Blocks still to be mined up to and including `height`. */
  remaining: number;
  /** How far through the interval to `height` the chain is: `interval - remaining`. */
  mined: number;
  interval: number;
  /** The tip's subsidy and the next era's, in sats. */
  subsidy: number;
  next: number;
}

/** The next halving after a tip at `tip`, or undefined for a height that cannot be one. */
export function nextHalving(tip: number, interval: number): Halving | undefined {
  if (!Number.isSafeInteger(tip) || tip < 0 || !Number.isSafeInteger(interval) || interval < 1) {
    return undefined;
  }
  const height = (Math.floor(tip / interval) + 1) * interval;
  return {
    height,
    remaining: height - tip,
    mined: tip % interval,
    interval,
    subsidy: subsidy(tip, interval),
    next: subsidy(height, interval),
  };
}

/** When the halving's block is expected, in unix ms, at the network's target pace from `now`. */
export const halvingAt = (h: Halving, now: number, network: Network): number =>
  now + h.remaining * blockSeconds(network) * 1000;

/** The share of the era mined, as a percentage to two decimals: `65.94%`. Never rounds up to 100. */
export function eraPercent(h: Halving): string {
  // Multiplied first: an exact share such as 138 537 / 210 000 stays exact.
  const hundredths = Math.floor((h.mined * 10_000) / h.interval);
  return `${(hundredths / 100).toFixed(2)}%`;
}

/**
 * Time until a moment far off, in unix ms from now (also ms), as a reader counts it: `in 9 days`,
 * `in 1 year, 131 days`, `in 2 years`. Under two days it is hours and minutes (`in 5 h 20 min`).
 */
export function untilFar(at: number, now: number): string {
  if (!Number.isFinite(at) || !Number.isFinite(now)) return MISSING;
  const m = Math.max(0, Math.floor((at - now) / 60_000));
  if (m < 1) return "any moment";
  if (m < 60) return `in ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 === 0 ? `in ${h} h` : `in ${h} h ${m % 60} min`;
  const days = Math.floor(h / 24);
  const years = Math.floor(days / 365);
  const rest = days % 365;
  const y = `${years} ${years === 1 ? "year" : "years"}`;
  if (years === 0) return `in ${days} days`;
  if (rest === 0) return `in ${y}`;
  return `in ${y}, ${rest} ${rest === 1 ? "day" : "days"}`;
}

/** The estimated day in UTC: `12 Apr 2028`. Minutes would claim a precision a year out never has. */
export function halvingDay(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return MISSING;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""} ${d.getUTCFullYear()}`;
}
