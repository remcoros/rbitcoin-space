import { useSearchParams } from "@solidjs/router";
import { createMemo, lazy, Loading as Pending, onSettled, Show } from "solid-js";
import { More } from "../../components/More";
import { Periods } from "../../components/Periods";
import { SectionHeader } from "../../components/SectionHeader";
import { Empty, ErrorState, Loading } from "../../components/States";
import { createRequest, fetchApp, isBusy, isNotFound } from "../../lib/api";
import { useNow } from "../../lib/clock";
import { formatUtc, groupDigits } from "../../lib/format";
import type { Network } from "../../lib/network";
import { Adoption, type Versions } from "./Adoption";
import { endpointChange } from "./endpoints";
import "./AddressBook.css";

const Chart = lazy(() => import("../../components/chart/Chart"));
const periods = [
  { id: "24h", label: "24 h", words: "24 hours" },
  { id: "7d", label: "7 d", words: "7 days" },
  { id: "30d", label: "30 d", words: "30 days" },
];

interface Coverage {
  observers: number;
  reporting: number;
  known: number;
  reached_v4: number;
  reached_v6: number;
  shared: number;
  matched: number;
}

interface Point {
  coverage?: Coverage;
  versions?: Versions;
  time: number;
  ipv4: number;
  ipv6: number;
  connected: number;
}
export interface Report {
  from: number;
  interval: number;
  expected: number;
  day_ago: Point | null;
  week_ago: Point | null;
  points: Point[];
}

const total = (p: Point) => p.ipv4 + p.ipv6;

export function AddressBook(props: { network: Network; coverage: boolean }) {
  const [search] = useSearchParams();
  const period = () => periods.find((p) => p.id === search["period"])?.id ?? "24h";
  const [request, { refetch }] = createRequest(period, async (id, signal) => {
    const data = await fetchApp<Report>(props.network, `/nodes/address-book?period=${id}`, {
      signal,
      once: true,
    });
    return { id, data };
  });
  // The last good report stays available only for the range it describes.
  const report = () => (request.latest?.id === period() ? request.latest.data : undefined);
  const latest = createMemo(() => {
    const points = request.latest?.data.points;
    return (props.coverage ? points?.filter((p) => p.coverage) : points)?.at(-1);
  });
  const name = () => (props.coverage ? "coverage" : "address book");
  const now = useNow();
  onSettled(() => {
    void Chart.preload();
    const refresh = () => {
      if (document.hidden || request.loading || isNotFound(request.error)) return;
      const data = report();
      if (latest() && data && Date.now() / 1000 < data.from + data.expected * data.interval) return;
      refetch();
    };
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  });
  const waiting = () => {
    const error = request.error;
    return isBusy(error) && error.status === 503 && /address book unavailable/i.test(error.message);
  };
  const failure = () => (
    <Show when={request.state === "errored"}>
      <Show
        when={isBusy(request.error)}
        fallback={
          <ErrorState
            title={
              props.coverage ? "Could not update coverage" : "Could not update the address book"
            }
            error={request.error}
            retry={refetch}
          />
        }
      >
        <div role="status">
          <Empty
            title={
              waiting()
                ? props.coverage
                  ? "Waiting for a coverage report"
                  : "Waiting for an address book report"
                : "The server is busy for a moment"
            }
          >
            <p>This page checks again every minute.</p>
            <button type="button" class="btn" onClick={refetch}>
              Try again
            </button>
          </Empty>
        </div>
      </Show>
    </Show>
  );
  return (
    <Show
      when={!isNotFound(request.error)}
      fallback={
        <Empty
          title={
            props.coverage
              ? "Coverage reports are off on this network"
              : "Address book reports are off on this network"
          }
        />
      }
    >
      <Show
        when={request.latest}
        fallback={
          <Show when={request.loading} fallback={failure()}>
            <div class="book__pending">
              <Loading label={`Loading ${name()} history`} />
            </div>
          </Show>
        }
      >
        <Show when={latest()}>
          {(point) => (
            <>
              <Show when={now() - point().time > 1800}>
                <p class="nodes__stale" role="status">
                  Updates delayed. Showing the last successful observation.
                </p>
              </Show>
              <Summary
                coverage={props.coverage ? point().coverage : undefined}
                latest={point()}
                day={request.latest?.data.day_ago}
                week={request.latest?.data.week_ago}
              />
            </>
          )}
        </Show>
        <section class="book__history">
          <SectionHeader title={props.coverage ? "Reachability history" : "Address book history"}>
            <Periods
              choices={periods}
              current={period()}
              fitted={false}
              href={(id) =>
                `/nodes?view=${props.coverage ? "coverage" : "address-book"}&period=${id}`
              }
            />
          </SectionHeader>
          {failure()}
          <Show
            when={report()}
            fallback={
              <Show when={request.loading}>
                <Loading label={`Loading ${name()} history`} />
              </Show>
            }
          >
            {(data) => (
              <Show
                when={latest()}
                fallback={
                  <div role="status">
                    <Empty title="No coverage snapshots in this period">
                      Choose another period or check back later.
                    </Empty>
                  </div>
                }
              >
                <History report={data()} coverage={props.coverage} />
              </Show>
            )}
          </Show>
        </section>
        <Show when={props.coverage && request.latest}>
          {(result) => (
            <Adoption
              current={result().id === period()}
              report={result().data}
              period={periods.find((p) => p.id === period())?.words ?? "24 hours"}
            />
          )}
        </Show>
        <Show
          when={props.coverage}
          fallback={
            <More>
              <p>
                This node counts each IPv4 or IPv6 address and port once. One node can have several
                endpoints. Entries can be stale, and the explorer never probes them.
              </p>
              <p>
                “Connected outbound” shows how many of those endpoints this node had connected to
                when it took the sample. The explorer publishes only counts.
              </p>
              <p>
                Changes compare the latest count with the same UTC quarter hour one day or one week
                earlier. A dash means that reading is missing. The chart and CSV use the start of
                each quarter hour.
              </p>
            </More>
          }
        >
          <More>
            <p>
              Each observer is a Bitcoin node run by the operator. Every 15 minutes the explorer
              combines their address books and established outbound connections. It counts each IPv4
              or IPv6 address and port once, including private addresses.
            </p>
            <p>
              One machine can have several endpoints. Some connections are absent from the address
              books. An entry without a connection has unknown reachability. The explorer never
              probes it.
            </p>
            <p>
              Software comes from the peer’s own description. Only recognized clients and numeric
              releases are shown. Protocol is the Bitcoin version number the peer reports. “Mixed”
              means observers disagreed about that endpoint. The eight largest groups are listed
              separately. Smaller groups are combined as “Remaining versions”.
            </p>
            <p>
              Fewer observers can lower the count. The chart and CSV show how many reported in each
              UTC quarter hour. Missing snapshots leave gaps.
            </p>
          </More>
        </Show>
      </Show>
    </Show>
  );
}

