import { type Accessor, Show } from "solid-js";
import { Amount } from "../../components/Amount";
import { useNow } from "../../lib/clock";
import { groupDigits } from "../../lib/format";
import {
  eraPercent,
  HALVING_INTERVAL,
  halvingAt,
  halvingDay,
  nextHalving,
  untilFar,
} from "../../lib/halving";
import { blockMinutes, type Network } from "../../lib/network";

/**
 * The countdown to the next halving, from the strip's tip: how far through the interval the chain
 * is, the subsidy it brings, the blocks left and when, at the network's target pace from now. It
 * wears the difficulty adjustment's classes, so the two views read alike.
 */
export function HalvingCountdown(props: {
  network: Network;
  height: Accessor<number | undefined>;
  /** The strip could not load the chain, so no tip is coming until it is retried. */
  failed: Accessor<boolean>;
}) {
  const now = useNow();
  const h = () => {
    const tip = props.height();
    return tip === undefined ? undefined : nextHalving(tip, HALVING_INTERVAL[props.network]);
  };
  const progress = () => {
    const a = h();
    return a ? a.mined / a.interval : 0;
  };
  const at = () => {
    const a = h();
    return a ? halvingAt(a, now() * 1000, props.network) : Number.NaN;
  };

  return (
    <Show
      when={h() !== undefined || !props.failed()}
      fallback={
        <p class="difficulty__note">
          The latest block could not be loaded, so there is no tip to count from.
        </p>
      }
    >
      <Show
        when={h()?.subsidy !== 0}
        fallback={
          <p class="difficulty__note">
            Every block's subsidy has halved to nothing: miners are paid by fees alone, and there is
            no halving left to count down to.
          </p>
        }
      >
        <figure class="difficulty__period">
          <div class="difficulty__bar">
            <span
              class={["difficulty__done home-halving__done", { "difficulty__done--loading": !h() }]}
              style={{ "--p": String(progress()) }}
            />
          </div>
          <figcaption class="difficulty__caption home-halving__caption">
            <span class="num difficulty__count">
              <Show when={h()}>
                {(a) => (
                  <>
                    {groupDigits(a().mined)} of {groupDigits(a().interval)} blocks ·{" "}
                    {eraPercent(a())}
                  </>
                )}
              </Show>
            </span>
          </figcaption>
        </figure>
        <dl class="difficulty__stats home-halving__stats" aria-busy={h() ? "false" : "true"}>
          <div class="difficulty__stat">
            <dt class="difficulty__label">New subsidy</dt>
            <dd class="difficulty__value">
              <Show when={h()}>
                {(a) => (
                  <>
                    <Amount sats={a().next} wrap />
                    <span class="home-halving__sub">
                      from <Amount sats={a().subsidy} wrap />
                    </span>
                  </>
                )}
              </Show>
            </dd>
          </div>
          <div class="difficulty__stat">
            <dt class="difficulty__label">Blocks left</dt>
            <dd class="difficulty__value">
              <Show when={h()}>
                {(a) => (
                  <>
                    <span class="num">{groupDigits(a().remaining)}</span>
                    <span class="home-halving__sub num">at block {groupDigits(a().height)}</span>
                  </>
                )}
              </Show>
            </dd>
          </div>
          <div
            class="difficulty__stat"
            title={`The date assumes one block every ${blockMinutes(props.network)} minutes from now.`}
          >
            <dt class="difficulty__label">Expected</dt>
            <dd class="difficulty__value">
              <Show when={h()}>
                <span class="num home-halving__day">{halvingDay(at())}</span>
                <span class="home-halving__sub num">{untilFar(at(), now() * 1000)}</span>
              </Show>
            </dd>
          </div>
        </dl>
      </Show>
    </Show>
  );
}
