import { useSearchParams } from "@solidjs/router";
import { Link } from "../../components/Link";
import { describeSeries, formatDay } from "../../components/chart/scale";
import { createMemo, createSignal, For, lazy, Loading as Pending, onSettled, Show } from "solid-js";
import { type Column, DataTable } from "../../components/DataTable";
import { More } from "../../components/More";
import { Pagination } from "../../components/Pagination";
import { SectionHeader } from "../../components/SectionHeader";
import { Empty, ErrorState, Loading } from "../../components/States";
import { createRequest, fetchApp, isNotFound } from "../../lib/api";
import { useNow } from "../../lib/clock";
import { formatInterval, formatUtc, groupDigits } from "../../lib/format";
import type { Network } from "../../lib/network";
import { useNetwork, usePageTitle } from "../../lib/page";
import { loadConfig } from "../../lib/config";
import { AddressBook } from "./AddressBook";
import { endpointChange } from "./endpoints";
import { Scope } from "./Scope";
import "./NodesPage.css";

const Geography = lazy(() => import("./Geography"));
const Chart = lazy(() => import("../../components/chart/Chart"));
const ages = ["Under 5 min", "5–30 min", "30 min–2 h", "2–12 h", "12–24 h", "1 day or more"];

interface Peer {
  network: string;
  transport: string;
  inbound: boolean;
  client: string;
  release: string | null;
  minutes: number;
}
interface Count {
  time: number;
  inbound: number;
  outbound: number;
}
interface Endpoints {
  ipv4: number;
  ipv6: number;
}
interface Day extends Endpoints {
  start: number;
}
interface Observation extends Endpoints {
  first: number;
  hours: number[];
  clients: Record<string, number>;
  days: Day[];
  partial_days?: (Day & { minutes: number })[];
  recovery?: boolean;
}
interface Summary {
  observation?: Observation;
  time: number;
  total: number;
  clients: Record<string, number>;
  versions: Record<string, number>;
  networks: Record<string, number>;
  v2: number;
  ages: number[];
  history: Count[];
}
interface Snapshot {
  summary: Summary;
  peers: Peer[];
  page: number;
  pages: number;
}

const columns: Column<Peer>[] = [
  {
    header: "Reported software",
    short: "Software",
    cell: (p) => (
      <>
        {p.client}
        <Show when={p.release}>{(v) => <span class="nodes__version mono">{v()}</span>}</Show>
      </>
    ),
  },
  {
    header: "Network",
    cell: (p) => (
      <>
        {p.network}
        <span class="nodes__transport">{p.transport}</span>
      </>
    ),
  },
  { header: "Direction", cell: (p) => (p.inbound ? "Inbound" : "Outbound") },
  {
    header: "Age",
    numeric: true,
    cell: (p) => (p.minutes === 0 ? "<1 min" : formatInterval(p.minutes * 60)),
  },
];

export default function NodesPage() {
  usePageTitle(() => "Bitcoin nodes");
  const network = useNetwork();
  return (
    <Show when={network()} keyed>
      {(n) => <Observations network={n} />}
    </Show>
  );
}

