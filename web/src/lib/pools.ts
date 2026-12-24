// Mining pools' colours, by name, wherever a pool is named beside one (docs/DESIGN.md "Charts").

/**
 * Pools with a colour of their own, the same at every period, in every share graphic and under
 * every tile, so a colour always names one pool: the twelve that reach a period's top six, over
 * the last year and all of history, as of November 2026. Every other pool shares a grey.
 * shortcut: a fixed list, revise it when a pool outside it reaches a period's top six.
 */
export const COLOURED_POOLS = [
  "Foundry USA",
  "AntPool",
  "F2Pool",
  "ViaBTC",
  "SpiderPool",
  "MARA Pool",
  "Luxor",
  "SecPool",
  "Ocean.xyz",
  "Poolin",
  "BTC.com",
  "Binance Pool",
] as const;

/** A pool's colour, 1–12, or 0 for the grey every other pool shares. */
export function poolColour(name: string): number {
  return (COLOURED_POOLS as readonly string[]).indexOf(name) + 1;
}

/** A pool's colour as a CSS value: its own `--pool-n`, or `--pool-other`. */
export function poolColourVar(name: string): string {
  const n = poolColour(name);
  return n > 0 ? `var(--pool-${n})` : "var(--pool-other)";
}
