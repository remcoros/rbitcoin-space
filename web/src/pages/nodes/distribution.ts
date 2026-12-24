import { groupDigits } from "../../lib/format";
import type { ReportWindow } from "./reports";
import { percent } from "./endpoints";

export type Population = "known" | "reached";
export interface Distribution {
  countries: Record<string, number>;
  unknown_country: number;
  networks: { asn: number; organization: string | null; count: number }[];
  unknown_network: number;
  other_networks: number;
}

interface Concentration {
  total: number;
  top_five_countries: number;
  top_five_networks: number;
}

type Observation<T> = Record<Population, T> & {
  time: number;
  observers: number;
  reporting: number;
  edition: string;
};

export interface GeographyReport extends ReportWindow {
  latest: Observation<Distribution> | null;
  day_ago: Observation<Distribution> | null;
  week_ago: Observation<Distribution> | null;
  points: Observation<Concentration>[];
}

const regions = new Intl.DisplayNames("en", { type: "region" });
function country(code: string) {
  return /^[A-Z]{2}$/.test(code) ? (regions.of(code) ?? code) : code;
}

export function byCountry(d: Distribution, base: Distribution | undefined) {
  const entries = Object.entries(d.countries);
  entries.sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  return entries.map(([code, count]) => ({
    key: code,
    code,
    label: country(code),
    count,
    previous: base && (base.countries[code] ?? 0),
  }));
}

export function byNetwork(d: Distribution, base: Distribution | undefined) {
  return d.networks.map(({ asn, organization, count }) => ({
    key: asn,
    code: "",
    label: organization ? `${organization} · AS${asn}` : `AS${asn}`,
    count,
    // A network missing from the previous top 32 could have been in the remainder.
    previous:
      base?.networks.find((n) => n.asn === asn)?.count ??
      (base?.other_networks === 0 ? 0 : undefined),
  }));
}

/**
 * How concentrated one reading is: the endpoints its five largest countries and five largest
 * networks hold, out of all of them, the unplaced included.
 */
export function measure(d: Distribution): Concentration & { countries: number; placed: number } {
  const five = (counts: number[]) => {
    counts.sort((a, b) => b - a);
    return counts.slice(0, 5).reduce((sum, n) => sum + n, 0);
  };
  const counts = Object.values(d.countries);
  const placed = counts.reduce((sum, n) => sum + n, 0);
  return {
    total: placed + d.unknown_country,
    placed,
    countries: counts.length,
    top_five_countries: five(counts),
    top_five_networks: five(d.networks.map((n) => n.count)),
  };
}

export function concentration(report: GeographyReport, set: Population) {
  const samples = report.points;
  const metrics = samples.map((p) => p[set]);
  const share = (key: "top_five_countries" | "top_five_networks") =>
    metrics.map((m) => (m.total ? (100 * m[key]) / m.total : null));
  return {
    times: samples.map((p) => Math.floor(p.time / report.interval) * report.interval),
    series: [
      {
        name: "Top 5 countries",
        values: share("top_five_countries"),
        format: percent,
        draw: "line",
        marks: true,
        rawUnit: "%",
      },
      {
        name: "Top 5 networks",
        values: share("top_five_networks"),
        format: percent,
        draw: "line",
        marks: true,
        tone: 2,
        rawUnit: "%",
      },
    ] as const,
    notes: [
      {
        name: set === "known" ? "Known" : "Reached",
        values: metrics.map((m) => m.total),
        format: groupDigits,
      },
      { name: "Reporting", values: samples.map((p) => p.reporting), format: groupDigits },
      { name: "Configured", values: samples.map((p) => p.observers), format: groupDigits },
    ],
  };
}
