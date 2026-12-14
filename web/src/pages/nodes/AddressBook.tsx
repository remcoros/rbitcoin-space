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
import { endpointChange } from "./endpoints";
import "./AddressBook.css";

const Chart = lazy(() => import("../../components/chart/Chart"));
const periods = [
  { id: "24h", label: "24 h", words: "24 hours" },
  { id: "7d", label: "7 d", words: "7 days" },
  { id: "30d", label: "30 d", words: "30 days" },
];

interface Point {
  time: number;
  ipv4: number;
  ipv6: number;
  connected: number;
}
interface Report {
  from: number;
  interval: number;
  expected: number;
  day_ago: Point | null;
  week_ago: Point | null;
  points: Point[];
}

const total = (p: Point) => p.ipv4 + p.ipv6;

export function AddressBook(props: { network: Network }) {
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
  const latest = () => request.latest?.data.points.at(-1);
  const now = useNow();
  onSettled(() => {
    void Chart.preload();
    const refresh = () => {
      if (document.hidden || request.loading || isNotFound(request.error)) return;
      const data = report();
      if (data && Date.now() / 1000 < data.from + data.expected * data.interval) return;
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
            title="Could not update the address book"
            error={request.error}
            retry={refetch}
          />
        }
      >
        <div role="status">
          <Empty
            title={
              waiting() ? "Waiting for an address book report" : "The server is busy for a moment"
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
      fallback={<Empty title="Address book reports are off on this network" />}
    >
      <Show
        when={latest()}
        fallback={
          <Show when={request.loading} fallback={failure()}>
            <div class="book__pending">
              <Loading label="Loading address book history" />
            </div>
          </Show>
        }
      >
        {(point) => (
          <>
            <Show when={now() - point().time > 1800}>
              <p class="nodes__stale" role="status">
                Updates delayed. Showing the last successful observation.
              </p>
            </Show>
            <Summary
              latest={point()}
              day={request.latest?.data.day_ago}
              week={request.latest?.data.week_ago}
            />
            <section class="book__history">
              <SectionHeader title="Address book history">
                <Periods
                  choices={periods}
                  current={period()}
                  fitted={false}
                  href={(id) => `/nodes?view=address-book&period=${id}`}
                />
              </SectionHeader>
              {failure()}
              <Show
                when={report()}
                fallback={
                  <Show when={request.loading}>
                    <Loading label="Loading address book history" />
                  </Show>
                }
              >
                {(data) => <History report={data()} />}
              </Show>
            </section>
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
          </>
        )}
      </Show>
    </Show>
  );
}

function Summary(props: {
  latest: Point;
  day: Point | null | undefined;
  week: Point | null | undefined;
}) {
  const count = () => total(props.latest);
  const change = (base: Point | null | undefined) =>
    base ? endpointChange(count(), total(base)) : "—";
  return (
    <section class="book">
      <SectionHeader title="Known endpoints">Observed {formatUtc(props.latest.time)}</SectionHeader>
      <div class="book__snapshot">
        <div>
          <strong class="num">{groupDigits(count())}</strong>
          <div class="book__split" aria-hidden="true">
            <Show when={props.latest.ipv4 > 0}>
              <span style={{ "--count": props.latest.ipv4 }} />
            </Show>
            <Show when={props.latest.ipv6 > 0}>
              <span class="book__v6" style={{ "--count": props.latest.ipv6 }} />
            </Show>
          </div>
          <div class="book__key">
            <span>
              IPv4 <b>{groupDigits(props.latest.ipv4)}</b>
            </span>
            <span>
              IPv6 <b>{groupDigits(props.latest.ipv6)}</b>
            </span>
          </div>
        </div>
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
      </div>
    </section>
  );
}

function History(props: { report: Report }) {
  const times = createMemo(() =>
    props.report.points.map(
      (p) => Math.floor(p.time / props.report.interval) * props.report.interval,
    ),
  );
  const totals = createMemo(() => props.report.points.map(total));
  const notes = createMemo(() => [
    { name: "IPv4", values: props.report.points.map((p) => p.ipv4), format: groupDigits },
    { name: "IPv6", values: props.report.points.map((p) => p.ipv6), format: groupDigits },
    {
      name: "Outbound",
      values: props.report.points.map((p) => p.connected),
      format: groupDigits,
    },
  ]);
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
          label="Known IP endpoints"
          height={230}
          view={String(props.report.expected)}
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
            { name: "Known", values: totals(), draw: "line", marks: true, format: groupDigits },
          ]}
          notes={notes()}
        />
      </Pending>
      <p>
        {groupDigits(props.report.points.length)} of {groupDigits(props.report.expected)} quarter
        hours sampled.{" "}
        {props.report.points.length === 1
          ? "The dot at the right marks the only reading in this period."
          : "Missing readings leave gaps."}
      </p>
    </>
  );
}