function Observations(props: { network: Network }) {
  const [search] = useSearchParams();
  const [config] = createRequest(() => true, loadConfig);
  const offersBook = () => config.latest?.observatory?.includes(props.network) === true;
  const coverage = () => search["view"] === "coverage";
  const geography = () => search["view"] === "geography";
  const addressBook = () => search["view"] === "address-book";
  const reportView = () => geography() || coverage() || addressBook();
  const [page, setPage] = createSignal(1);
  // A direct report visit needs one peer snapshot to discover the Network tab.
  const [request, { refetch }] = createRequest(
    () => [page(), reportView()] as const,
    ([n, once], signal) => fetchApp<Snapshot>(props.network, `/nodes?page=${n}`, { signal, once }),
  );
  const now = useNow();
  const daily = () =>
    search["view"] === "network" ? request.latest?.summary.observation : undefined;
  onSettled(() => {
    if (search["view"] === "network") void Chart.preload();
    const refresh = () => {
      if (reportView() || document.hidden || request.loading || isNotFound(request.error)) return;
      // The server may have clamped a page that disappeared between observations.
      const shown = request.latest?.page;
      if (request.state === "ready" && shown !== undefined && shown !== page()) setPage(shown);
      else refetch();
    };
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  });
  return (
    <div class="wrap nodes">
      <header class="nodes__head">
        <div>
          <h1>Bitcoin nodes</h1>
          <p>
            {geography()
              ? "Country and network estimates for endpoints seen by this explorer’s observers."
              : coverage()
                ? "Outbound Bitcoin connections seen by the reporting nodes. Worldwide reachability is unknown."
                : addressBook()
                  ? "IP addresses and ports known to this node. Some may be unreachable."
                  : daily()
                    ? "Distinct outbound IP endpoints sampled by this node. Short connections can be missed."
                    : "Peers connected to this explorer’s node. Each connection counts once."}
          </p>
        </div>
        <div class="nodes__aside">
          <Scope network={props.network} current="local" />
          <Show when={!reportView() && request.latest}>
            {(data) => <p>Observed {formatUtc(data().summary.time)}</p>}
          </Show>
        </div>
      </header>
      <Show
        when={offersBook() || reportView() || request.latest?.summary.observation !== undefined}
      >
        <nav class="nodes__views" aria-label="Bitcoin node views">
          <Link href="/nodes" aria-current={!daily() && !reportView() ? "page" : "false"}>
            Connected peers
          </Link>
          <Show when={offersBook() || reportView()}>
            <Link href="/nodes?view=coverage" aria-current={coverage() ? "page" : "false"}>
              Coverage
            </Link>
            <Link href="/nodes?view=address-book" aria-current={addressBook() ? "page" : "false"}>
              Address book
            </Link>
            <Link href="/nodes?view=geography" aria-current={geography() ? "page" : "false"}>
              Geography
            </Link>
          </Show>
          <Show
            when={request.latest?.summary.observation}
            fallback={
              <Show when={reportView()}>
                <span aria-hidden="true">Network</span>
              </Show>
            }
          >
            <Link href="/nodes?view=network" aria-current={daily() ? "page" : "false"}>
              Network
            </Link>
          </Show>
        </nav>
      </Show>
      <Show
        when={!reportView() && !isNotFound(request.error)}
        fallback={
          <Show
            when={reportView()}
            fallback={
              <Empty title="Peer observations are off">
                This server does not publish connections on this network.
              </Empty>
            }
          >
            <Show
              when={geography()}
              fallback={<AddressBook network={props.network} coverage={coverage()} />}
            >
              <Pending
                fallback={
                  <div class="book__pending">
                    <Loading label="Loading geography" />
                  </div>
                }
              >
                <Geography network={props.network} />
              </Pending>
            </Show>
          </Show>
        }
      >
        <Show when={request.state === "errored"}>
          <ErrorState
            title="Could not update peer observations"
            error={request.error}
            retry={refetch}
          />
        </Show>
        <Show
          when={request.latest}
          fallback={
            <Show when={request.loading}>
              <Loading label="Loading peer observations" />
            </Show>
          }
        >
          {(data) => (
            <>
              <Show when={now() - data().summary.time > 180}>
                <p class="nodes__stale" role="status">
                  Updates delayed. Showing the last successful observation.
                </p>
              </Show>
              <Show
                when={daily()}
                fallback={
                  <>
                    <Overview summary={data().summary} />
                    <section>
                      <SectionHeader title="Peer directory">
                        Longest connections first
                      </SectionHeader>
                      <DataTable
                        caption="Current peer connections"
                        rows={data().peers}
                        columns={columns}
                        empty={<Empty title="No connected peers" />}
                      />
                      <Show when={data().pages > 1}>
                        <Pagination
                          label="Peer directory pages"
                          page={data().page}
                          pageCount={data().pages}
                          onPage={setPage}
                        />
                      </Show>
                    </section>
                    <History points={data().summary.history} />
                    <More>
                      <p>
                        Every minute the server asks its own Bitcoin node for connections that have
                        reported a protocol version. This measures one node’s view. It cannot tell
                        how many nodes are reachable worldwide.
                      </p>
                      <p>
                        Peers report their own software. Satoshi identifies Bitcoin Core here unless
                        it also reports Knots. The server omits addresses, session identifiers and
                        user agent comments. Age measures this connection, in whole minutes, since
                        it opened.
                      </p>
                      <p>
                        The chart keeps the last observation in each five-minute interval for up to
                        a day. The chart and CSV use the start of each interval. Missing intervals
                        are gaps.
                      </p>
                    </More>
                  </>
                }
              >
                {(report) => <NetworkView report={report()} time={data().summary.time} />}
              </Show>
            </>
          )}
        </Show>
      </Show>
    </div>
  );
}

