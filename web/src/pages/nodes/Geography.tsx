import { createMemo, createSignal, For, lazy, Loading as Pending, onSettled, Show } from "solid-js";
import { More } from "../../components/More";
import { Periods } from "../../components/Periods";
import { SectionHeader } from "../../components/SectionHeader";
import { Empty, Loading } from "../../components/States";
import { isNotFound } from "../../lib/api";
import { useNow } from "../../lib/clock";
import { formatUtc, groupDigits } from "../../lib/format";
import type { Network } from "../../lib/network";
import { createReport, periods } from "./reports";
import { concentration, type GeographyReport, type Population } from "./distribution";
import { Atlas } from "./Atlas";
import { Credits } from "./Credits";
import "./Geography.css";

const Chart = lazy(() => import("../../components/chart/Chart"));

export default function Geography(props: { network: Network }) {
  const [population, setPopulation] = createSignal<Population>("known");
  const { request, period, report, failure } = createReport<GeographyReport>(
    () => props.network,
    "geography",
    () => "geography",
    (data) => data.latest !== null,
  );
  const now = useNow();
  onSettled(() => {
    void Chart.preload();
  });
  return (
    <Show
      when={!isNotFound(request.error)}
      fallback={<Empty title="Geography reports are off on this network" />}
    >
      <Show
        when={request.latest}
        fallback={
          <Show when={request.loading} fallback={failure()}>
            <div class="book__pending">
              <Loading label="Loading geography" />
            </div>
          </Show>
        }
      >
        {(result) => (
          <>
            <Show when={result().data.latest}>
              {(sample) => (
                <>
                  <Show when={now() - sample().time > 1800}>
                    <p class="nodes__stale" role="status">
                      Updates delayed. Showing the last successful observation.
                    </p>
                  </Show>
                  <Atlas
                    current={sample()[population()]}
                    set={population()}
                    note={
                      population() === "known"
                        ? "Some addresses may be unreachable."
                        : "Outbound connections at this reading."
                    }
                    earlier={{
                      day: result().data.day_ago?.[population()],
                      week: result().data.week_ago?.[population()],
                    }}
                    control={
                      <div class="geo__toggle" role="group" aria-label="Endpoint set">
                        <For each={["known", "reached"] as const}>
                          {(p) => (
                            <button
                              type="button"
                              aria-pressed={p === population() ? "true" : "false"}
                              onClick={() => setPopulation(p)}
                            >
                              {p === "known" ? "Known" : "Reached"}
                            </button>
                          )}
                        </For>
                      </div>
                    }
                    foot={
                      <p
                        class={[
                          "geo__time",
                          { geo__partial: sample().reporting < sample().observers },
                        ]}
                      >
                        {sample().reporting < sample().observers ? "Partial coverage · " : ""}
                        {sample().reporting} of {sample().observers} observers ·{" "}
                        {formatUtc(sample().time, false)}
                      </p>
                    }
                  />
                </>
              )}
            </Show>
            <section class="book__history">
              <SectionHeader title="Endpoint concentration">
                <Periods
                  choices={periods}
                  current={period()}
                  fitted={false}
                  href={(id) => `/nodes?view=geography&period=${id}`}
                />
              </SectionHeader>
              {failure()}
              <Show
                when={report()}
                fallback={
                  <Show when={request.loading}>
                    <Loading label="Loading concentration history" />
                  </Show>
                }
              >
                {(data) => (
                  <Show
                    when={data().latest}
                    fallback={
                      <div role="status">
                        <Empty title="No geography snapshots in this period">
                          Try a longer period or check again after the next quarter hour.
                        </Empty>
                      </div>
                    }
                  >
                    <Trend report={data()} population={population()} period={period()} />
                  </Show>
                )}
              </Show>
            </section>
            <More label="How to read these figures">
              <p>
                Each IP address and port counts once across reporting observers. Known covers their
                combined address books. Reached covers outbound connections at the time of sampling.
                An observer can reach an endpoint outside those books.
              </p>
              <p>
                IP locations are approximate. Some small territories appear only in the list.
                Networks are autonomous systems identified by AS number. The registered organization
                may differ from the hosting provider.
              </p>
              <p>
                Shares include endpoints with unknown locations or networks. Change compares
                endpoint counts in the same quarter hour one day or one week earlier. A dash means
                the earlier reading is missing or the network could have been outside the top 32.
                Changes in observers or database editions can affect comparisons.
              </p>
            </More>
            <Credits edition={result().data.latest?.edition} />
          </>
        )}
      </Show>
    </Show>
  );
}

function Trend(props: { report: GeographyReport; population: Population; period: string }) {
  const plot = createMemo(() => concentration(props.report, props.population));
  const partial = createMemo(
    () => props.report.points.filter((p) => p.reporting < p.observers).length,
  );
  return (
    <>
      <Pending fallback={<Loading label="Loading concentration chart" />}>
        <Chart
          label={`Concentration of ${props.population} endpoints over ${props.period}`}
          view={`${props.population}-${props.period}`}
          height={200}
          domain={[
            props.report.from,
            props.report.from + (props.report.expected - 1) * props.report.interval,
          ]}
          gap={props.report.interval}
          x={plot().times}
          time={(t) => formatUtc(t, false)}
          left={{ domain: [0, 100], format: (v) => `${v}%` }}
          series={plot().series}
          notes={plot().notes}
        />
      </Pending>
      <p>
        {groupDigits(plot().times.length)} of {groupDigits(props.report.expected)} quarter hours
        sampled
        {partial() > 0 ? ` · ${groupDigits(partial())} with partial coverage` : ""}. Gaps mark
        missing readings or no {props.population} endpoints.
      </p>
    </>
  );
}
