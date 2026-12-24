// What waits, left of the "now" line: the fee to pay now and the mempool (docs/DESIGN.md "TV view").
import { type Accessor, createMemo, For, Show } from "solid-js";
import { feeBand, formatFeeRateUp, formatSize, groupDigits } from "../../lib/format";
import { type FeeAnswer, groupLevels, placement, PRIORITIES } from "../home/fees";
import { largestBand, type MempoolFigures, rangeLabel, waitingLabel } from "../home/mempool";
import { rateText, share } from "../mempool/history";
import { blocksWorth } from "./tv";

/** An answer's label: what paying it buys, said as a wait (`Within an hour`, `Next block`). */
export const waitLabel = (when: string, span: number): string =>
  span === PRIORITIES.length ? "Any wait" : `${when.charAt(0).toUpperCase()}${when.slice(1)}`;

/**
 * The four answers, large, slowest first, each labelled by the wait it buys and banded in its fee
 * colour above the figure. Neighbours that print the same rate are one answer, as on the home page;
 * no answer shows no number.
 */
export function TvFees(props: { answer: Accessor<FeeAnswer | null | undefined> }) {
  const groups = createMemo(() => groupLevels(props.answer() ?? undefined, formatFeeRateUp));
  const band = (rate: number | undefined) =>
    rate === undefined ? undefined : feeBand(rate, formatFeeRateUp);
  const note = () =>
    props.answer()?.source === "node"
      ? "The node's own estimates: this server has none of its own right now."
      : groups().length === 1 && groups()[0]?.rate !== undefined
        ? "Every wait pays the same: the next block has room at this rate."
        : undefined;
  return (
    <section class="tv-fees" aria-labelledby="tv-fees-title">
      <h2 id="tv-fees-title" class="tv-label">
        Fee to pay now
      </h2>
      <Show
        when={props.answer() !== null}
        fallback={<p class="tv-fees__none">No recommendation right now.</p>}
      >
        <dl class="tv-fees__list" aria-busy={props.answer() ? "false" : "true"}>
          <For each={groups()} keyed={(g) => g.name}>
            {(g) => (
              <div
                class={["tv-fees__item", `tv-fees__item--${placement(g().span, groups())}`]}
                style={{
                  "--span": String(g().span),
                  // The figure's length: it steps down to fit its card (TvPage.css).
                  "--chars": String(
                    g().rate === undefined ? 1 : formatFeeRateUp(g().rate ?? 0).length,
                  ),
                  "--band":
                    band(g().rate) === undefined ? undefined : `var(--fee-${band(g().rate)})`,
                }}
              >
                <dt class="tv-fees__when">
                  {waitLabel(g().when, g().span)}
                  <span class="visually-hidden">, {g().name}</span>
                </dt>
                <dd class="tv-fees__rate">
                  <Show when={g().rate} fallback={<span class="tv-fees__missing">–</span>}>
                    {(r) => <span class="num">{formatFeeRateUp(r())}</span>}
                  </Show>
                  <span class="tv-fees__unit">sat/vB</span>
                </dd>
              </div>
            )}
          </For>
        </dl>
        <Show when={note()}>{(text) => <p class="tv-fees__note">{text()}</p>}</Show>
      </Show>
    </section>
  );
}

/** Its bands as one bar, cheapest at the left, each as wide as its share, a band that holds any at least a sliver. */
function BandBar(props: { figures: MempoolFigures }) {
  const held = () => props.figures.bands.filter((b) => b.vsize > 0);
  const most = createMemo(() => largestBand(held()), {
    equals: (a, b) => a?.band === b?.band && a?.share === b?.share,
  });
  return (
    <div class="tv-bands">
      <span class="tv-bands__bar" role="img" aria-label={waitingLabel(props.figures.bands)}>
        <For each={held()} keyed={(b) => b.band}>
          {(b) => (
            <span
              class="tv-bands__band"
              style={{ "--band": `var(--fee-${b().band})`, "flex-grow": String(b().share) }}
            />
          )}
        </For>
      </span>
      <span class="tv-bands__ends" aria-hidden="true">
        <span>cheapest</span>
        <span>dearest</span>
      </span>
      <Show when={most()}>
        {(m) => (
          <p class="tv-bands__most">
            Most at <span class="num">{rangeLabel(m())}</span> sat/vB:{" "}
            <span class="num">{share(m().vsize, props.figures.vsize)}</span>
          </p>
        )}
      </Show>
    </div>
  );
}

/**
 * "Waiting in the mempool": how many transactions, how large, how fast they arrive, and everything
 * waiting by fee. Where the server does not track the mempool, it says so in their place.
 */
export function TvMempool(props: {
  figures: Accessor<MempoolFigures | undefined>;
  error: Accessor<unknown>;
  off: Accessor<boolean>;
  /** vB a second over the last ten recorded minutes. */
  arriving: Accessor<number | undefined>;
}) {
  return (
    <section class="tv-mempool" aria-labelledby="tv-mempool-title">
      <h2 id="tv-mempool-title" class="tv-label">
        Waiting in the mempool
      </h2>
      <Show
        when={!props.off()}
        fallback={
          <p class="tv-mempool__note">This server does not track the mempool on this network.</p>
        }
      >
        <Show
          when={props.figures() ?? props.error() === undefined}
          fallback={<p class="tv-mempool__note">The mempool could not be loaded.</p>}
        >
          <dl class="tv-figures" aria-busy={props.figures() ? "false" : "true"}>
            <div class="tv-figure">
              <dt class="tv-figure__label">transactions</dt>
              <dd class="tv-figure__value num">
                {figure(props.figures(), (m) => groupDigits(m.count))}
              </dd>
            </div>
            <div class="tv-figure">
              <dt class="tv-figure__label">
                <span class="visually-hidden">Size, </span>
                <Show when={props.figures()} fallback="size">
                  {(m) => <span class="num">{blocksWorth(m().vsize)}</span>}
                </Show>
              </dt>
              <dd class="tv-figure__value num">
                {figure(props.figures(), (m) => formatSize(m.vsize))}
              </dd>
            </div>
            <div class="tv-figure" title="The mean over the last ten minutes recorded.">
              <dt class="tv-figure__label">arriving</dt>
              <dd class="tv-figure__value num">
                {props.arriving() === undefined ? "–" : rateText(props.arriving() ?? 0)}
              </dd>
            </div>
          </dl>
          <Show when={props.figures()}>{(m) => <BandBar figures={m()} />}</Show>
        </Show>
      </Show>
    </section>
  );
}

const figure = (m: MempoolFigures | undefined, show: (m: MempoolFigures) => string) =>
  m ? show(m) : "–";
