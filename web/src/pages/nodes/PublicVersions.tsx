import { createMemo, createSignal, For, Show } from "solid-js";
import { More } from "../../components/More";
import { SectionHeader } from "../../components/SectionHeader";
import { KINDS, type Kind, endpoints, ranked, type Round } from "./public";
import { Floor, Ranks } from "./PublicParts";

/**
 * What the latest round's endpoints say they run: by client, by release or by protocol version.
 * The report has versions for the latest round alone, so there is no trend to draw.
 */
export function Versions(props: { round: Round }) {
  const [kind, setKind] = createSignal<Kind>("client");
  const chosen = () => KINDS.find((k) => k.key === kind()) ?? KINDS[0];
  const groups = createMemo(() => ranked(props.round.versions, kind()));
  return (
    <>
      <section class="public__versions">
        <SectionHeader title={chosen().title}>
          <div class="nodes__range" role="group" aria-label="Version type">
            <For each={KINDS}>
              {(option) => (
                <button
                  class="btn"
                  type="button"
                  aria-pressed={option.key === kind() ? "true" : "false"}
                  onClick={() => setKind(option.key)}
                >
                  {option.label}
                </button>
              )}
            </For>
          </div>
        </SectionHeader>
        <Floor complete={props.round.complete} />
        <p class="public__foot public__basis">
          Shares are of the {endpoints(props.round.reached)} this round reached.{" "}
          {kind() === "protocol"
            ? "A protocol version is the number an endpoint sends in its handshake."
            : "A name is what an endpoint reports about itself."}
        </p>
        {/* Nothing named is not nothing reached: the unnamed groups below may hold the round. */}
        <Show when={groups().rows.length > 0 || groups().apart.length === 0}>
          <Ranks rows={groups().rows} total={props.round.reached} />
        </Show>
        <Show when={groups().apart.length > 0}>
          <h3>Without a name</h3>
          <Ranks rows={groups().apart} total={props.round.reached} />
        </Show>
      </section>
      <More label="About these versions">
        <p>
          Endpoints report their own client, release and protocol version, and nothing checks the
          claim. A client is counted under a name this server knows, with its release where that is
          a plain version number.
        </p>
        <p>
          The report lists the 24 largest release groups and the 8 largest protocol versions of a
          round, and adds the rest up. A protocol version says nothing about whether a connection
          used V1 or V2: the Transport view counts that.
        </p>
      </More>
    </>
  );
}
