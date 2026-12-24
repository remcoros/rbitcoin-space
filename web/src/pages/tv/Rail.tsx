// The rail across the foot of the TV view: the time since the last block, the difficulty
// adjustment and the halving, each one figure over one line and a bar (docs/DESIGN.md "TV view").
import { type Accessor, Show } from "solid-js";
import { useNow } from "../../lib/clock";
import {
  change,
  createAdjustment,
  paceText,
  periodText,
  retargets,
  until,
} from "../../lib/difficulty";
import type { Block } from "../../lib/esplora";
import { groupDigits } from "../../lib/format";
import { HALVING_INTERVAL, halvingAt, halvingDay, nextHalving, untilFar } from "../../lib/halving";
import { blockMinutes, NETWORK_NAMES, type Network } from "../../lib/network";
import { knownSummary } from "../../lib/summary";
import { sinceText, sinceTitle, subsidyText } from "./tv";

/** A bar as long as a share, drawn with a transform so a change never moves the layout. */
function Bar(props: { share: number | undefined }) {
  return (
    <span class="tv-rail__bar" aria-hidden="true">
      <Show when={props.share !== undefined}>
        <span
          class="tv-rail__done"
          style={{ "--p": String(Math.min(1, Math.max(0, props.share ?? 0))) }}
        />
      </Show>
    </span>
  );
}

/** The time since the newest block, ticking in seconds, and who mined it. */
function Since(props: { network: Network; tip: Accessor<Block | undefined> }) {
  const now = useNow();
  // The strip keeps the page's summaries, a new block's pushed within seconds: read again each tick.
  const miner = () => {
    const b = props.tip();
    now();
    return b ? knownSummary(props.network, b.id)?.miner?.name : undefined;
  };
  return (
    <section class="tv-rail__cell tv-since" aria-labelledby="tv-since-title">
      <h2 id="tv-since-title" class="tv-label">
        Since the last block
      </h2>
      <Show when={props.tip()} fallback={<p class="tv-rail__value">–</p>}>
        {(b) => (
          <>
            {/* Ticks every second: no live region, so nothing reads it out. */}
            <p
              class="tv-rail__value tv-since__value num"
              title={sinceTitle(b().height, b().timestamp)}
            >
              {sinceText(b().timestamp, now())}
            </p>
            <p class="tv-rail__line num">
              Block {groupDigits(b().height)}
              <Show when={miner()}>{(m) => <>, {m()}</>}</Show>
            </p>
          </>
        )}
      </Show>
    </section>
  );
}

/** The next difficulty adjustment: the change expected, when, and the period so far. */
function Adjustment(props: { network: Network; tip: Accessor<string | undefined> }) {
  const now = useNow();
  const { data, error } = createAdjustment(props.network, props.tip);
  return (
    <Show
      when={data()}
      fallback={
        <p class="tv-rail__line">
          {error() === undefined ? "" : "The difficulty adjustment could not be loaded."}
        </p>
      }
    >
      {(d) => (
        <>
          <p class="tv-rail__value num" title={paceText(d(), props.network)}>
            <span aria-hidden="true">{change(d().difficultyChange).arrow} </span>
            {change(d().difficultyChange).text}
          </p>
          <p class="tv-rail__line num">
            <b>{until(d().estimatedRetargetDate, now() * 1000)}</b>,{" "}
            {periodText(d(), props.network)}
          </p>
          <Bar share={d().progressPercent / 100} />
        </>
      )}
    </Show>
  );
}

function Difficulty(props: { network: Network; tip: Accessor<string | undefined> }) {
  return (
    <section class="tv-rail__cell" aria-labelledby="tv-difficulty-title">
      <h2 id="tv-difficulty-title" class="tv-label">
        Difficulty adjustment
      </h2>
      <Show
        when={retargets(props.network)}
        fallback={
          <p class="tv-rail__line">
            {NETWORK_NAMES[props.network]} never adjusts its difficulty: every block is mined at the
            minimum.
          </p>
        }
      >
        <Adjustment network={props.network} tip={props.tip} />
      </Show>
    </section>
  );
}

/** The next halving: how long until it, the subsidy it brings, and the interval so far. */
function Halving(props: { network: Network; height: Accessor<number | undefined> }) {
  const now = useNow();
  const h = () => {
    const tip = props.height();
    return tip === undefined ? undefined : nextHalving(tip, HALVING_INTERVAL[props.network]);
  };
  const at = () => {
    const a = h();
    return a ? halvingAt(a, now() * 1000, props.network) : Number.NaN;
  };
  return (
    <section class="tv-rail__cell" aria-labelledby="tv-halving-title">
      <h2 id="tv-halving-title" class="tv-label">
        Halving
      </h2>
      <Show when={h()} fallback={<p class="tv-rail__value">–</p>}>
        {(a) => (
          <Show
            when={a().subsidy !== 0}
            fallback={<p class="tv-rail__line">Every block's subsidy has halved to nothing.</p>}
          >
            <p
              class="tv-rail__value num"
              title={`Expected ${halvingDay(at())}, at one block every ${blockMinutes(props.network)} minutes from now.`}
            >
              {untilFar(at(), now() * 1000)}
            </p>
            <p class="tv-rail__line num">
              <b>
                {subsidyText(a().subsidy)} <span aria-hidden="true">→</span>
                <span class="visually-hidden">to</span> {subsidyText(a().next)} BTC
              </b>{" "}
              at block {groupDigits(a().height)}
            </p>
            <Bar share={a().mined / a().interval} />
          </Show>
        )}
      </Show>
    </section>
  );
}

export function Rail(props: { network: Network; blocks: Accessor<Block[] | undefined> }) {
  const tip = () => props.blocks()?.[0];
  return (
    <div class="tv-rail">
      <Since network={props.network} tip={tip} />
      <Difficulty network={props.network} tip={() => tip()?.id} />
      <Halving network={props.network} height={() => tip()?.height} />
    </div>
  );
}