function Summary(props: {
  coverage: Coverage | undefined;
  latest: Point;
  day: Point | null | undefined;
  week: Point | null | undefined;
}) {
  const ipv4 = () => props.coverage?.reached_v4 ?? props.latest.ipv4;
  const ipv6 = () => props.coverage?.reached_v6 ?? props.latest.ipv6;
  const count = () => ipv4() + ipv6();
  const change = (base: Point | null | undefined) =>
    base ? endpointChange(count(), total(base)) : "—";
  return (
    <section class="book">
      <SectionHeader title={props.coverage ? "Endpoints reached" : "Known endpoints"}>
        Observed {formatUtc(props.latest.time)}
      </SectionHeader>
      <div class="book__snapshot">
        <div>
          <strong class="num">{groupDigits(count())}</strong>
          <div class="book__split" aria-hidden="true">
            <Show when={ipv4() > 0}>
              <span style={{ "--count": ipv4() }} />
            </Show>
            <Show when={ipv6() > 0}>
              <span class="book__v6" style={{ "--count": ipv6() }} />
            </Show>
          </div>
          <div class="book__key">
            <span>
              IPv4 <b>{groupDigits(ipv4())}</b>
            </span>
            <span>
              IPv6 <b>{groupDigits(ipv6())}</b>
            </span>
          </div>
        </div>
        <Show
          when={props.coverage}
          fallback={
            <dl>
              <div>
                <dt>Connected outbound</dt>
                <dd>{groupDigits(props.latest.connected)}</dd>
              </div>
              <div>
                <dt>24-hour change</dt>
                <dd>{change(props.day)}</dd>
              </div>
              <div>
                <dt>7-day change</dt>
                <dd>{change(props.week)}</dd>
              </div>
            </dl>
          }
        >
          {(c) => (
            <dl>
              <div>
                <dt>Observers reporting</dt>
                <dd>
                  {c().reporting} of {c().observers}
                </dd>
              </div>
              <div>
                <dt>Reached by multiple observers</dt>
                <dd>{c().reporting > 1 ? groupDigits(c().shared) : "—"}</dd>
              </div>
              <div>
                <dt>Address book entries reached</dt>
                <dd>
                  {groupDigits(c().matched)} of {groupDigits(c().known)}
                </dd>
              </div>
            </dl>
          )}
        </Show>
      </div>
      <Show when={props.coverage && props.coverage.reporting < props.coverage.observers}>
        <p class="nodes__stale" role="status">
          Partial coverage. Missing observers may affect the count.
        </p>
      </Show>
    </section>
  );
}

