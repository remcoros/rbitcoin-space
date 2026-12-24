// The difficulty adjustment (docs/API.md "Difficulty adjustment"): how far through its period the
// chain is, and what the next retarget is expected to do. The home and mining pages show it.
import { type Accessor, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNow } from "../lib/clock";
import {
  change,
  createAdjustment,
  periodBlocks,
  paceText,
  periodText,
  retargets,
  retargetUtc,
  until,
} from "../lib/difficulty";
import { groupDigits } from "../lib/format";
import { NETWORK_NAMES, type Network } from "../lib/network";
import { ErrorState } from "./States";
import "./Difficulty.css";

/**
 * The period's progress bar and the expected, next and previous change. Fetched once, then again
 * whenever `tip` moves. On a network that never retargets it says so instead. `picture` draws the
 * period in the bar's place, from the hash of the tip the answer shown is as of.
 */
export function DifficultyAdjustment(props: {
  network: Network;
  tip: Accessor<string | undefined>;
  picture?: Picture;
}) {
  return (
    <Show
      when={retargets(props.network)}
      fallback={
        <p class="difficulty__note">
          {NETWORK_NAMES[props.network]} never adjusts its difficulty: every block is mined at the
          minimum, so there is no next adjustment to show.
        </p>
      }
    >
      <Adjustment network={props.network} tip={props.tip} picture={props.picture} />
    </Show>
  );
}

/** Draws the period from the hash of the tip the answer shown is as of. */
type Picture = (tip: Accessor<string | undefined>) => JSX.Element;

function Stat(props: { label: string; children: JSX.Element }) {
  return (
    <div class="difficulty__stat">
      <dt class="difficulty__label">{props.label}</dt>
      <dd class="difficulty__value">{props.children}</dd>
    </div>
  );
}

function Adjustment(props: {
  network: Network;
  tip: Accessor<string | undefined>;
  picture?: Picture | undefined;
}) {
  const now = useNow();
  const { data, error, answerTip, load } = createAdjustment(
    untrack(() => props.network),
    () => props.tip(),
    untrack(() => props.picture !== undefined),
  );

  const d = () => data();
  const expected = () => change(d()?.difficultyChange ?? 0);
  const previous = () => change(d()?.previousRetarget ?? 0);
  const progress = () => Math.min(1, Math.max(0, (d()?.progressPercent ?? 0) / 100));
  const paceTitle = () => {
    const a = d();
    return a ? paceText(a, props.network) : undefined;
  };
  const pace = () =>
    Math.min(1, Math.max(0, (d()?.expectedBlocks ?? 0) / periodBlocks(props.network)));

  return (
    <Show
      when={d() ?? error() === undefined}
      fallback={
        <ErrorState title="Could not load the difficulty adjustment" error={error()} retry={load} />
      }
    >
      {/* The home page shows the count and figures only: the sentence stays in the title. */}
      <figure class="difficulty__period" title={paceTitle()}>
        {props.picture ? (
          props.picture(answerTip)
        ) : (
          <div class="difficulty__bar">
            <span
              class={["difficulty__done", { "difficulty__done--loading": !d() }]}
              style={{ "--p": String(progress()) }}
            />
            <Show when={d()}>
              <span class="difficulty__pace" style={{ "--p": String(pace()) }} />
            </Show>
          </div>
        )}
        <figcaption class="difficulty__caption">
          <span class="num difficulty__count">
            <Show when={d()}>{(a) => <>{periodText(a(), props.network)}</>}</Show>
          </span>
          <span class="difficulty__pace-text">
            <Show when={d()}>{(a) => <>{paceText(a(), props.network)}</>}</Show>
          </span>
        </figcaption>
      </figure>
      <dl class="difficulty__stats" aria-busy={d() ? "false" : "true"}>
        <Stat label="Expected change">
          <Show when={d()}>
            {(a) => (
              <>
                <span class="num">
                  <span class="difficulty__arrow" aria-hidden="true">
                    {expected().arrow}
                  </span>
                  {expected().text}
                </span>
                <span class="difficulty__sub num">
                  at block {groupDigits(a().nextRetargetHeight)}
                </span>
              </>
            )}
          </Show>
        </Stat>
        <Stat label="Next adjustment">
          <Show when={d()}>
            {(a) => (
              <>
                <span class="num">{until(a().estimatedRetargetDate, now() * 1000)}</span>
                <span class="difficulty__sub num">{retargetUtc(a().estimatedRetargetDate)}</span>
              </>
            )}
          </Show>
        </Stat>
        <Stat label="Previous change">
          <Show when={d()}>
            <span class="num">
              <span class="difficulty__arrow" aria-hidden="true">
                {previous().arrow}
              </span>
              {previous().text}
            </span>
          </Show>
        </Stat>
      </dl>
    </Show>
  );
}
