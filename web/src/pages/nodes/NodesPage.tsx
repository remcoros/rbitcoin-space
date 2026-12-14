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
import "./NodesPage.css";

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
interface Summary {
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
  const [page, setPage] = createSignal(1);
  const [request, { refetch }] = createRequest(page, (n, signal) =>
    fetchApp<Snapshot>(props.network, `/nodes?page=${n}`, { signal }),
  );
  const now = useNow();
  onSettled(() => {
    const refresh = () => {
      if (document.hidden || request.loading || isNotFound(request.error)) return;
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
          <p>Peers connected to this explorer’s node. Each connection counts once.</p>
        </div>
        <Show when={request.latest}>
          {(data) => <p>Observed {formatUtc(data().summary.time)}</p>}
        </Show>
      </header>
      <Show
        when={!isNotFound(request.error)}
        fallback={
          <Empty title="Peer observations are off">
            This server does not publish connections on this network.
          </Empty>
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
              <Overview summary={data().summary} />
              <section>
                <SectionHeader title="Peer directory">Longest connections first</SectionHeader>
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
                  reported a protocol version. This measures one node’s view. It cannot tell how
                  many nodes are reachable worldwide.
                </p>
                <p>
                  Peers report their own software. Satoshi identifies Bitcoin Core here unless it
                  also reports Knots. The server omits addresses, session identifiers and user agent
                  comments. Age measures this connection, in whole minutes, since it opened.
                </p>
                <p>
                  The chart keeps the last observation in each five-minute interval for up to a day.
                  The chart and CSV use the start of each interval. Missing intervals are gaps.
                </p>
              </More>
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
        <Show when={props.versions} fallback="Share of peers">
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
                <span style={{ "--share": `${share()}%` }} />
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
