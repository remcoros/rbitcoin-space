import { type Accessor, createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import { Amount } from "../Amount";
import { FeeRate } from "../FeeRate";
import { type Layer, Strata, strataLayers, strataMark, strataSide } from "../Strata";
import "../BlockBox.css";
import { formatFeeRate, groupDigits } from "../../lib/format";
import { Link } from "../Link";
import { blockMinutes, type Network, paths } from "../../lib/network";
import type { StripMark } from "./mark";
import type { ProjectedTile as Tile } from "./projection";

/** A mark as its tile draws it: its line, and how far up the box it sits when the tile shows it. */
export type TileMark = Omit<StripMark, "detail"> & { detail?: string; level?: number | undefined };

/** The tag under a marked tile: what is there, and one line on it. */
export function MarkTag(props: { mark: TileMark }) {
  return (
    <p class="strip-tile__tag">
      <span class="strip-tile__tag-title">{props.mark.title}</span>
      <Show when={props.mark.detail}>
        {(d) => <span class="strip-tile__tag-detail num">{d()}</span>}
      </Show>
    </p>
  );
}

/** The marked transaction's place in its box: a level line, and a square in its fee colour. */
export function MarkLevel(props: { mark: TileMark }) {
  return (
    <Show when={props.mark.level !== undefined}>
      <span
        class="strip-tile__level"
        style={{
          "--level": String(props.mark.level ?? 0),
          ...(props.mark.color ? { "--swatch": props.mark.color } : {}),
        }}
      />
    </Show>
  );
}

const MAX_WEIGHT = 4_000_000;
/** The thinnest layer, as a share of a tile's box (about 160 px): 2 px, so one transaction shows. */
export const TILE_LAYER_MIN = 0.0125;
const ORDINALS = ["Next block", "Second block", "Third block", "Fourth block"];

/** A tile's heading: when its block is expected. Regtest has no block interval to count in. */
export function projectedTitle(t: Pick<Tile, "slot" | "blocks">, network: Network): string {
  if (t.blocks > 1) return `+${groupDigits(t.blocks)} blocks`;
  if (t.slot === 0) return "Next block";
  return network === "regtest"
    ? (ORDINALS[t.slot] ?? "Later")
    : `In ~${(t.slot + 1) * blockMinutes(network)} min`;
}

/** What a screen reader hears for a tile. */
export function projectedLabel(t: Tile, network: Network): string {
  const title = projectedTitle(t, network);
  if (t.txs === 0) return `${title}, projected: nothing waiting`;
  const txs = `${groupDigits(t.txs)} ${t.txs === 1 ? "transaction" : "transactions"}`;
  return `${title}, projected: ${txs}, median fee about ${formatFeeRate(t.medianRate)} sat/vB, fee range ${formatFeeRate(t.minRate)} to ${formatFeeRate(t.maxRate)} sat/vB`;
}

/** Whether two sets of layers draw the same, so their elements (and any settling) can stay. */
export const sameLayers = (a: readonly Layer[], b: readonly Layer[]) =>
  a.length === b.length &&
  a.every((l, i) => {
    const m = b[i];
    return !!m && m.band === l.band && Math.abs(m.y - l.y) < 1e-4 && Math.abs(m.h - l.h) < 1e-4;
  });

/** A projected block's layers, as tall as it is full. */
export const projectedLayers = (t: Pick<Tile, "bands" | "weight">): Layer[] =>
  strataLayers(t.bands, Math.min(1, t.weight / MAX_WEIGHT), TILE_LAYER_MIN);

/**
 * A projected block: dashed and open, its figures approximate. It opens that block's page; the
 * last tile opens the first block it holds. Its figures change in place as the mempool does; only
 * a tile that forms after the strip is drawn lets its layers settle in.
 */
export function ProjectedTile(props: {
  tile: Accessor<Tile | undefined>;
  network: Network;
  settle: boolean;
  /** The page's mark, when it is in this tile. */
  mark?: Accessor<TileMark | undefined>;
}) {
  const mark = () => props.mark?.();
  const t = () => props.tile();
  // Figures change every couple of seconds; layers that did not move keep their elements.
  const layers = createMemo<Layer[]>(
    () => {
      const tile = t();
      return tile ? projectedLayers(tile) : [];
    },
    { equals: sameLayers },
  );
  // Whether this tile formed after the strip was drawn is decided once, when it mounts.
  const [settling, setSettling] = createSignal(untrack(() => props.settle));
  // Only the first drawing settles: the layers are redrawn when the mempool changes.
  const done = setTimeout(() => setSettling(false), 2_000);
  onCleanup(() => clearTimeout(done));
  return (
    <Show when={t()}>
      {(tile) => (
        <li
          class={[
            "strip-tile strip-tile--projected",
            { "strip-tile--empty": tile().txs === 0, "strip-tile--marked": !!mark() },
          ]}

          data-key={tile().key}
        >
          <Link
            class="strip-tile__body block-box"
            href={paths.projected(tile().slot + 1)}
            aria-label={projectedLabel(tile(), props.network)}
          >
            {/* First, so the figures paint over the layers it fills the box with. */}
            <span
              class="strip-tile__strata block-box__core"
              style={{ "--core-side": strataSide(layers()), ...strataMark(layers()) }}
            >
              <Show
                when={layers().length > 0}
                fallback={<span class="strip-tile__fill strip-tile__fill--floor" />}
              >
                <span class="strip-tile__tint">
                  <span class="strip-tile__layers">
                    <Strata layers={layers()} settle={settling()} />
                  </span>
                </span>
              </Show>
              <Show when={mark()}>{(m) => <MarkLevel mark={m()} />}</Show>
            </span>
            <span class="strip-tile__title">{projectedTitle(tile(), props.network)}</span>
            <span class="strip-tile__fee num">
              <Show when={tile().txs > 0} fallback="Nothing waiting">
                <FeeRate rate={tile().medianRate} approx />
              </Show>
            </span>
            <Show when={tile().txs > 0}>
              <span class="strip-tile__range num">
                {`${formatFeeRate(tile().minRate)} – ${formatFeeRate(tile().maxRate)}`}
              </span>
              <span class="strip-tile__fees">
                <Amount sats={tile().fees} short approx />
              </span>
            </Show>
            <span class="strip-tile__foot">
              <span class="num">{groupDigits(tile().txs)} tx</span>
              <span>
                {tile().slot === 0 && props.network !== "regtest"
                  ? `~${blockMinutes(props.network)} min`
                  : ""}
              </span>
            </span>
          </Link>
          <span class="strip-tile__pool" />
          <Show when={mark()}>{(m) => <MarkTag mark={m()} />}</Show>
        </li>
      )}
    </Show>
  );
}