function Overview(props: { summary: Summary }) {
  const current = () => props.summary.history.at(-1);
  const max = () => Math.max(1, ...props.summary.ages);
  return (
    <>
      <div class="panel nodes__overview">
        <div class="nodes__total">
          <h2>Connected peers</h2>
          <strong class="num">{groupDigits(props.summary.total)}</strong>
          <div class="nodes__directions">
            <span>
              Inbound <b>{groupDigits(current()?.inbound ?? 0)}</b>
            </span>
            <span>
              Outbound <b>{groupDigits(current()?.outbound ?? 0)}</b>
            </span>
          </div>
          <p>{groupDigits(props.summary.v2)} using v2 transport</p>
        </div>
        <div class="nodes__ages">
          <h2>Connection age</h2>
          <ol>
            <For each={ages}>
              {(age, i) => {
                const count = () => props.summary.ages[i()] ?? 0;
                return (
                  <li>
                    <span class="nodes__column" aria-hidden="true">
                      <span style={{ "--share": `${(100 * count()) / max()}%` }} />
                    </span>
                    <span>{age}</span>
                    <b class="mono">{groupDigits(count())}</b>
                  </li>
                );
              }}
            </For>
          </ol>
        </div>
      </div>
      <Show when={props.summary.total > 0}>
        <div class="nodes__groups">
          <Breakdown
            title="Reported clients"
            versions={props.summary.versions}
            counts={props.summary.clients}
            total={props.summary.total}
          />
          <Breakdown
            title="Network types"
            counts={props.summary.networks}
            total={props.summary.total}
          />
        </div>
      </Show>
    </>
  );
}

function Breakdown(props: {
  title: string;
  versions?: Record<string, number>;
  shareLabel?: string;
  counts: Record<string, number>;
  total: number;
}) {
  const [releases, setReleases] = createSignal(false);
  const rows = createMemo(() => {
    const entries = Object.entries(releases() ? (props.versions ?? props.counts) : props.counts);
    entries.sort((a, b) => b[1] - a[1]);
    return entries;
  });
  return (
    <section>
      <SectionHeader title={releases() ? "Reported versions" : props.title}>
        <Show when={props.versions} fallback={props.shareLabel ?? "Share of peers"}>
          <button type="button" class="nodes__switch tap" onClick={() => setReleases((v) => !v)}>
            {releases() ? "Group by client" : "Show versions"}
          </button>
        </Show>
      </SectionHeader>
      <For each={rows()}>
        {([name, n]) => {
          const share = () => (100 * n) / props.total;
          return (
            <div class="nodes__rank">
              <span>{name}</span>
              <span class="nodes__bar" aria-hidden="true">
                <Show when={n > 0}>
                  <span style={{ "--share": `${share()}%` }} />
                </Show>
              </span>
              <span class="mono">{groupDigits(n)}</span>
              <span class="mono">{share().toFixed(1)}%</span>
            </div>
          );
        }}
      </For>
    </section>
  );
}

const DAY = 86_400;
const FULL_DAY = DAY / 60;
const total = (point: Endpoints) => point.ipv4 + point.ipv6;

const hourly = (hour: number, n: number) =>
  `${String(hour).padStart(2, "0")}:00 UTC · ${n} of 60 minutes`;

