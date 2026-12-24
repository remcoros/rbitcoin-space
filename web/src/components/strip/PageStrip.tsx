import { type Accessor, createSignal, Show } from "solid-js";
import { ApiError } from "../../lib/api";
import { createBlockFeed } from "../../lib/feeds";
import { useLiveStatus, useTopic } from "../../lib/live";
import type { Network } from "../../lib/network";
import { useNetwork } from "../../lib/page";
import { projectedTopic } from "../../lib/projected-topic";
import { BlockStrip } from "./BlockStrip";
import type { StripMark } from "./mark";
import { EMPTY_MODEL, type ProjectionModel, receive } from "./projection";

/**
 * The server's word that its node is not answering: a 5xx. A request that got no answer at all
 * (status 0) is the reader's own connection, as when a phone wakes a tab it had frozen, and the
 * socket's state says that already.
 */
export const nodeSilent = (e: unknown) => e instanceof ApiError && e.status >= 500;

/** The projected blocks from the `projected` topic, as the strip reads them. */
export function createProjection(): {
  projection: Accessor<ProjectionModel>;
  /** The server does not track the mempool on this network. */
  off: Accessor<boolean>;
} {
  const [projection, setProjection] = createSignal<ProjectionModel>(EMPTY_MODEL);
  useTopic(projectedTopic, {
    message: (m) => setProjection((p) => receive(p, m, Date.now())),
    resync: () => {
      // Each message is the whole state: the snapshot after a reconnect replaces what was missed.
    },
  });
  return { projection, off: () => projection().mode === "off" };
}

/**
 * The block strip on a page about one thing, a transaction or a block: its own feeds, a section
 * heading, and the page's subject marked. The page says its own live state.
 */
export function PageStrip(props: { mark: Accessor<StripMark | undefined> }) {
  const network = useNetwork();
  // Everything in it belongs to one network: switching networks starts it afresh.
  return (
    <Show when={network()} keyed>
      {(n) => <Strip network={n} mark={props.mark} />}
    </Show>
  );
}

function Strip(props: { network: Network; mark: Accessor<StripMark | undefined> }) {
  const status = useLiveStatus();
  const blocks = createBlockFeed(props.network, status);
  const { projection } = createProjection();
  return (
    <BlockStrip
      blocks={blocks.data}
      error={blocks.error}
      retry={blocks.refresh}
      status={status}
      stale={() => projection().entries.at(-1)?.p.stale === true || nodeSilent(blocks.error())}
      projection={projection}
      network={props.network}
      heading="h2"
      quiet
      mark={props.mark}
    />
  );
}
