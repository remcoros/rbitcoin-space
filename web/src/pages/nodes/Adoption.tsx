import { createMemo, createSignal, For, lazy, Loading as Pending, Show } from "solid-js";
import { SectionHeader } from "../../components/SectionHeader";
import { Loading } from "../../components/States";
import { formatUtc, groupDigits } from "../../lib/format";
import type { Report } from "./AddressBook";
import "./Adoption.css";

const Chart = lazy(() => import("../../components/chart/Chart"));
const remaining = "Remaining versions";

export interface Versions {
  software: Record<string, number>;
  protocol: Record<string, number>;
}

function percent(value: number) {
  if (value > 0 && value < 0.05) return "<0.1%";
  if (value < 100 && value >= 99.95) return ">99.9%";
  return `${value.toFixed(1)}%`;
}

export function Adoption(props: { report: Report; period: string; current: boolean }) {
  const [kind, setKind] = createSignal<keyof Versions>("software");
  const [picked, setPicked] = createSignal<string>();
  const readings = createMemo(() =>
    props.report.points.flatMap((p) => {
      if (!p.coverage || !p.versions || p.coverage.reached_v4 + p.coverage.reached_v6 === 0)
        return [];
      const c = p.coverage;
      return [
        {
          time: p.time,
          reached: c.reached_v4 + c.reached_v6,
          reporting: c.reporting,
          counts: p.versions[kind()],
        },
      ];
    }),
  );
  const latest = createMemo(() => readings().at(-1));
  const rows = createMemo(() => {
    const counts = latest()?.counts ?? {};
    const names = Object.keys(counts);
    names.sort((a, b) => {
      if (a === remaining || b === remaining)
        return Number(a === remaining) - Number(b === remaining);
      return (counts[b] ?? 0) - (counts[a] ?? 0) || a.localeCompare(b);
    });
    return names;
  });
  const selected = () => {
    const name = picked();
    return name && rows().includes(name) ? name : rows()[0];
  };
  const title = () => (kind() === "protocol" ? `Protocol ${selected()}` : (selected() ?? ""));
  const plot = createMemo(() => {
    const name = selected();
    const times: number[] = [];
    const shares: number[] = [];
    const counts: number[] = [];
    const totals: number[] = [];
    const reporting: number[] = [];
    const step = props.report.interval;
    for (const p of readings()) {
      if (!name) continue;
      const count = p.counts[name];
      // An unlisted release can be in the long tail. Only a complete distribution proves zero.
      if (count === undefined && p.counts[remaining] !== undefined) continue;
      times.push(Math.floor(p.time / step) * step);
      shares.push((100 * (count ?? 0)) / p.reached);
      counts.push(count ?? 0);
      totals.push(p.reached);
      reporting.push(p.reporting);
    }
    return {
      times,
      shares,
      notes: [
        { name: "Count", values: counts, format: groupDigits },
        { name: "Reached", values: totals, format: groupDigits },
        { name: "Reporting", values: reporting, format: groupDigits },
      ],
    };
  });
  return (
    <Show when={props.current && latest()}>
      {(sample) => (
        <section class="adoption">
          <SectionHeader title="Version adoption">
            <button
              type="button"
              class="nodes__switch tap"
              onClick={() => {
                setPicked(undefined);
                setKind(kind() === "software" ? "protocol" : "software");
              }}
            >
              {kind() === "software" ? "Show protocol versions" : "Show software versions"}
            </button>
          </SectionHeader>
          <div class="adoption__body">
            <div>
              <h3>{kind() === "software" ? "Software" : "Bitcoin protocol"}</h3>
              <p>
                {groupDigits(sample().reached)} reached · {formatUtc(sample().time)}
              </p>
              <For each={rows()}>
                {(name) => {
                  const count = () => sample().counts[name] ?? 0;
                  const share = () => (100 * count()) / sample().reached;
                  return (
                    <button
                      type="button"
                      class="nodes__rank"
                      aria-pressed={name === selected() ? "true" : "false"}
                      disabled={name === remaining}
                      onClick={() => setPicked(name)}
                    >
                      <span>{name}</span>
                      <span class="nodes__bar" aria-hidden="true">
                        <span style={{ "--share": `${share()}%` }} />
                      </span>
                      <span class="mono">{groupDigits(count())}</span>
                      <span class="mono">{percent(share())}</span>
                    </button>
                  );
                }}
              </For>
            </div>
            <div>
              <h3 aria-live="polite">{title()}</h3>
              <p>Share of endpoints reached over {props.period}</p>
              <Pending fallback={<Loading label="Loading adoption trend" />}>
                <Chart
                  label={`${title()} adoption over ${props.period}`}
                  view={`${kind()}-${selected()}-${props.report.expected}`}
                  height={200}
                  domain={[
                    props.report.from,
                    props.report.from + (props.report.expected - 1) * props.report.interval,
                  ]}
                  x={plot().times}
                  left={{ format: (v) => `${v}%`, domain: [0, 100] }}
                  gap={props.report.interval}
                  time={(t) => formatUtc(t, false)}
                  series={[
                    {
                      name: title(),
                      rawUnit: "%",
                      values: plot().shares,
                      draw: "line",
                      marks: true,
                      format: percent,
                    },
                  ]}
                  notes={plot().notes}
                />
              </Pending>
            </div>
          </div>
          <p>
            Select a version to see its trend. Gaps mark missing readings, no connections or
            versions grouped into the remainder.
          </p>
        </section>
      )}
    </Show>
  );
}
