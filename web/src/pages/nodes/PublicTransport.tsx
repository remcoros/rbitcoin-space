import { createMemo, For, lazy, Loading as Pending, Show } from "solid-js";
import { describeSeries, formatMoment } from "../../components/chart/scale";
import { More } from "../../components/More";
import { SectionHeader } from "../../components/SectionHeader";
import { Loading } from "../../components/States";
import { formatUtc, groupDigits } from "../../lib/format";
import { percent } from "./endpoints";
import { change, endpoints, type PublicReport, share } from "./public";
import { Floor } from "./PublicParts";

const Chart = lazy(() => import("../../components/chart/Chart"));

/** The share of a round's endpoints spoken to over V2, or null for a round that reached none. */
const encrypted = (round: { reached: number; v2: number }) =>
  round.reached === 0 ? null : (100 * round.v2) / round.reached;

/**
 * The transport this server spoke with each endpoint: V2, the encrypted one, or V1. The latest
 * round's split, and the V2 share over the rounds kept.
 */
export function Transport(props: { report: PublicReport }) {
  const round = () => props.report.latest;
  const points = () => props.report.rounds;
  const parts = () => [
    { key: "v2", label: "V2, encrypted", count: round().v2 },
    { key: "v1", label: "V1, not encrypted", count: round().reached - round().v2 },
  ];
  const changed = () => {
    const result = change(props.report);
    if ("why" in result) return result.why;
    const now = encrypted(round());
    const before = encrypted(result.before);
    if (now === null || before === null) return "No change shown: a round reached nothing.";
    const delta = now - before;
    const sign = delta > 0 ? "+" : "−";
    // A move too small for one decimal is still a move, and the shares beside it may show it.
    const moved =
      delta === 0
        ? "No change in the V2 share"
        : Math.abs(delta) < 0.05
          ? `${sign}under 0.1 points of V2 share`
          : `${sign}${Math.abs(delta).toFixed(1)} points of V2 share`;
    return `${moved} since the round of ${formatUtc(result.before.started, false)}.`;
  };
  const times = createMemo(() => points().map((p) => p.started));
  const shares = createMemo(() => points().map((p) => encrypted(p)));
  const cut = createMemo(() => points().filter((p) => !p.complete).length);
  const summary = () => {
    const whole = points().flatMap((p, i) =>
      p.complete ? [{ t: p.started, v: shares()[i] ?? null }] : [],
    );
    const trend = describeSeries(
      cut() === 0 ? "V2 share" : "V2 share in complete rounds",
      whole.map((p) => p.t),
      whole.map((p) => p.v),
      percent,
    );
    if (cut() === 0) return trend;
    return `${trend} ${cut()} of ${points().length} rounds ${cut() === 1 ? "was" : "were"} cut off.`;
  };
  return (
    <>
      <section class="panel public__result" aria-labelledby="public-transport">
        <h2 id="public-transport">Transport used</h2>
        <Floor complete={round().complete} />
        <Show
          when={round().reached > 0}
          fallback={<p>This round reached no endpoint, so there is no transport to count.</p>}
        >
          {/* A round cut off has said so above, which is also why it shows no change. */}
          <Show when={round().complete}>
            <p>{changed()}</p>
          </Show>
          <div class="public__split" aria-hidden="true">
            <For each={parts().filter((part) => part.count > 0)} keyed={(part) => part.key}>
              {(part) => (
                <span data-part={part().key} style={{ "--count": String(part().count) }} />
              )}
            </For>
          </div>
          <ul class="public__parts">
            <For each={parts()} keyed={(part) => part.key}>
              {(part) => (
                <li data-part={part().key}>
                  <span>{part().label}</span>
                  <b class="mono">{groupDigits(part().count)}</b>
                  <span class="mono">{percent(share(part().count, round().reached))}</span>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <p>
          Shares are of the {endpoints(round().reached)} this round reached. V1 and V2 describe the
          connection this server made: it tries the transport an endpoint advertises first, and the
          other one once where the first handshake fails the way the wrong transport would.
        </p>
      </section>
      <section class="nodes__daily public__trend">
        <SectionHeader title="V2 share by round" />
        <Show when={cut() > 0}>
          <p class="nodes__legend">
            Diamonds mark rounds cut off: their share is of the endpoints reached before time ran
            out.
          </p>
        </Show>
        <Show when={points().length === 1}>
          <p class="public__foot">One round kept so far. The trend needs two.</p>
        </Show>
        <Pending fallback={<Loading label="Loading the chart" />}>
          <Chart
            label="Share of reached endpoints spoken to over V2, by round"
            summary={summary()}
            view="transport"
            height={220}
            x={times()}
            left={{ domain: [0, 100], format: (v) => `${v}%` }}
            gap={1.5 * props.report.interval}
            time={formatMoment}
            series={[
              {
                name: "V2 share",
                rawUnit: "%",
                values: shares(),
                draw: "line",
                marks: true,
                partial: points().map((p) => !p.complete),
                format: percent,
              },
            ]}
            notes={[
              { name: "Over V2", values: points().map((p) => p.v2), format: groupDigits },
              {
                name: "Over V1",
                values: points().map((p) => p.reached - p.v2),
                format: groupDigits,
              },
              { name: "Reached", values: points().map((p) => p.reached), format: groupDigits },
              {
                name: "Complete",
                values: points().map((p) => Number(p.complete)),
                format: (v: number) => (v === 1 ? "yes" : "no"),
              },
            ]}
          />
        </Pending>
      </section>
      <More label="How transports are counted">
        <p>
          V2 is the encrypted transport of BIP 324, and V1 the older one that sends messages in the
          clear. Each reached endpoint counts once, under the transport of the connection that
          completed the handshake.
        </p>
        <p>
          A V1 connection does not prove an endpoint cannot speak V2: it may not advertise it, or
          its V2 handshake may have failed once. A V2 connection does prove it can. The count is of
          this server's connections, not of the connections nodes make with each other.
        </p>
      </More>
    </>
  );
}
