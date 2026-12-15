import { createMemo, createSignal, For, Show } from "solid-js";
import { formatUtc, groupDigits } from "../../lib/format";
import { percent } from "./endpoints";
import { byCountry, byNetwork, type Population, type GeographyReport } from "./distribution";
import world from "./world.json";

const shapes: Record<string, string> = world;
const outlines = Object.entries(shapes);
const legend = ["None", "<0.5%", "0.5–2%", "2–5%", "5–10%", "10%+"];
function band(share: number) {
  if (share === 0) return 0;
  if (share < 0.5) return 1;
  if (share < 2) return 2;
  if (share < 5) return 3;
  return share < 10 ? 4 : 5;
}
function change(count: number, previous: number | undefined) {
  if (previous === undefined) return "—";
  return (count > previous ? "+" : "") + groupDigits(count - previous);
}

export function Atlas(props: {
  report: GeographyReport;
  snapshot: NonNullable<GeographyReport["latest"]>;
  population: Population;
  choose: (p: Population) => void;
}) {
  const [weekly, setWeekly] = createSignal(false);
  const [networks, setNetworks] = createSignal(false);
  const [all, setAll] = createSignal(false);
  const [picked, setPicked] = createSignal<string>();
  const [hover, setHover] = createSignal<string>();
  function pick(code: string) {
    setHover(undefined);
    setPicked(code);
  }
  const current = () => props.snapshot[props.population];
  const previous = () =>
    (weekly() ? props.report.week_ago : props.report.day_ago)?.[props.population];
  const countries = createMemo(() => byCountry(current(), previous()));
  const alphabetic = createMemo(() => {
    const list = [...countries()];
    list.sort((a, b) => a.label.localeCompare(b.label));
    return list;
  });
  const total = createMemo(() =>
    countries().reduce((sum, r) => sum + r.count, current().unknown_country),
  );
  const share = (n: number) => (total() === 0 ? 0 : (100 * n) / total());
  const rows = createMemo(() => (networks() ? byNetwork(current(), previous()) : countries()));
  const visible = createMemo(() => (all() ? rows() : rows().slice(0, 6)));
  const selected = createMemo(
    () => countries().find((r) => r.code === (hover() ?? picked())) ?? countries()[0],
  );
  const known = () => props.population === "known";
  const unknown = () => (networks() ? current().unknown_network : current().unknown_country);
  const title = () => (networks() ? "networks" : "countries");
  return (
    <div class="geo">
      <section class="panel geo__map">
        <div class="geo__line">
          <h2>
            <strong>{groupDigits(total())}</strong> {props.population}{" "}
            {total() === 1 ? "endpoint" : "endpoints"}
          </h2>
          <div class="geo__toggle" role="group" aria-label="Endpoint set">
            <For each={["known", "reached"] as const}>
              {(p) => (
                <button
                  type="button"
                  aria-pressed={p === props.population ? "true" : "false"}
                  onClick={() => props.choose(p)}
                >
                  {p === "known" ? "Known" : "Reached"}
                </button>
              )}
            </For>
          </div>
        </div>
        <p>
          {countries().length} {countries().length === 1 ? "country" : "countries"} ·{" "}
          {groupDigits(current().unknown_country)} unknown{" "}
          {current().unknown_country === 1 ? "location" : "locations"}.{" "}
          {known() ? "Some addresses may be unreachable." : "Outbound connections at this reading."}
        </p>
        <svg
          class="geo__world"
          viewBox="0 0 1000 456"
          aria-hidden="true"
          onPointerLeave={() => setHover(undefined)}
        >
          <path
            class="geo__grid"
            d="M40 155H960M20 215H980M5 272H995M25 332H975M65 390H935M500 38V436M419 40Q409 252 418 424M580 40Q591 252 582 424M350 40Q319 252 341 424M650 40Q681 252 659 424M272 40Q229 252 264 424M728 40Q771 252 736 424M200 40Q119 252 186 424M800 40Q881 252 814 424M128 40Q25 252 108 424M872 40Q975 252 892 424"
          />
          <For each={outlines}>
            {([code, path]) => {
              const count = () => current().countries[code] ?? 0;
              return (
                <path
                  d={path}
                  data-band={band(share(count()))}
                  onPointerEnter={(e) => {
                    if (e.pointerType === "mouse") setHover(count() ? code : undefined);
                  }}
                  onClick={() => {
                    if (count()) pick(code);
                  }}
                />
              );
            }}
          </For>
          <path class="geo__outline" d={shapes[selected()?.code ?? ""] ?? ""} />
        </svg>
        <div class="geo__legend">
          <For each={legend}>
            {(label, i) => (
              <span>
                <i data-band={i()} />
                {label}
              </span>
            )}
          </For>
        </div>
        <div class="geo__line geo__pick">
          <Show when={selected()} fallback={<span>No country data for these endpoints</span>}>
            {(row) => (
              <>
                <select
                  aria-label="Country on map"
                  value={row().code}
                  onChange={(e) => pick(e.currentTarget.value)}
                >
                  <For each={alphabetic()} keyed={(r) => r.code}>
                    {(r) => <option value={r().code}>{r().label}</option>}
                  </For>
                </select>
                <span class="mono" aria-live="polite">
                  {groupDigits(row().count)} · {percent(share(row().count))}
                </span>
              </>
            )}
          </Show>
        </div>
        <p
          class={[
            "geo__time",
            { geo__partial: props.snapshot.reporting < props.snapshot.observers },
          ]}
        >
          {props.snapshot.reporting < props.snapshot.observers ? "Partial coverage · " : ""}
          {props.snapshot.reporting} of {props.snapshot.observers} observers ·{" "}
          {formatUtc(props.snapshot.time, false)}
        </p>
      </section>
      <section class="panel geo__ranks" aria-label="Endpoint rankings">
        <div class="geo__line">
          <div class="geo__tabs" role="group" aria-label="Rank by">
            <For each={["Countries", "Networks"]}>
              {(label) => (
                <button
                  type="button"
                  aria-pressed={networks() === (label === "Networks") ? "true" : "false"}
                  onClick={() => {
                    setNetworks(label === "Networks");
                    setAll(false);
                  }}
                >
                  {label}
                </button>
              )}
            </For>
          </div>
          <select
            aria-label="Compare counts with"
            onChange={(e) => setWeekly(e.currentTarget.value === "week")}
          >
            <option value="day">vs. 24h ago</option>
            <option value="week">vs. 7d ago</option>
          </select>
        </div>
        <div class="geo__row geo__labels">
          <span>{networks() ? "Network" : "Country"}</span>
          <span>Endpoints</span>
          <span>Share</span>
          <span>Change</span>
        </div>
        <ol>
          <For each={visible()} keyed={(r) => r.key}>
            {(row) => {
              const cells = () => (
                <>
                  <span>
                    {row().label}
                    <span class="nodes__bar" aria-hidden="true">
                      <span
                        style={{ "--share": `${(100 * row().count) / (rows()[0]?.count ?? 1)}%` }}
                      />
                    </span>
                  </span>
                  <span class="mono">{groupDigits(row().count)}</span>
                  <span class="mono">{percent(share(row().count))}</span>
                  <span class="mono">{change(row().count, row().previous)}</span>
                </>
              );
              return (
                <li>
                  <Show when={row().code} fallback={<div class="geo__row">{cells()}</div>}>
                    <button
                      class="geo__row"
                      type="button"
                      aria-pressed={row().code === selected()?.code ? "true" : "false"}
                      onClick={() => pick(row().code)}
                    >
                      {cells()}
                    </button>
                  </Show>
                </li>
              );
            }}
          </For>
        </ol>
        <Show when={networks() && current().other_networks > 0}>
          <p>
            {groupDigits(current().other_networks)}{" "}
            {current().other_networks === 1 ? "endpoint" : "endpoints"} on networks outside the top
            32.
          </p>
        </Show>
        <div class="geo__line geo__foot">
          <span>
            {groupDigits(unknown())} with unknown {networks() ? "network" : "location"}
          </span>
          <Show when={rows().length > 6}>
            <button
              type="button"
              class="nodes__switch tap"
              aria-expanded={all() ? "true" : "false"}
              onClick={() => setAll(!all())}
            >
              {all() ? "Show fewer" : `Show all ${rows().length} ${title()}`}
            </button>
          </Show>
        </div>
      </section>
    </div>
  );
}
