// The TV view's mempool: the `mempool` topic and the projection, as the home page reads them, but
// without the latest transactions, which the view does not show. While the socket is down, or a
// server still starting has said nothing, `/mempool` is asked instead (docs/FRONTEND.md "Live data").
import { type Accessor, createMemo, createSignal, onCleanup } from "solid-js";
import { createProjection } from "../../components/strip/PageStrip";
import type { ProjectionModel } from "../../components/strip/projection";
import type { MempoolSummary } from "../../lib/esplora";
import { createPoll, receipt } from "../../lib/feeds";
import { type LiveStatus, useTopic } from "../../lib/live";
import { type MempoolState, mempoolTopic } from "../../lib/mempool-topics";
import type { Network } from "../../lib/network";
import { TOPIC_GRACE_MS } from "../home/live-mempool";
import {
  figuresFromSummary,
  figuresFromTopic,
  isMempoolSummary,
  type MempoolFigures,
} from "../home/mempool";

/** How often the fallback asks, as the home page does. */
const MEMPOOL_MS = 10_000;

export interface TvMempool {
  figures: Accessor<MempoolFigures | undefined>;
  error: Accessor<unknown>;
  /** The server does not track this network's mempool. */
  off: Accessor<boolean>;
  projection: Accessor<ProjectionModel>;
  /** The server says it has lost its node: the figures shown are its last good ones. */
  stale: Accessor<boolean>;
  /** Whether `/mempool` is being asked, so a new tip should ask it at once. */
  polling: Accessor<boolean>;
  refresh: () => void;
}

export function createTvMempool(network: Network, status: Accessor<LiveStatus>): TvMempool {
  const [topicOff, setTopicOff] = createSignal(false);
  const [state, setState] = createSignal<MempoolState>();
  /** When `state` came, as a {@link receipt}, to weigh it against the polled answer. */
  const [stateAt, setStateAt] = createSignal(0);
  const [silent, setSilent] = createSignal(false);
  /**
   * This connection has sent its snapshot. A socket is live at its greeting, before the snapshot:
   * until it comes, the state kept from before a reconnect is older than what `/mempool` says.
   */
  const [current, setCurrent] = createSignal(false);
  const grace = setTimeout(() => setSilent(true), TOPIC_GRACE_MS);
  onCleanup(() => clearTimeout(grace));
  useTopic(mempoolTopic, {
    message: (m) => {
      setTopicOff(m.type === "off");
      if (m.type === "mempool") {
        setState(m);
        setStateAt(receipt());
        setCurrent(true);
      }
    },
    resync: () => {
      // Each message is the whole state: the snapshot after a reconnect replaces what was missed.
      setCurrent(false);
    },
  });
  const { projection, off: projectionOff } = createProjection();
  const off = () => topicOff() || projectionOff();
  const live = () => status() === "live" && current() && !off();
  const polling = () =>
    !off() &&
    (status() === "reconnecting" ||
      status() === "offline" ||
      (!current() && (state() !== undefined || silent())));
  const polled = createPoll<MempoolSummary>(
    network,
    "/mempool",
    MEMPOOL_MS,
    isMempoolSummary,
    polling,
  );
  return {
    // The socket's state wins while it is live; otherwise whichever came last, so a disconnect
    // never brings back an older answer than the one on screen.
    figures: createMemo(() => {
      if (off()) return undefined;
      const s = state();
      const p = polled.data();
      if (s && (live() || !p || stateAt() > polled.received())) return figuresFromTopic(s);
      return p ? figuresFromSummary(p) : undefined;
    }),
    // An `off` says why there are no figures; a failed ask from before it is not the reason.
    error: () => (off() || live() ? undefined : polled.error()),
    off,
    projection,
    stale: () =>
      live() && (state()?.stale === true || projection().entries.at(-1)?.p.stale === true),
    polling,
    refresh: polled.refresh,
  };
}
