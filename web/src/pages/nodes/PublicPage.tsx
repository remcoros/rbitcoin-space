// The public network: how many Bitcoin nodes anyone could connect to, counted in rounds by the
// server's network observer (docs/OBSERVER.md). The local node's pages are NodesPage.
import { useSearchParams } from "@solidjs/router";
import {
  createMemo,
  createSignal,
  For,
  lazy,
  Loading as Pending,
  Match,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import { describeSeries, formatMoment } from "../../components/chart/scale";
import { type Column, DataTable } from "../../components/DataTable";
import { Link } from "../../components/Link";
import { More } from "../../components/More";
import { SectionHeader } from "../../components/SectionHeader";
import { Empty, ErrorState, Loading } from "../../components/States";
import { createRequest, fetchApp, isBusy, isNotFound } from "../../lib/api";
import { useNow } from "../../lib/clock";
import { formatInterval, formatUtc, groupDigits, isoTime, MISSING } from "../../lib/format";
import { NETWORK_NAMES, type Network } from "../../lib/network";
import { useNetwork, usePageTitle } from "../../lib/page";
import { endpointChange, percent } from "./endpoints";
import {
  byClient,
  CAUSES,
  change,
  coverage,
  endpoints,
  FAMILIES,
  type FamilyKey,
  isStale,
  listed,
  type PublicReport,
  type Round,
  share,
} from "./public";
import { Ranks } from "./PublicParts";
import { Transport } from "./PublicTransport";
import { Versions } from "./PublicVersions";
import { Scope } from "./Scope";
import "./NodesPage.css";
import "./PublicPage.css";

const Chart = lazy(() => import("../../components/chart/Chart"));
const PublicMap = lazy(() => import("./PublicMap"));
const PublicGeography = lazy(() => import("./PublicGeography"));

/** The page's views in the order of its tabs: `?view=` names one, and none is the Overview. */
const VIEWS = [
  {
    key: "overview",
    label: "Overview",
    lead: "Nodes anyone can connect to, counted by connecting to every address the network advertises.",
  },
  {
    key: "geography",
    label: "Geography",
    lead: "Where the endpoints the latest round reached are, by country and by network.",
  },
  {
    key: "versions",
    label: "Versions",
    lead: "The clients, releases and protocol versions the latest round's endpoints report.",
  },
  {
    key: "transport",
    label: "Transport",
    lead: "How many endpoints this server spoke to over the encrypted V2 transport, round by round.",
  },
  {
    key: "coverage",
    label: "Coverage",
    lead: "How much of the advertised network the latest round tried, and how each visit ended.",
  },
] as const;
type View = (typeof VIEWS)[number]["key"];
const to = (view: View) => (view === "overview" ? "/nodes/public" : `/nodes/public?view=${view}`);
const COVERAGE = to("coverage");
const ALL = { key: "all", label: "All" } as const;
/** The clients the Overview names; the ones past them are summed in a line under the list. */
const LISTED = 6;

export default function PublicPage() {
  usePageTitle(() => "Public Bitcoin nodes");
  const network = useNetwork();
  return (
    <Show when={network()} keyed>
      {(n) => <Public network={n} />}
    </Show>
  );
}

function Public(props: { network: Network }) {
  const [search] = useSearchParams();
  const view = (): View => VIEWS.find((v) => v.key === search["view"])?.key ?? "overview";
  const checking = () => view() === "coverage";
  const [request, { refetch }] = createRequest(
    () => props.network,
    (network, signal) => fetchApp<PublicReport>(network, "/nodes/public", { signal, once: true }),
  );
  const now = useNow();
  // A 503 is a server with no round to give: none kept yet, or none it could read.
  const waiting = () => {
    const error = request.error;
    return (
      !request.latest &&
      isBusy(error) &&
      error.status === 503 &&
      /network observations unavailable/i.test(error.message)
    );
  };
  onSettled(() => {
    const refresh = () => {
      if (document.hidden || request.loading || isNotFound(request.error)) return;
      const report = request.state === "ready" ? request.latest : undefined;
      // A round is kept when it ends, so nothing newer exists before the next one is due.
      if (report && Date.now() / 1000 < report.latest.started + report.interval) return;
      refetch();
    };
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  });
  return (
    <div class="wrap nodes public">
      <header class="nodes__head">
        <div>
          <h1>Bitcoin nodes</h1>
          <p>{VIEWS.find((v) => v.key === view())?.lead}</p>
        </div>
        <Scope network={props.network} current="public" />
      </header>
      <Show
        when={!isNotFound(request.error)}
        fallback={
          <Empty title="The network observer is off">
            This server does not count the public network on {NETWORK_NAMES[props.network]}.
          </Empty>
        }
      >
        <nav class="nodes__views" aria-label="Public network views">
          <For each={VIEWS}>
            {(v) => (
              <Link href={to(v.key)} aria-current={view() === v.key ? "page" : "false"}>
                {v.label}
              </Link>
            )}
          </For>
        </nav>
        <Show when={request.state === "errored"}>
          <Show
            when={isBusy(request.error)}
            fallback={
              <ErrorState
                title={
                  request.latest
                    ? "Could not update the public network count"
                    : "Could not load the public network count"
                }
                error={request.error}
                retry={refetch}
              />
            }
          >
            {/* This request is asked once, so the shared busy state's "kept asking" is not said. */}
            <div role="status">
              <Show
                when={waiting()}
                fallback={
                  <Empty
                    title={
                      request.latest
                        ? "Could not check for a newer round"
                        : "The server is busy for a moment"
                    }
                  >
                    <p>
                      {request.latest ? "The round below is the last one this page loaded. " : ""}
                      This page checks again every minute.
                    </p>
                    <button type="button" class="btn" onClick={refetch}>
                      Try again
                    </button>
                  </Empty>
                }
              >
                <Empty title="No round to show yet">
                  <p>
                    The server has no round of the public network to show. A round connects to every
                    address the network advertises and can run for up to two hours on mainnet. This
                    page checks again every minute.
                  </p>
                  <button type="button" class="btn" onClick={refetch}>
                    Check now
                  </button>
                </Empty>
              </Show>
            </div>
          </Show>
        </Show>
        <Show
          when={request.latest}
          fallback={
            <Show when={request.loading}>
              <div class="public__pending">
                <Loading label="Loading the public network count" />
              </div>
            </Show>
          }
        >
          {(report) => (
            <>
              <Stamp report={report()} now={now()} checking={checking()} />
              <Switch fallback={<Overview report={report()} />}>
                <Match when={view() === "geography"}>
                  <Pending
                    fallback={
                      <div class="public__mapwait">
                        <Loading label="Loading the map" />
                      </div>
                    }
                  >
                    <PublicGeography round={report().latest} />
                  </Pending>
                </Match>
                <Match when={view() === "versions"}>
                  <Versions round={report().latest} />
                </Match>
                <Match when={view() === "transport"}>
                  <Transport report={report()} />
                </Match>
                <Match when={checking()}>
                  <Coverage round={report().latest} />
                </Match>
              </Switch>
            </>
          )}
        </Show>
      </Show>
    </div>
  );
}

/** Which round the page shows: when it started, whether it ran to the end, and whether it is old. */
function Stamp(props: { report: PublicReport; now: number; checking: boolean }) {
  const round = () => props.report.latest;
  return (
    <>
      <div class="public__stamp">
        <p>
          <strong class={round().complete ? "public__whole" : "public__cut"}>
            {round().complete ? "Complete round" : "Round cut off"}
          </strong>{" "}
          Started{" "}
          <time datetime={isoTime(round().started)}>{formatUtc(round().started, false)}</time>, ran
          for {formatInterval(round().seconds)}.
        </p>
        <Show when={!props.checking}>
          <Link href={COVERAGE}>Check coverage</Link>
        </Show>
      </div>
      <Show when={isStale(props.report, props.now)}>
        <p class="nodes__stale" role="status">
          The latest round this page has is{" "}
          {formatInterval(Math.floor((props.now - round().started) / 3600) * 3600)} old. A round
          starts every {formatInterval(props.report.interval)}.
        </p>
      </Show>
    </>
  );
}

function Overview(props: { report: PublicReport }) {
  const round = () => props.report.latest;
  const tally = createMemo(() => coverage(round()));
  const families = () => tally().families;
  const unmeasured = () => tally().unmeasured.map((f) => f.label);
  const compared = createMemo(() => change(props.report));
  const changed = () => {
    const result = compared();
    if ("why" in result) return result.why;
    const { before } = result;
    const delta =
      before.reached === round().reached
        ? "No change"
        : endpointChange(round().reached, before.reached);
    return `${delta} since the round of ${formatUtc(before.started, false)}.`;
  };
  const clients = createMemo(() => byClient(round().versions.software));
  const others = () => clients().rows.slice(LISTED);
  const beyond = () => others().reduce((sum, row) => sum + row.count, 0);
  const transports = () => [
    { name: "V2", count: round().v2 },
    { name: "V1", count: round().reached - round().v2 },
  ];
  return (
    <>
      <div class="public__lead">
        <section class="panel public__count" aria-labelledby="public-reach">
          <h2 id="public-reach">Reachable endpoints</h2>
          <strong class="public__figure">{groupDigits(round().reached)}</strong>
          <p>{changed()}</p>
          <div class="public__split" aria-hidden="true">
            <For
              each={families().filter((f) => f.counts.measured && f.counts.reached > 0)}
              keyed={(f) => f.key}
            >
              {(f) => (
                <span data-part={f().key} style={{ "--count": String(f().counts.reached) }} />
              )}
            </For>
          </div>
          <ul class="public__parts">
            <For each={families()} keyed={(f) => f.key}>
              {(f) => (
                <li data-part={f().key}>
                  <span>{f().label}</span>
                  <Show
                    when={f().counts.measured}
                    fallback={
                      <span class="public__unmeasured">
                        Not measured, {groupDigits(f().counts.known)} known
                      </span>
                    }
                  >
                    <b class="mono">{groupDigits(f().counts.reached)}</b>
                    <span class="mono">{percent(share(f().counts.reached, round().reached))}</span>
                  </Show>
                </li>
              )}
            </For>
          </ul>
          <dl class="nodes__changes public__round">
            <div>
              <dt>Known endpoints</dt>
              <dd>{groupDigits(tally().known)}</dd>
            </div>
            <div>
              <dt>Tried</dt>
              <dd>{groupDigits(tally().tried)}</dd>
            </div>
            <div>
              <dt>Reached of tried</dt>
              <dd>{percent(share(tally().reached, tally().tried))}</dd>
            </div>
          </dl>
          <p>
            Each address and port counts once, after a Bitcoin handshake. One node can have several
            endpoints.
            <Show when={unmeasured().length > 0}>
              {" "}
              {listed(unmeasured())} could not be dialled from this server, so the count leaves{" "}
              {unmeasured().length === 1 ? "it" : "them"} out.
            </Show>
          </p>
        </section>
        <section class="panel public__where" aria-labelledby="public-where">
          <div class="public__title">
            <h2 id="public-where">Where they are</h2>
            <Show when={round().geography}>
              <Link href={to("geography")}>Countries and networks</Link>
            </Show>
          </div>
          <Show
            when={round().geography}
            fallback={
              <p class="public__none">
                This round was kept before locations were recorded. The next round places its
                endpoints.
              </p>
            }
          >
            {(geography) => (
              <Pending
                fallback={
                  <div class="public__mapwait">
                    <Loading label="Loading the map" />
                  </div>
                }
              >
                <PublicMap reached={geography().reached} edition={geography().edition} />
              </Pending>
            )}
          </Show>
        </section>
      </div>
      <Trend report={props.report} />
      <div class="nodes__groups">
        <section>
          <SectionHeader title="Reported clients">
            <Link href={to("versions")}>All versions</Link>
          </SectionHeader>
          <Ranks rows={clients().rows.slice(0, LISTED)} total={round().reached} />
          <Show when={others().length > 0}>
            <p class="public__foot">
              {endpoints(beyond())} {beyond() === 1 ? "reports" : "report"} {others().length} other{" "}
              {others().length === 1 ? "client" : "clients"}.
            </p>
          </Show>
          <Show when={clients().remaining > 0}>
            <p class="public__foot">
              {endpoints(clients().remaining)} in smaller version groups{" "}
              {clients().remaining === 1 ? "is" : "are"} not split by client.
            </p>
          </Show>
        </section>
        <section>
          <SectionHeader title="Transport used">
            <Link href={to("transport")}>V2 share by round</Link>
          </SectionHeader>
          <Ranks rows={transports()} total={round().reached} />
          <p class="public__foot">V1 and V2 describe the connection this server made.</p>
        </section>
      </div>
      <More label="What does reachable mean?">
        <p>
          A round visits every address and port the network advertises that this server can dial,
          and counts the ones that complete a Bitcoin handshake. An endpoint counts once, even when
          its visit takes a second connection over the other transport. A new round starts every{" "}
          {formatInterval(props.report.interval)}.
        </p>
        <p>
          A node that accepts no inbound connections is not seen, and neither is an endpoint the
          round never heard of. One machine reachable over two address families counts twice. The
          count is of reachable endpoints: it cannot say how many nodes, machines or people run
          Bitcoin.
        </p>
        <p>The client and version of an endpoint are what it reports about itself.</p>
      </More>
    </>
  );
}

function Trend(props: { report: PublicReport }) {
  const [picked, setPicked] = createSignal<FamilyKey | "all">("all");
  const points = () => props.report.rounds;
  // A family no kept round dialled has no line to draw.
  const measured = createMemo(() =>
    FAMILIES.filter(({ key }) => points().some((p) => p[key] !== null)),
  );
  const missing = () => FAMILIES.filter((f) => !measured().includes(f)).map((f) => f.label);
  const family = () => measured().find((f) => f.key === picked());
  const name = () => family()?.label ?? "Endpoints";
  const times = createMemo(() => points().map((p) => p.started));
  const values = createMemo(() =>
    points().map((p) => {
      const key = family()?.key;
      return key === undefined ? p.reached : p[key];
    }),
  );
  const cut = createMemo(() => points().filter((p) => !p.complete).length);
  const summary = () => {
    const whole = points().flatMap((p, i) =>
      p.complete ? [{ t: p.started, v: values()[i] }] : [],
    );
    const trend = describeSeries(
      cut() === 0 ? name() : `${name()} in complete rounds`,
      whole.map((p) => p.t),
      whole.map((p) => p.v ?? null),
      groupDigits,
    );
    if (cut() === 0) return trend;
    return `${trend} ${cut()} of ${points().length} rounds ${cut() === 1 ? "was" : "were"} cut off.`;
  };
  // A span under four would repeat a whole number on the axis, so it is widened to four.
  const left = () => {
    const seen = values().filter((v) => typeof v === "number");
    const low = Math.min(...seen);
    const high = Math.max(...seen);
    if (seen.length === 0 || high - low >= 4) return { format: groupDigits };
    const from = Math.max(0, Math.floor((low + high) / 2) - 2);
    return { format: groupDigits, domain: [from, from + 4] as [number, number] };
  };
  return (
    <section class="nodes__daily public__trend">
      <SectionHeader title="Reachability by round">
        <Show when={measured().length > 1}>
          <div class="nodes__range" role="group" aria-label="Address family">
            <For each={[ALL, ...measured()]}>
              {(option) => (
                <button
                  class="btn"
                  type="button"
                  aria-pressed={(family()?.key ?? "all") === option.key ? "true" : "false"}
                  onClick={() => setPicked(option.key)}
                >
                  {option.label}
                </button>
              )}
            </For>
          </div>
        </Show>
      </SectionHeader>
      <Show when={cut() > 0}>
        <p class="nodes__legend">
          Diamonds mark rounds cut off: their counts are a floor and stay out of changes.
        </p>
      </Show>
      <Show when={points().length === 1}>
        <p class="public__foot">One round kept so far. The trend needs two.</p>
      </Show>
      <Pending fallback={<Loading label="Loading the chart" />}>
        <Chart
          label={`Reachable ${family() ? `${name()} endpoints` : "endpoints"} by round`}
          summary={summary()}
          view={family()?.key ?? "all"}
          height={220}
          x={times()}
          left={left()}
          gap={1.5 * props.report.interval}
          time={formatMoment}
          series={[
            {
              name: name(),
              values: values(),
              draw: "line",
              marks: true,
              partial: points().map((p) => !p.complete),
              format: groupDigits,
            },
          ]}
          notes={[
            ...(family()
              ? []
              : measured().map(({ key, label }) => ({
                  name: label,
                  values: points().map((p) => p[key]),
                  format: groupDigits,
                }))),
            // The V2 count is of the whole round, so it stays off a single family's chart.
            ...(family()
              ? []
              : [{ name: "Over V2", values: points().map((p) => p.v2), format: groupDigits }]),
            {
              name: "Ran for",
              rawUnit: "s",
              values: points().map((p) => p.seconds),
              format: formatInterval,
            },
            {
              name: "Complete",
              values: points().map((p) => Number(p.complete)),
              format: (v: number) => (v === 1 ? "yes" : "no"),
            },
          ]}
        />
      </Pending>
      <Show when={missing().length > 0}>
        <p class="public__foot">
          {listed(missing())} {missing().length === 1 ? "was" : "were"} not measured in these
          rounds.
        </p>
      </Show>
    </section>
  );
}

/** A family's row in the results table, or the row that adds them up. */
interface FamilyRow {
  key: string;
  label: string;
  measured: boolean;
  known: number;
  tried: number;
  reached: number;
}

function Coverage(props: { round: Round }) {
  const tally = createMemo(() => coverage(props.round));
  const outcomes = () => [
    { key: "reached", label: "Reached", count: tally().reached },
    { key: "failed", label: "No handshake", count: tally().failed },
    { key: "unfinished", label: "Unfinished", count: tally().unfinished },
  ];
  const rows = (): FamilyRow[] => [
    ...tally().families.map(({ key, label, counts }) => ({
      key,
      label,
      measured: counts.measured,
      known: counts.known,
      tried: counts.tried,
      reached: counts.reached,
    })),
    {
      key: "all",
      label: "All families",
      measured: true,
      known: tally().known,
      tried: tally().tried,
      reached: tally().reached,
    },
  ];
  const columns: Column<FamilyRow>[] = [
    { header: "Family", cell: (row) => row.label },
    { header: "Known", numeric: true, cell: (row) => groupDigits(row.known) },
    {
      header: "Tried",
      numeric: true,
      cell: (row) => (row.measured ? groupDigits(row.tried) : "Not measured"),
    },
    {
      header: "Reached",
      numeric: true,
      cell: (row) => (row.measured ? groupDigits(row.reached) : MISSING),
    },
    {
      header: "Reached of tried",
      numeric: true,
      optional: true,
      cell: (row) =>
        row.measured && row.tried > 0 ? percent(share(row.reached, row.tried)) : MISSING,
    },
  ];
  const skipped = () => tally().unmeasured.reduce((n, f) => n + f.counts.known, 0);
  return (
    <>
      <section class="panel public__result" aria-labelledby="public-result">
        <h2 id="public-result">Latest round</h2>
        <Show
          when={props.round.complete}
          fallback={
            <p class="public__warn">
              This round ran out of time before every visit was finished. Its counts are a floor,
              and it stays out of changes between rounds.
            </p>
          }
        >
          <p>
            Every known endpoint of the measured families was tried. A complete round can still miss
            nodes it never heard of.
          </p>
        </Show>
        <Show when={props.round.truncated}>
          <p class="public__warn">
            The round heard of more endpoints than one round keeps, so some were never tried.
          </p>
        </Show>
        <div class="public__split" aria-hidden="true">
          <For each={outcomes().filter((o) => o.count > 0)} keyed={(o) => o.key}>
            {(o) => <span data-part={o().key} style={{ "--count": String(o().count) }} />}
          </For>
        </div>
        <ul class="public__parts">
          <For each={outcomes()} keyed={(o) => o.key}>
            {(o) => (
              <li data-part={o().key}>
                <span>{o().label}</span>
                <b class="mono">{groupDigits(o().count)}</b>
                <span class="mono">{percent(share(o().count, tally().tried))}</span>
              </li>
            )}
          </For>
        </ul>
        <p>
          {groupDigits(tally().tried)} tried of {endpoints(tally().known)} known. Shares are of the
          endpoints tried.
          <Show when={tally().unmeasured.length > 0}>
            {" "}
            {groupDigits(skipped())} known on {listed(tally().unmeasured.map((f) => f.label))}{" "}
            {skipped() === 1 ? "was" : "were"} not tried: this server could not dial{" "}
            {tally().unmeasured.length === 1 ? "that family" : "those families"}.
          </Show>
        </p>
      </section>
      <section>
        <SectionHeader title="Results by address family" />
        <DataTable
          caption="The latest round's endpoints by address family"
          columns={columns}
          rows={rows()}
        />
      </section>
      <section>
        <SectionHeader title="Why visits failed">
          {groupDigits(tally().failed)} without a handshake
        </SectionHeader>
        <Show when={tally().causes.length > 0} fallback={<Empty title="No visit failed" />}>
          <For each={tally().causes} keyed={(cause) => cause.key}>
            {(cause) => (
              <div class="nodes__rank">
                <span>{cause().label}</span>
                <span class="nodes__bar" aria-hidden="true">
                  <span style={{ "--share": `${share(cause().count, tally().failed)}%` }} />
                </span>
                <span class="mono">{groupDigits(cause().count)}</span>
                <span class="mono">{percent(share(cause().count, tally().failed))}</span>
              </div>
            )}
          </For>
        </Show>
        <p class="public__foot">A failure describes one visit. A timeout is not an outage.</p>
      </section>
      <More label="How coverage is measured">
        <p>
          Known endpoints are the distinct addresses and ports a round heard of, from the seeds or
          from the nodes it reached. Each one this server can dial is visited once, and a visit may
          open a second connection over the other transport. The percentages use the endpoints
          tried: nobody knows how many nodes the whole Bitcoin network has.
        </p>
        <dl class="public__causes">
          <For each={CAUSES}>
            {(cause) => (
              <div>
                <dt>{cause.label}</dt>
                <dd>{cause.means}</dd>
              </div>
            )}
          </For>
          <div>
            <dt>Unfinished</dt>
            <dd>The visit was still open when the round ran out of time.</dd>
          </div>
        </dl>
      </More>
    </>
  );
}
