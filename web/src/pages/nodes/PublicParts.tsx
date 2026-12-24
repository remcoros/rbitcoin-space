// What the public network's views share: a short ranking, and the warning over a round cut off.
import { For, Show } from "solid-js";
import { Empty } from "../../components/States";
import { groupDigits } from "../../lib/format";
import { percent } from "./endpoints";
import { share } from "./public";

/**
 * A ranking: each name with its bar, count and share of `total`, and what the name means where it
 * needs saying. Names are data, shown as text.
 */
export function Ranks(props: {
  rows: readonly { name: string; count: number; means?: string }[];
  total: number;
}) {
  return (
    <Show when={props.rows.length > 0} fallback={<Empty title="Nothing reached in this round" />}>
      <For each={props.rows} keyed={(row) => row.name}>
        {(row) => (
          <div class="nodes__rank">
            <span>
              {row().name}
              <Show when={row().means}>
                <small class="public__means">{row().means}</small>
              </Show>
            </span>
            <span class="nodes__bar" aria-hidden="true">
              <span style={{ "--share": `${share(row().count, props.total)}%` }} />
            </span>
            <span class="mono">{groupDigits(row().count)}</span>
            <span class="mono">{percent(share(row().count, props.total))}</span>
          </div>
        )}
      </For>
    </Show>
  );
}

/** Said over the counts of a round that ran out of time: they are a floor. */
export function Floor(props: { complete: boolean }) {
  return (
    <Show when={!props.complete}>
      <p class="public__warn public__floor">
        This round ran out of time before every visit was finished, so its counts are a floor.
      </p>
    </Show>
  );
}
