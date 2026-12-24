// What a page marks on the block strip: the tile its subject is in (docs/FRONTEND.md "The block
// strip's past").
import { type Accessor, createSignal } from "solid-js";
import type { ProjectedTile } from "./projection";

const MAX_WEIGHT = 4_000_000;

export interface StripMark {
  /** What the page is about (a txid, a block hash): another subject starts the mark afresh. */
  subject: string;
  /**
   * Where it is. Waiting: its projected block, 0 for the next, as its position names it in the
   * newest projection (the last tile holds every block past the others). Mined: a block, which is
   * that block only while the strip's block at its height has its hash: after a reorganisation
   * another block stands there.
   */
  at: { projected: number } | { height: number; hash: string };
  /** What would be mined before it, earlier projected blocks included: its depth in its tile. */
  aheadVsize?: number;
  /** Its square's fee colour, where the tile shows its depth. */
  color?: string;
  /** The tag under the tile: a line, or one worked out from the strip's tip as blocks arrive. */
  title: string;
  detail?: string | ((tip: number) => string);
  /** The tile is the page's own subject: its link is the current page. */
  current?: boolean;
}

/** Hands the page's body's mark to the strip above it; returns the hand-back for the body's end. */
export type OfferMark = (source: Accessor<StripMark | undefined>) => () => void;

/**
 * The page's slot for the mark its body works out. The body offers its own accessor once, when it
 * has settled, so the strip reads the mark where it is worked out: an effect copying each value
 * across would leave the strip a flush behind the page. A body that goes takes only its own back.
 */
export function createMarkSlot(): [mark: Accessor<StripMark | undefined>, offer: OfferMark] {
  const [source, setSource] = createSignal<Accessor<StripMark | undefined>>();
  const offer: OfferMark = (s) => {
    setSource(() => s);
    return () => setSource((now) => (now === s ? undefined : now));
  };
  return [() => source()?.(), offer];
}

/** The projected tile holding block `block` of the projection: its own, or the last one. */
export function markedTile(
  tiles: readonly ProjectedTile[],
  block: number,
): ProjectedTile | undefined {
  if (block < 0) return undefined;
  return tiles.find((t) => block >= t.slot && block < t.slot + t.blocks) ?? tiles.at(-1);
}

/**
 * How far up its tile's box, from the floor, the marked transaction sits: the box fills from the
 * floor as far as the block is full, cheapest first, so what is mined before it in its block is
 * above it, as a share of that stack. Undefined for the last tile, whose box squeezes many blocks
 * into one.
 */
export function markLevel(
  tiles: readonly ProjectedTile[],
  tile: ProjectedTile,
  aheadVsize: number,
): number | undefined {
  if (tile.blocks > 1 || !(tile.vsize > 0)) return undefined;
  const before = tiles.reduce((sum, t) => (t.slot < tile.slot ? sum + t.vsize : sum), 0);
  const inBlock = Math.max(0, aheadVsize - before);
  const full = Math.min(1, Math.max(0, tile.weight / MAX_WEIGHT));
  return full * (1 - Math.min(1, inBlock / tile.vsize));
}