function NetworkView(props: { report: Observation; time: number }) {
  const count = () => total(props.report);
  const minutes = () => props.report.hours.reduce((sum, n) => sum + n, 0);
  const missing = () => Math.floor((props.time % DAY) / 60) + 1 - minutes();
  return (
    <>
      <div class="panel nodes__overview">
        <div class="nodes__total">
          <h2>Sampled endpoints</h2>
          <strong class="num">{groupDigits(count())}</strong>
          <p>Since {formatUtc(props.report.first, false)}</p>
          <p>
            {props.report.recovery === undefined
              ? "Restart recovery status unknown"
              : props.report.recovery
                ? "Restart recovery enabled"
                : "This count resets on restart"}
          </p>
        </div>
        <div class="nodes__coverage">
          <SectionHeader title="Sampling coverage">{formatDay(props.time)} UTC</SectionHeader>
          <div class="nodes__hours" aria-hidden="true">
            <For each={props.report.hours}>
              {(n, i) => (
                <span title={hourly(i(), n)}>
                  <Show when={n > 0}>
                    <span style={{ "--share": `${(100 * n) / 60}%` }} />
                  </Show>
                </span>
              )}
            </For>
          </div>
          <div class="nodes__axis mono" aria-hidden="true">
            <span>00</span>
            <span>06</span>
            <span>12</span>
            <span>18</span>
            <span>24</span>
          </div>
          <p>
            {groupDigits(minutes())} of {groupDigits(FULL_DAY)} minutes sampled.{" "}
            {missing() > 0 ? "Incomplete day. Excluded from daily comparisons." : "No gaps so far."}
          </p>
          <More label="Minutes sampled by hour">
            <ul class="nodes__hourly">
              <For each={props.report.hours.slice(0, Math.floor((props.time % DAY) / 3600) + 1)}>
                {(n, i) => <li>{hourly(i(), n)}</li>}
              </For>
            </ul>
          </More>
        </div>
      </div>
      <Show when={count() > 0} fallback={<Empty title="No outbound IP endpoints sampled yet" />}>
        <div class="nodes__groups">
          <Breakdown
            title="Reported clients"
            counts={props.report.clients}
            total={count()}
            shareLabel="Share of endpoints"
          />
          <Breakdown
            title="Network types"
            counts={{ IPv4: props.report.ipv4, IPv6: props.report.ipv6 }}
            total={count()}
            shareLabel="Share of endpoints"
          />
        </div>
      </Show>
      <DailyHistory report={props.report} />
      <More>
        <p>
          Every minute this node checks its outbound Bitcoin connections. Each IP address and port
          counts once per UTC day, even after a reconnect. Client names come from the last version
          each endpoint reported.
        </p>
        <p>
          Private networks can appear here. Inbound connections and anonymous networks are excluded.
          One node’s connections cannot tell us how many Bitcoin nodes are reachable worldwide.
        </p>
        <p>
          The strip shows how much of each hour this node sampled.{" "}
          <Show when={props.report.recovery !== undefined}>
            {props.report.recovery === true
              ? "After a restart the count can resume from a matching checkpoint. Missed minutes stay missing."
              : "After a restart this node starts a fresh count."}
          </Show>
        </p>
        <p>
          A complete day has all 1,440 readings.{" "}
          <Show when={props.report.partial_days} fallback="This server reports only complete days.">
            Near complete means at least 99% of the day, with up to 14 minutes missing. Partial days
            have fewer readings. Counts are never scaled up. If sampling starts over, daily history
            keeps the count with the most sampled minutes.
          </Show>{" "}
          Missing dates leave gaps in the chart. A dash means there is no complete day on the exact
          comparison date.
        </p>
      </More>
    </>
  );
}

const coverageLabel = (percent: number) => {
  if (percent === 100) return "100% complete";
  return `${percent.toFixed(2)}% ${percent >= 99 ? "near complete" : "partial"}`;
};

