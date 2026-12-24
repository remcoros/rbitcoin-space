// The mempool's last two hours as stacked fee layers, mirrored: "now" at the left edge, on the
// page's "now" line, the past running right as the mined tiles do (docs/DESIGN.md "TV view").
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import { ApiError, fetchApp } from "../../lib/api";
import { formatSize } from "../../lib/format";
import type { Network } from "../../lib/network";
import { type History, isHistory, recentMoment, seriesOf, sizeSummary } from "../mempool/history";
import { useNow } from "../../lib/clock";
import {
  ageOf,
  chartFloor,
  chartFrame,
  chartNote,
  chartTitle,
  floorNote,
  lateness,
  lateNote,
  VIEW,
} from "./tv";

/** A new minute lands about a second after each minute turns (docs/FRONTEND.md); ask just after. */
const REFRESH_OFFSET_MS = 3000;

/** The server runs without a data directory, so it keeps no history: no retry changes that. */
const isNoStore = (e: unknown): boolean =>
  e instanceof ApiError && e.status === 503 && /data directory/i.test(e.message);

export interface HistoryFeed {
  history: Accessor<History | undefined>;
  failed: Accessor<boolean>;
  noStore: Accessor<boolean>;
}

/**
 * The last two hours of the mempool's record, asked again just after each minute is stored and
 * whenever the tip changes. One ask at a time: one made while another is out (and perhaps waiting
 * out a busy refusal) waits for it to settle, then asks once. Nothing is asked while the mempool
 * is not tracked or the tab is hidden: an ask still out, retries and all, is dropped when either
 * happens, and the tab asks again once shown. Nothing more once the server says it keeps no
 * history. The last good answer stays through a failure.
 */
export function createHistory(
  network: Network,
  tip: Accessor<string | undefined>,
  off: Accessor<boolean>,
): HistoryFeed {
  const [history, setHistory] = createSignal<History>();
  const [failed, setFailed] = createSignal(false);
  const [noStore, setNoStore] = createSignal(false);
  /** The ask that is out, to drop when the tab hides or the mempool stops being tracked. */
  let out: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = false;
  /** Asked for while an ask was out: asked again once it settles. */
  let again = false;
  /** The server keeps no history: no later ask changes that. */
  let stopped = false;
  const load = () => {
    if (stopped || untrack(off) || document.hidden) return;
    if (out) {
      again = true;
      return;
    }
    const ask = new AbortController();
    out = ask;
    // Later asks follow the record, which an answer from the page's cache would predate.
    const fresh = asked;
    asked = true;
    const signal = ask.signal;
    const settled = () => {
      out = undefined;
      if (again) {
        again = false;
        load();
      }
    };
    fetchApp<unknown>(network, "/mempool/history/2h", { signal, cached: !fresh }).then(
      (v) => {
        if (signal.aborted) return;
        if (isHistory(v)) setHistory(v);
        setFailed(!isHistory(v));
        setNoStore(false);
        settled();
      },
      (e: unknown) => {
        if (signal.aborted) return;
        setFailed(true);
        if (isNoStore(e)) {
          stopped = true;
          clearTimeout(timer);
          setNoStore(true);
        }
        settled();
      },
    );
  };
  const schedule = () => {
    timer = setTimeout(
      () => {
        load();
        if (!stopped) schedule();
      },
      60_000 - (Date.now() % 60_000) + REFRESH_OFFSET_MS,
    );
  };
  /** Drops the ask that is out, its retries with it; whatever it was for is asked anew later. */
  const drop = () => {
    out?.abort();
    out = undefined;
    again = false;
  };
  // Hidden, nothing is asked, retries included; back in view, the tab catches up at once.
  const shown = () => {
    if (document.hidden) drop();
    else load();
  };
  untrack(load);
  schedule();
  document.addEventListener("visibilitychange", shown);
  // A block takes transactions out: the record shows it with the next minute, asked at once. The
  // first tip only arrives with the strip, after the ask above.
  createEffect(tip, (now, before) => {
    if (before === undefined || now === undefined || now === before) return;
    load();
  });
  createEffect(off, (isOff, was) => {
    if (isOff) drop();
    else if (was === true) load();
  });
  onCleanup(() => {
    drop();
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", shown);
  });
  return { history, failed, noStore };
}

/** A position in the viewBox as a share of the frame, for CSS to place a label at. */
const share = (v: number) => String(v / VIEW);

