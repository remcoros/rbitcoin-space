// The TV view (docs/DESIGN.md "TV view"): one network's blocks, mempool and fees on a 16:9 stage
// for a wall screen, without the site's header or footer. Left of the "now" line what waits,
// right of it what happened.
import { type Accessor, createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { Link } from "../../components/Link";
import { BlockStrip } from "../../components/strip/BlockStrip";
import { LiveIndicator } from "../../components/strip/LiveIndicator";
import { motion } from "../../components/strip/motion";
import { nodeSilent } from "../../components/strip/PageStrip";
import { useNow } from "../../lib/clock";
import { createBlockFeed } from "../../lib/feeds";
import { useLiveStatus } from "../../lib/live";
import { NETWORK_NAMES, type Network, paths } from "../../lib/network";
import { useNetwork, usePageTitle } from "../../lib/page";
import { SITE_NAME } from "../../lib/site";
import { Logo } from "../../shell/Logo";
import { createFees } from "../home/fees";
import { KioskMode } from "./KioskMode";
import { nudge } from "./kiosk";
import { createHistory, MempoolChart } from "./MempoolChart";
import { Rail } from "./Rail";
import { createTvMempool } from "./live";
import { arriving, clockText } from "./tv";
import { TvFees, TvMempool } from "./Waiting";
import "./TvPage.css";

/** The class that scales the root to the stage while the view is open (TvPage.css). */
const ROOT_CLASS = "tv-root";

/**
 * Where the view is a 16:9 stage: a landscape screen on which the stage's rem, the smaller of a
 * 96th of its width and a 54th of its height, is at least three quarters of the reader's own text
 * size (96 × 0.75 = 72em, 54 × 0.75 = 40.5em). A test network's band takes 1.8125 rem and 2 px of
 * the height first (TvPage.css), so there the height must be 55.8125 × 0.75em + 2px. Elsewhere it
 * stacks in one column.
 */
export function stageQuery(banded: boolean): string {
  const height = banded ? "calc(41.859375em + 2px)" : "40.5em";
  return `(orientation: landscape) and (min-width: 72em) and (min-height: ${height})`;
}

/** Whether `query` holds now, following it as the window or the text size changes. */
function createMatch(query: string): Accessor<boolean> {
  const list = matchMedia(query);
  const [on, setOn] = createSignal(list.matches);
  const change = () => setOn(list.matches);
  list.addEventListener("change", change);
  onCleanup(() => list.removeEventListener("change", change));
  return on;
}

/** Whether the screen holds the stage now, with the band when the network has one. */
function createStage(banded: Accessor<boolean>): Accessor<boolean> {
  const plain = createMatch(stageQuery(false));
  const band = createMatch(stageQuery(true));
  return () => (banded() ? band() : plain());
}

export default function TvPage() {
  usePageTitle(() => "TV view");
  const network = useNetwork();
  // A test network has its band above the stage (the root's `data-network`, as in TvPage.css).
  const stage = createStage(() => network() !== "mainnet");
  // The stage is sized in rem: the root's size follows the screen only while it holds the stage.
  createEffect(stage, (on) => {
    if (!on) return undefined;
    const root = document.documentElement;
    root.classList.add(ROOT_CLASS);
    return () => root.classList.remove(ROOT_CLASS);
  });
  // Everything on the page belongs to one network: switching networks starts it afresh.
  return (
    <Show when={network()} keyed>
      {(n) => <Tv network={n} stage={stage} />}
    </Show>
  );
}

function Clock() {
  const now = useNow();
  const date = () => new Date(now() * 1000);
  return (
    <time class="tv-bar__clock num" datetime={clockText(date())}>
      {clockText(date())}
    </time>
  );
}

function Tv(props: { network: Network; stage: Accessor<boolean> }) {
  const status = useLiveStatus();
  const blocks = createBlockFeed(props.network, status);
  const mempool = createTvMempool(props.network, status);
  const fees = createFees(props.network, status);
  const tip = () => blocks.data()?.[0]?.id;
  const height = () => blocks.data()?.[0]?.height;
  const history = createHistory(props.network, tip, mempool.off);
  const now = useNow();
  const rate = createMemo(() => {
    const h = history.history();
    return h ? arriving(h, now()) : undefined;
  });
  // The next block's median fee rate as the server projects it, for the music.
  const nextRate = createMemo(() => mempool.projection().entries.at(-1)?.p.blocks[0]?.medianRate);
  const stale = () => mempool.stale() || nodeSilent(blocks.error()) || nodeSilent(mempool.error());

  // A new tip changes a polled mempool: ask at once rather than at the next tick. Only on a change
  // of tip, not when the first list arrives.
  createEffect(
    () => [tip(), mempool.polling()] as const,
    ([at, polling], prev) => {
      const before = prev?.[0];
      if (before === undefined || at === undefined || at === before) return;
      if (polling) mempool.refresh();
    },
  );

  // Each block shifts the stage a pixel or two against burn-in: a jump, not a movement. It comes
  // once the new-block sequence is over, in a task of its own: moved in the strip's flush, between
  // its two measures of every tile, it would set each tile a pixel off and glide the still ones.
  // Blocks that come together cross 3 staggers apart after the first's --dur-block: twice that
  // holds for up to seven at once, and a tip that moves again starts the wait over.
  const [blocksSeen, setBlocksSeen] = createSignal(0);
  createEffect(tip, (at, before) => {
    if (before === undefined || at === undefined || at === before) return undefined;
    const after = setTimeout(() => setBlocksSeen((n) => n + 1), motion().block * 2);
    return () => clearTimeout(after);
  });
  const offset = () => nudge(blocksSeen());

  return (
    <div class={["tv", { "tv--stage": props.stage() }]}>
      <KioskMode
        network={props.network}
        tip={tip}
        height={height}
        fees={nextRate}
        arrivals={rate}
      />
      <div
        class="tv__stage"
        style={{ "--tv-nudge-x": `${offset()[0]}px`, "--tv-nudge-y": `${offset()[1]}px` }}
      >
        <div class="tv-bar">
          <h1 class="visually-hidden">TV view</h1>
          <Link class="brand tap tv-bar__brand" href={paths.home()}>
            <Logo />
            <span class="brand__word">{SITE_NAME}</span>
          </Link>
          <span class="tv-bar__network">{NETWORK_NAMES[props.network]}</span>
          <div class="tv-bar__state">
            <LiveIndicator status={status} stale={stale} />
            <Clock />
          </div>
        </div>
        <BlockStrip
          blocks={blocks.data}
          error={blocks.error}
          retry={blocks.refresh}
          status={status}
          stale={stale}
          projection={mempool.projection}
          network={props.network}
          heading="h2"
          fit={props.stage()}
          indicator={false}
        />
        <div class="tv__lower">
          <span class="tv__now" aria-hidden="true" />
          <div class="tv__waiting">
            <TvFees answer={fees} />
            <TvMempool
              figures={mempool.figures}
              error={mempool.error}
              off={mempool.off}
              arriving={rate}
            />
          </div>
          <MempoolChart feed={history} off={mempool.off} />
        </div>
        <Rail network={props.network} blocks={blocks.data} />
      </div>
    </div>
  );
}
