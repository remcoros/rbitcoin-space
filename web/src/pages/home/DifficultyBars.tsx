import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  untrack,
} from "solid-js";
import { ApiError, fetchAppStamped } from "../../lib/api";
import { periodBlocks } from "../../lib/difficulty";
import { blockMinutes, blockSeconds, type Network } from "../../lib/network";
import {
  type Accepted,
  barsSummary,
  drawable,
  groupBars,
  offScale,
  offScaleText,
  isDifficultyBlocks,
  retryDelay,
  top,
} from "./difficulty-bars";

/** Each slot's width in the drawing's units, and the bar's within it. */
const SLOT = 6;
const BAR = 4.6;
const HEIGHT = 72;
/** Bars across the period at a desktop's width: 12 blocks each of mainnet's 2 016. */
const BARS = 168;
/** A slot still to come is a stub this tall. */
const STUB = 3;
/** A bar past the scale stops this far below the top, and a cap of its colour sits above the gap. */
const CUT = 5;
const CAP = 2.5;

/**
 * The period so far as bars, each the average time between a few blocks in a row: `--series-1`
 * when faster than the network's target (ten minutes; 2.5 on Shrincsnet), `--series-2` when slower,
 * over a dashed line at the target, with a stub for each group still to come. A bar is two hours of
 * blocks at the target pace, so every network draws as many; a phone's width groups twice as many.
 *
 * The bars are drawn only from block times accepted for the very tip, by hash, of the answer
 * shown beside them; otherwise only the stubs (`drawable`). Each new hash is asked for once, then
 * again on `retryDelay`'s schedule (no sooner than a refusal's `Retry-After`) while the replies
 * are of another tip or fail: one request an ask, none while the page is hidden; a new hash, or the panel leaving, cancels what is pending. An answer of
 * unknown tip asks for nothing.
 */
export function DifficultyBars(props: {
  network: Network;
  /** The hash of the tip the answer shown is as of. */
  tip: Accessor<string | undefined>;
}) {
  const narrow = typeof matchMedia === "function" ? matchMedia("(max-width: 40em)") : undefined;
  const [phone, setPhone] = createSignal(narrow?.matches ?? false);
  if (narrow) {
    // Rotating a phone or resizing a window regroups the bars, as a reload would.
    const follow = (e: MediaQueryListEvent) => setPhone(e.matches);
    narrow.addEventListener("change", follow);
    onCleanup(() => narrow.removeEventListener("change", follow));
  }
  const all = () => periodBlocks(props.network);
  const spacing = () => blockSeconds(props.network);
  const perBar = () => ((phone() ? 2 : 1) * all()) / BARS;
  const [accepted, setAccepted] = createSignal<Accepted>();

  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onVisible: (() => void) | undefined;
  const cancel = () => {
    controller?.abort();
    controller = undefined;
    clearTimeout(timer);
    timer = undefined;
    if (onVisible) document.removeEventListener("visibilitychange", onVisible);
    onVisible = undefined;
  };
  /** Runs `f` now, or once the page is shown again. */
  const whenVisible = (f: () => void) => {
    if (!document.hidden) return f();
    onVisible = () => {
      if (document.hidden) return;
      if (onVisible) document.removeEventListener("visibilitychange", onVisible);
      onVisible = undefined;
      f();
    };
    document.addEventListener("visibilitychange", onVisible);
  };
  /** Ask number `asked + 1` for the times of `want`. */
  const ask = (want: string, asked: number) => {
    const c = new AbortController();
    controller = c;
    /** The next ask on the schedule, no sooner than a busy refusal's `Retry-After` says. */
    const again = (e?: unknown) => {
      if (c.signal.aborted) return;
      const wait = retryDelay(asked + 1);
      if (wait === undefined) return;
      const told = e instanceof ApiError ? (e.retryAfter ?? 0) * 1000 : 0;
      timer = setTimeout(() => whenVisible(() => ask(want, asked + 1)), Math.max(wait, told));
    };
    // One request an ask, each made only while the page is shown: this schedule is the only retry.
    fetchAppStamped<unknown>(props.network, "/difficulty/blocks", {
      signal: c.signal,
      once: true,
    }).then(
      ({ value, tip }) => {
        if (c.signal.aborted) return;
        if (isDifficultyBlocks(value, all()) && tip?.hash === want)
          setAccepted({ hash: want, blocks: value });
        else again();
      },
      (e: unknown) => again(e),
    );
  };
  // Keyed on the hash: the same tip answered again asks for nothing.
  createEffect(props.tip, (want) => {
    cancel();
    if (want !== undefined && untrack(accepted)?.hash !== want) whenVisible(() => ask(want, 0));
  });
  onCleanup(cancel);

  const bars = createMemo(() =>
    groupBars(drawable(accepted(), props.tip())?.intervals ?? [], perBar(), all()),
  );
  const height = (seconds: number) =>
    Math.max(STUB, (Math.min(top(spacing()), Math.max(0, seconds)) / top(spacing())) * HEIGHT);
  const width = () => Math.ceil(all() / perBar()) * SLOT;
  // The target is half way up whatever it is: the scale's top is twice it.
  const ten = HEIGHT / 2;

  return (
    <div class="home-diffbars">
      <svg
        class="home-diffbars__plot"
        viewBox={`0 0 ${width()} ${HEIGHT}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={barsSummary(bars(), perBar(), spacing())}
      >
        {/* By place: each new answer works out every bar afresh, and a bar is its slot. */}
        <For each={bars()} keyed={false}>
          {(b, i) => {
            const cut = () => offScale(b(), spacing());
            const h = () => {
              const average = b().average;
              return average === undefined ? STUB : cut() ? HEIGHT - CUT : height(average);
            };
            const tone = () => {
              const average = b().average;
              return average === undefined
                ? "home-diffbars__slot"
                : average < spacing()
                  ? "home-diffbars__bar home-diffbars__bar--fast"
                  : "home-diffbars__bar home-diffbars__bar--slow";
            };
            return (
              <>
                <rect class={tone()} x={i * SLOT} y={HEIGHT - h()} width={BAR} height={h()} />
                {/* Past the scale (always slower than the target): cut short, a gap, and a cap of
                    its colour at the top. */}
                {cut() ? (
                  <rect class="home-diffbars__cap" x={i * SLOT} y={0} width={BAR} height={CAP} />
                ) : undefined}
              </>
            );
          }}
        </For>
        <line class="home-diffbars__ten" x1={0} x2={width()} y1={ten} y2={ten} />
      </svg>
      <p class="home-diffbars__key">
        <span>
          <i class="home-diffbars__swatch home-diffbars__swatch--fast" aria-hidden="true" />
          Faster than {blockMinutes(props.network)} min
        </span>
        <span>
          <i class="home-diffbars__swatch home-diffbars__swatch--slow" aria-hidden="true" />
          Slower
        </span>
        <span>Each bar is {perBar()} blocks</span>
        {offScaleText(bars(), spacing()) ? (
          <span class="home-diffbars__off">{offScaleText(bars(), spacing())}</span>
        ) : undefined}
      </p>
    </div>
  );
}