function History(props: { report: Report; coverage: boolean }) {
  const snapshots = createMemo(() =>
    props.report.points.flatMap((p) => (p.coverage ? [p.coverage] : [])),
  );
  const partial = createMemo(() => snapshots().filter((c) => c.reporting < c.observers).length);
  const points = createMemo(() =>
    props.coverage ? props.report.points.filter((p) => p.coverage) : props.report.points,
  );
  const times = createMemo(() =>
    points().map((p) => Math.floor(p.time / props.report.interval) * props.report.interval),
  );
  const totals = createMemo(() =>
    props.coverage
      ? snapshots().map((c) => c.reached_v4 + c.reached_v6)
      : points().map((p) => total(p)),
  );
  const notes = createMemo(() =>
    props.coverage
      ? [
          { name: "IPv4", values: snapshots().map((c) => c.reached_v4), format: groupDigits },
          { name: "IPv6", values: snapshots().map((c) => c.reached_v6), format: groupDigits },
          {
            name: "Shared",
            values: snapshots().map((c) => (c.reporting > 1 ? c.shared : null)),
            format: groupDigits,
          },
          { name: "Matched", values: snapshots().map((c) => c.matched), format: groupDigits },
          { name: "Known", values: snapshots().map((c) => c.known), format: groupDigits },
          { name: "Reporting", values: snapshots().map((c) => c.reporting), format: groupDigits },
          { name: "Configured", values: snapshots().map((c) => c.observers), format: groupDigits },
        ]
      : [
          { name: "IPv4", values: props.report.points.map((p) => p.ipv4), format: groupDigits },
          { name: "IPv6", values: props.report.points.map((p) => p.ipv6), format: groupDigits },
          {
            name: "Outbound",
            values: props.report.points.map((p) => p.connected),
            format: groupDigits,
          },
        ],
  );
  const axis = createMemo(() => {
    const low = Math.min(...totals());
    const high = Math.max(...totals());
    if (high - low >= 4) return { format: groupDigits };
    const start = Math.max(0, Math.floor((low + high) / 2) - 2);
    return { format: groupDigits, domain: [start, start + 4] as const };
  });
  return (
    <>
      <Pending fallback={<Loading label="Loading the chart" />}>
        <Chart
          label={props.coverage ? "IP endpoints reached" : "Known IP endpoints"}
          height={230}
          view={`${props.coverage}-${props.report.expected}`}
          domain={[
            props.report.from,
            props.report.from + (props.report.expected - 1) * props.report.interval,
          ]}
          dataFrom={times().length > 1 ? times()[0] : undefined}
          x={times()}
          left={axis()}
          gap={props.report.interval}
          time={(time) => formatUtc(time, false)}
          series={[
            {
              name: props.coverage ? "Reached" : "Known",
              values: totals(),
              draw: "line",
              marks: true,
              format: groupDigits,
            },
          ]}
          notes={notes()}
        />
      </Pending>
      <p>
        {groupDigits(points().length)} of {groupDigits(props.report.expected)} quarter hours
        sampled.{" "}
        <Show when={props.coverage && partial() > 0}>
          All observers reported in {groupDigits(points().length - partial())} of those.{" "}
        </Show>
        {points().length === 1
          ? "The dot marks the only reading in this period."
          : "Missing readings leave gaps."}
      </p>
    </>
  );
}
