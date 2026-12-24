import { createMemo, For, Show } from "solid-js";
import { Link } from "../../components/Link";
import { SectionHeader } from "../../components/SectionHeader";
import { FEE_BANDS, feeBand, formatFeeRateUp } from "../../lib/format";
import { paths } from "../../lib/network";
import { type FeeAnswer, groupLevels, placement } from "./fees";

/** The twelve bands, for the small ramp under each answer. */
const BANDS = Array.from({ length: FEE_BANDS }, (_, i) => i + 1);

/**
 * "Fee to pay now": four plainly labelled rates, slowest first, each with what it promises, rounded
 * up so the figure is never less than the rate it stands for. Neighbours that print the same rate
 * read as one answer. The node's estimates, served while the server cannot make its own, say so;
 * no answer shows no number.
 */
export function FeePanel(props: { answer: () => FeeAnswer | null | undefined }) {
  // Banded as printed, rounded up, so the colour agrees with the figure beside it.
  const band = (rate: number | undefined) =>
    rate === undefined ? undefined : feeBand(rate, formatFeeRateUp);
  const groups = createMemo(() => groupLevels(props.answer() ?? undefined, formatFeeRateUp));
  const note = () =>
    props.answer()?.source === "node"
      ? "The node's own estimates: this server has none of its own right now."
      : groups().length === 1 && groups()[0]?.rate !== undefined
        ? "Every wait pays the same: the next block has room at this rate."
        : undefined;
  return (
    <section class="home-fees" aria-labelledby="fees-title">
      <SectionHeader title="Fee to pay now" id="fees-title">
        {/* The evidence for these numbers, misses included. */}
        <Link href={paths.feeScore()}>Track record</Link>
      </SectionHeader>
      <Show
        when={props.answer() !== null}
        fallback={
          // Rather than show an old answer, the panel waits for a current one.
          <p class="home-fees__none">No recommendation right now.</p>
        }
      >
        <dl class="home-fees__list" aria-busy={props.answer() ? "false" : "true"}>
          {/* By name: each answer is new objects for the same waits. */}
          <For each={groups()} keyed={(g) => g.name}>
            {(g) => (
              <div
                class={["home-fees__item", `home-fees__item--${placement(g().span, groups())}`]}
                style={{
                  "--span": String(g().span),
                  "--band":
                    band(g().rate) === undefined ? undefined : `var(--fee-${band(g().rate)})`,
                }}
              >
                <dt>
                  <span class="home-fees__name">{g().name}</span>
                  <span class="home-fees__when">{g().when}</span>
                </dt>
                <dd class="home-fees__rate">
                  <Show when={g().rate} fallback={<span class="muted">–</span>}>
                    {(r) => (
                      <>
                        <span class="num">{formatFeeRateUp(r())}</span>
                        <span class="unit"> sat/vB</span>
                      </>
                    )}
                  </Show>
                </dd>
                {/* The rate's place on the fee scale: the figure says the rate, so it is unread. */}
                <dd class="home-fees__ramp" aria-hidden="true">
                  <For each={BANDS}>
                    {(b) => (
                      <i
                        class={["home-fees__step", { "home-fees__step--on": b === band(g().rate) }]}
                        style={{ "--band": `var(--fee-${b})` }}
                      />
                    )}
                  </For>
                </dd>
              </div>
            )}
          </For>
        </dl>
        {/* A line under the answers only when they need one: the node's estimates say so, and one
            answer for every wait (signet's usual) says why. */}
        <Show when={note()}>{(text) => <p class="home-fees__note">{text()}</p>}</Show>
      </Show>
    </section>
  );
}