export function MempoolChart(props: { feed: HistoryFeed; off: Accessor<boolean> }) {
  const series = createMemo(() => {
    const h = props.feed.history();
    return h ? seriesOf(h) : undefined;
  });
  const floor = createMemo(
    () => {
      const s = series();
      return s ? chartFloor(s) : { band: 0, from: undefined, hidden: 0 };
    },
    { equals: (a, b) => a.band === b.band && a.hidden === b.hidden },
  );
  const note = () =>
    chartNote({
      off: props.off(),
      noStore: props.feed.noStore(),
      failed: props.feed.failed(),
      history: props.feed.history(),
    });
  const now = useNow();
  /** The record's age when it is not current, in whole minutes: it changes once a minute. */
  const late = createMemo(() => {
    const h = props.feed.history();
    return h ? lateness(h, now()) : 0;
  });
  /** How old the answer itself is, likewise: the axis runs back from when the server answered. */
  const behind = createMemo(() => {
    const h = props.feed.history();
    return h ? ageOf(h.to, now()) : 0;
  });
  const frame = createMemo(() => {
    const h = props.feed.history();
    const s = series();
    return h && s && note() === undefined
      ? chartFrame(h, s, floor().band, late(), behind())
      : undefined;
  });
  /** What is drawn: from the floor up only when there is a drawing to start there. */
  const title = () => chartTitle(frame() ? floor() : { band: 0, from: undefined, hidden: 0 });
  /** Since when the record runs, when it began inside the two hours. */
  const since = () => {
    const h = props.feed.history();
    return h?.first !== null && h?.first !== undefined && h.first > h.from
      ? `Recorded since ${recentMoment(h.first)}.`
      : undefined;
  };
  const label = () => {
    const h = props.feed.history();
    // With a floor, the figure drawn is less than the whole mempool the summary gives.
    const l = frame()?.latest;
    const drawn =
      l && floor().from !== undefined ? `Drawn ${l.label}: ${formatSize(l.total)}` : undefined;
    const parts = [
      title(),
      lateNote(late()),
      floorNote(floor()),
      drawn,
      h ? sizeSummary(h) : undefined,
    ];
    return parts.filter(Boolean).join(". ");
  };

  return (
    <section class="tv-history" aria-labelledby="tv-history-title">
      <div class="tv-history__head">
        <h2 id="tv-history-title" class="tv-label">
          {title()}
        </h2>
        <p class="tv-history__note">
          <Show when={frame()}>
            <Show when={lateNote(late())}>
              {(text) => <span class="tv-history__late">{text()}</span>}
            </Show>
            <span class="num">{floorNote(floor())}</span>
            <span class="num">{since()}</span>
          </Show>
        </p>
      </div>
      <Show when={frame()} fallback={<p class="tv-history__empty">{note()}</p>}>
        {(f) => (
          <figure class="tv-chart">
            <div class="tv-chart__plot">
              {/* The drawing; the value labels stand in the gutter at its right. */}
              <div class="tv-chart__area">
                <For each={f().values} keyed={false}>
                  {(t) => <span class="tv-chart__grid" style={{ "--y": share(t().y) }} />}
                </For>
                <Show when={f().unrecorded}>
                  {(u) => (
                    <span
                      class="tv-chart__unrecorded"
                      style={{ "--x0": share(u().x0), "--x1": share(u().x1) }}
                    />
                  )}
                </Show>
                <svg
                  class="tv-chart__svg"
                  viewBox={`0 0 ${VIEW} ${VIEW}`}
                  preserveAspectRatio="none"
                  role="img"
                  aria-label={label()}
                >
                  <For each={f().layers} keyed={(l) => l.band}>
                    {(l) => (
                      <path
                        class="tv-chart__layer"
                        d={l().d}
                        style={{ "--band": `var(--fee-${Math.max(1, l().band + 1)})` }}
                      />
                    )}
                  </For>
                </svg>
                <Show when={f().latest}>
                  {(l) => (
                    <div
                      class="tv-chart__latest"
                      style={{ "--y": share(l().y) }}
                      aria-hidden="true"
                    >
                      <p>
                        <b class="num">{formatSize(l().total)}</b> {l().label}
                      </p>
                    </div>
                  )}
                </Show>
              </div>
              <For each={f().values} keyed={false}>
                {(t) => (
                  <span
                    class="tv-chart__value num"
                    style={{ "--y": share(t().y) }}
                    aria-hidden="true"
                  >
                    {t().label}
                  </span>
                )}
              </For>
            </div>
            <div class="tv-chart__axis" aria-hidden="true">
              <For each={f().blocks} keyed={false}>
                {(x) => <span class="tv-chart__block" style={{ "--x": share(x()) }} />}
              </For>
              <For each={f().times} keyed={false}>
                {(t) => (
                  <span
                    class={`tv-chart__time tv-chart__time--${t().anchor}`}
                    style={{ "--x": share(t().x) }}
                  >
                    {t().label}
                  </span>
                )}
              </For>
            </div>
          </figure>
        )}
      </Show>
    </section>
  );
}