function DailyHistory(props: { report: Observation }) {
  const [range, setRange] = createSignal(30);
  const complete = () => props.report.days.at(-1);
  const days = createMemo(() => {
    const all = props.report.days.map((day) => ({ ...day, minutes: FULL_DAY }));
    all.push(...(props.report.partial_days ?? []));
    all.sort((a, b) => a.start - b.start);
    return all;
  });
  const latest = () => days().at(-1);
  const points = createMemo(() =>
    days().filter((p) => p.start > (latest()?.start ?? 0) - range() * DAY),
  );
  const times = createMemo(() => points().map((p) => p.start));
  const totals = createMemo(() => points().map((p) => total(p)));
  const incomplete = createMemo(() => points().filter((p) => p.minutes < FULL_DAY).length);
  const summary = () => {
    if (incomplete() === 0) return describeSeries("Endpoints", times(), totals(), groupDigits);
    const full = points().filter((p) => p.minutes === FULL_DAY);
    const coverage = `${full.length} complete and ${incomplete()} incomplete. Only complete days count toward changes.`;
    if (full.length === 0) return `Days sampled in this period. ${coverage}`;
    const trend = describeSeries(
      "Endpoints on complete days",
      full.map((p) => p.start),
      full.map((p) => total(p)),
      groupDigits,
    );
    return `${trend} ${coverage}`;
  };
  const change = (day: Day, interval: number) => {
    const base = props.report.days.find((p) => p.start === day.start - interval * DAY);
    if (!base) return "—";
    return endpointChange(total(day), total(base));
  };
  return (
    <section class="nodes__daily">
      <SectionHeader title="Daily endpoints">
        <Show when={complete()}>
          {(day) => <>Latest complete day · {formatDay(day().start)} UTC</>}
        </Show>
      </SectionHeader>
      <Show when={complete()}>
        {(day) => (
          <dl class="nodes__changes">
            <div>
              <dt>Endpoints</dt>
              <dd>{groupDigits(total(day()))}</dd>
            </div>
            <For each={[1, 7, 30, 90]}>
              {(n) => (
                <div>
                  <dt>{n}-day change</dt>
                  <dd>{change(day(), n)}</dd>
                </div>
              )}
            </For>
          </dl>
        )}
      </Show>
      <Show
        when={latest()}
        fallback={
          <p>
            {props.report.partial_days
              ? "Today’s count enters daily history after midnight UTC."
              : "Daily history starts after the first complete UTC day of sampling."}
          </p>
        }
      >
        {(day) => (
          <>
            <Show when={incomplete() > 0}>
              <p class="nodes__legend">
                Diamonds mark incomplete days. Only complete days count toward changes.
              </p>
            </Show>
            <Show when={points().length === 1 && incomplete() === 0}>
              <p>One complete day in this period. The trend needs two.</p>
            </Show>
            <Pending fallback={<Loading label="Loading the chart" />}>
              <Chart
                label="Sampled outbound endpoints"
                summary={summary()}
                view={String(range())}
                height={220}
                domain={[day().start - (range() - 1) * DAY, day().start]}
                x={times()}
                left={
                  Math.max(...totals()) < 4
                    ? { format: groupDigits, domain: [0, 4] }
                    : { format: groupDigits, zero: true }
                }
                gap={DAY}
                series={[
                  {
                    name: "Endpoints",
                    values: totals(),
                    draw: "line",
                    marks: true,
                    partial: points().map((p) => p.minutes < FULL_DAY),
                    format: groupDigits,
                  },
                ]}
                notes={[
                  { name: "IPv4", values: points().map((p) => p.ipv4), format: groupDigits },
                  { name: "IPv6", values: points().map((p) => p.ipv6), format: groupDigits },
                  {
                    name: "Minutes sampled",
                    values: points().map((p) => p.minutes),
                    format: groupDigits,
                  },
                  {
                    name: "Coverage",
                    rawUnit: "%",
                    values: points().map((p) => Math.round((10000 * p.minutes) / FULL_DAY) / 100),
                    format: coverageLabel,
                  },
                ]}
              />
            </Pending>
            <Show when={days().length > 1}>
              <div
                class="nodes__range"
                role="group"
                aria-label="Days through the latest sampled day"
              >
                <For each={[30, 90]}>
                  {(n) => (
                    <button
                      class="btn"
                      type="button"
                      aria-pressed={range() === n ? "true" : "false"}
                      onClick={() => setRange(n)}
                    >
                      {n} days
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}

function History(props: { points: Count[] }) {
  const totals = createMemo(() => props.points.map((p) => p.inbound + p.outbound));
  return (
    <section>
      <SectionHeader title="Connections over time">
        Up to 24 hours · {groupDigits(props.points.length)}{" "}
        {props.points.length === 1 ? "sample" : "samples"}
      </SectionHeader>
      <Show
        when={props.points.length > 1}
        fallback={
          <p>Recording started. The chart will appear after the next five-minute interval.</p>
        }
      >
        <Pending fallback={<Loading label="Loading the chart" />}>
          <Chart
            label="Connected peers"
            height={190}
            x={props.points.map((p) => Math.floor(p.time / 300) * 300)}
            left={
              Math.max(...totals()) < 3
                ? { format: groupDigits, domain: [0, 3] }
                : { format: groupDigits, zero: true }
            }
            time={(t) => formatUtc(t, false)}
            gap={300}
            series={[
              { name: "Peers", values: totals(), draw: "line", format: groupDigits, marks: true },
            ]}
            notes={[
              { name: "Inbound", values: props.points.map((p) => p.inbound), format: groupDigits },
              {
                name: "Outbound",
                values: props.points.map((p) => p.outbound),
                format: groupDigits,
              },
            ]}
          />
        </Pending>
      </Show>
    </section>
  );
}
