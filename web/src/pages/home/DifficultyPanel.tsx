import { type Accessor, createSignal, For, Show } from "solid-js";
import { DifficultyAdjustment } from "../../components/Difficulty";
import { SectionHeader } from "../../components/SectionHeader";
import type { Network } from "../../lib/network";
import { DifficultyBars } from "./DifficultyBars";
import { HalvingCountdown } from "./HalvingCountdown";

const VIEWS = [
  { id: "difficulty", label: "Difficulty", title: "Difficulty adjustment" },
  { id: "halving", label: "Halving", title: "Halving countdown" },
] as const;
type View = (typeof VIEWS)[number]["id"];

/** The view chosen stays chosen for the visit, across networks and back from another page. */
let lastView: View = "difficulty";

/**
 * The difficulty adjustment, as a section of the home page: the period drawn as bars. A switch in
 * its head turns it to the countdown to the next halving instead.
 */
export function DifficultyPanel(props: {
  network: Network;
  tip: Accessor<string | undefined>;
  height: Accessor<number | undefined>;
  failed: Accessor<boolean>;
}) {
  const [view, setView] = createSignal<View>(lastView);
  const title = () => VIEWS.find((v) => v.id === view())?.title ?? "";
  return (
    <section class="home-difficulty" aria-labelledby="difficulty-title">
      <SectionHeader title={title()} id="difficulty-title">
        <div class="home-switch" role="group" aria-label="Show">
          <For each={VIEWS}>
            {(v) => (
              <button
                type="button"
                class="home-switch__item"
                aria-pressed={view() === v.id ? "true" : "false"}
                onClick={() => {
                  lastView = v.id;
                  setView(v.id);
                }}
              >
                {v.label}
              </button>
            )}
          </For>
        </div>
      </SectionHeader>
      <Show
        when={view() === "halving"}
        fallback={
          <DifficultyAdjustment
            network={props.network}
            tip={props.tip}
            picture={(tip) => <DifficultyBars network={props.network} tip={tip} />}
          />
        }
      >
        <HalvingCountdown network={props.network} height={props.height} failed={props.failed} />
      </Show>
    </section>
  );
}
