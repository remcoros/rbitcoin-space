import { describe, expect, it } from "vitest";
import { markedTile, markLevel } from "./mark";
import type { ProjectedTile } from "./projection";

/** Tiles as the strip draws them: three blocks, then one for the rest. */
const tile = (slot: number, over: Partial<ProjectedTile> = {}): ProjectedTile => ({
  key: 100 + slot,
  slot,
  blocks: 1,
  txs: 3000,
  weight: 4_000_000,
  vsize: 1_000_000,
  fees: 0,
  minRate: 1,
  medianRate: 2,
  maxRate: 3,
  bands: [],
  ...over,
});
const tiles = [tile(0), tile(1), tile(2), tile(3, { blocks: 5, vsize: 5_000_000 })];

describe("the tile a mark is in", () => {
  it("is its own block's, and the last one for any block past the others", () => {
    expect(markedTile(tiles, 0)?.slot).toBe(0);
    expect(markedTile(tiles, 2)?.slot).toBe(2);
    expect(markedTile(tiles, 3)?.slot).toBe(3);
    expect(markedTile(tiles, 7)?.slot).toBe(3);
    // Past what the projection holds, as after a burst: still the last.
    expect(markedTile(tiles, 12)?.slot).toBe(3);
  });

  it("is none while the strip has no projected tiles", () => {
    expect(markedTile([], 0)).toBeUndefined();
  });
});

describe("how far up its tile a transaction sits", () => {
  it("is below what pays more than it in its own block, as a share of the stack", () => {
    expect(markLevel(tiles, tile(0), 250_000)).toBeCloseTo(0.75);
    expect(markLevel(tiles, tile(0), 0)).toBe(1);
  });

  it("counts only what is ahead in its own block, not the blocks before it", () => {
    expect(markLevel(tiles, tile(1), 1_400_000)).toBeCloseTo(0.6);
  });

  it("stays inside the box, and inside how full the block is", () => {
    // Half full by weight, its stack a million adjusted vB: half of it below is a quarter up.
    const half = tile(0, { weight: 2_000_000, vsize: 1_000_000 });
    expect(markLevel([half], half, 500_000)).toBe(0.25);
    expect(markLevel(tiles, tile(0), 3_000_000)).toBe(0);
  });

  it("is not drawn in the last tile, whose box squeezes many blocks", () => {
    expect(markLevel(tiles, tiles[3] as ProjectedTile, 3_100_000)).toBeUndefined();
  });
});
