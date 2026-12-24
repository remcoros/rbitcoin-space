// The period's blocks woven by pool: a row a day (three hours over a day), each block a stripe in
// its pool's colour, in height order (docs/DESIGN.md "Mining").
import { createMemo, createSignal, For, Show } from "solid-js";
import { formatDay, formatMoment } from "../../components/chart/scale";
import { groupDigits } from "../../lib/format";
import { OTHER_POOLS, type Period, type WeaveRow, weaveMaxRows } from "./mining";

/** A row's label: its day (`25 Nov`), or its hour over a day (`15:00`). */
function rowLabel(start: number, seconds: number): string {
  return seconds < 86_400
    ? `${String(new Date(start * 1000).getUTCHours()).padStart(2, "0")}:00`
    : formatDay(start).replace(/ \d+$/, "");
}

/** Rows a period can take, so the weave's height is held before it loads. */
export function weaveRowsFor(p: Period, seconds: number): number {
  return weaveMaxRows(p.seconds ?? 0, seconds);
}

export function Weave(props: {
  /** The period's rows (`weaveRows`); undefined while they load. */
  rows: readonly WeaveRow[] | undefined;
  period: Period;
  seconds: number;
  /** A pool id's name, and its colour class: `1`–`12`, or `other`. */
  pool: (id: number) => { name: string; part: string };
}) {
  const rows = () => props.rows ?? [];
  /** The most blocks a row holds: the width every row's stripes are measured against. */
  const per = createMemo(() => rows().reduce((m, r) => Math.max(m, r.blocks.length), 1));
  const flat = createMemo(() => rows().flatMap((r, k) => r.blocks.map((b, i) => ({ b, k, i }))));
  const [picked, setPicked] = createSignal<number>();
  const at = () => {
    const n = flat().length;
    return n === 0 ? undefined : flat()[Math.min(picked() ?? n - 1, n - 1)];
  };
  // The first row is cut by the period's start, so its blocks end where the day does.
  const offset = (k: number) => {
    const r = rows()[k];
    return k === 0 && r && rows().length > 1 ? per() - r.blocks.length : 0;
  };
  // Thin rows for a month, from the start, so the height held while it loads is the right one.
  const many = () => weaveRowsFor(props.period, props.seconds) > 10;
  const label = (k: number) => {
    const r = rows()[k];
    if (!r) return "";
    // A month's rows are labelled on Mondays and the first, so the labels do not crowd.
    const monday = new Date(r.start * 1000).getUTCDay() === 1;
    return !many() || k === 0 || monday ? rowLabel(r.start, props.seconds) : "";
  };
  const reading = () => {
    const p = at();
    if (!p) return "";
    const [t, h, id] = p.b;
    return `Block ${groupDigits(h)}, ${props.pool(id).name}, ${formatMoment(t)}`;
  };
  const indexOf = (k: number, i: number) => {
    let n = 0;
    for (let r = 0; r < k; r++) n += rows()[r]?.blocks.length ?? 0;
    return n + i;
  };
  const point = (e: PointerEvent, k: number) => {
    const el = e.currentTarget;
    const r = rows()[k];
    if (!(el instanceof Element) || !r || r.blocks.length === 0) return;
    const box = el.getBoundingClientRect();
    const i = Math.floor(((e.clientX - box.left) / Math.max(1, box.width)) * per()) - offset(k);
    setPicked(indexOf(k, Math.max(0, Math.min(r.blocks.length - 1, i))));
  };
  const key = (e: KeyboardEvent) => {
    const p = at();
    if (!p) return;
    const n = flat().length;
    const now = indexOf(p.k, p.i);
    // The nearest row that way holding a block, in the same column where it reaches.
    const row = (step: -1 | 1) => {
      for (let k = p.k + step; k >= 0 && k < rows().length; k += step) {
        const r = rows()[k];
        if (!r || r.blocks.length === 0) continue;
        const col = p.i + offset(p.k) - offset(k);
        return indexOf(k, Math.max(0, Math.min(r.blocks.length - 1, col)));
      }
      return now;
    };
    const to: Record<string, number> = {
      ArrowLeft: now - 1,
      ArrowRight: now + 1,
      ArrowUp: row(-1),
      ArrowDown: row(1),
      Home: 0,
      End: n - 1,
    };
    const next = to[e.key];
    if (e.key === "Escape") setPicked(undefined);
    if (next === undefined) return;
    e.preventDefault();
    setPicked(Math.max(0, Math.min(n - 1, next)));
  };

  return (
    <div
      class={["mining-weave", { "mining-weave--many": many() }]}
      style={{ "--rows": String(weaveRowsFor(props.period, props.seconds)) }}
    >
      <Show when={flat().length > 0}>
        <div
          class="mining-weave__rows"
          tabindex="0"
          role="slider"
          aria-label={`Each block of ${props.period.words} by pool, a row ${props.seconds < 86_400 ? "every three hours" : "a day"}`}
          aria-valuemin={0}
          aria-valuemax={flat().length - 1}
          aria-valuenow={at() ? indexOf(at()?.k ?? 0, at()?.i ?? 0) : 0}
          aria-valuetext={reading()}
          onKeyDown={key}
          onPointerLeave={(e) => {
            if (e.pointerType !== "touch") setPicked(undefined);
          }}
        >
          <For each={rows()}>
            {(r, k) => (
              <>
                <span class="mining-weave__label num" aria-hidden="true">
                  {label(k())}
                </span>
                <svg
                  class="mining-weave__row"
                  viewBox={`0 0 ${per()} 1`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                  onPointerMove={(e) => point(e, k())}
                  onPointerDown={(e) => point(e, k())}
                >
                  <For each={r.blocks}>
                    {(b, i) => (
                      <rect
                        class={`mining-weave__p${props.pool(b[2]).part}`}
                        data-pool={
                          props.pool(b[2]).part === "other" ? OTHER_POOLS : props.pool(b[2]).name
                        }
                        x={offset(k()) + i() + 0.1}
                        width="0.8"
                        height="1"
                      />
                    )}
                  </For>
                  <Show when={picked() !== undefined && at()?.k === k()}>
                    <rect
                      class="mining-weave__on"
                      x={offset(k()) + (at()?.i ?? 0)}
                      width="1"
                      height="1"
                    />
                  </Show>
                </svg>
              </>
            )}
          </For>
        </div>
        <p class="mining-weave__reading num" aria-hidden="true">
          {reading()}
        </p>
      </Show>
    </div>
  );
}
