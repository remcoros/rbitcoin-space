// The public network report (`GET /app/nodes/public`, docs/API.md "Public network") and what the
// page works out from it.
import { groupDigits } from "../../lib/format";
import type { Distribution } from "./distribution";

export const FAMILIES = [
  { key: "ipv4", label: "IPv4" },
  { key: "ipv6", label: "IPv6" },
  { key: "onion", label: "Tor v3" },
] as const;
export type FamilyKey = (typeof FAMILIES)[number]["key"];

/** Why a visit failed, in the words of docs/OBSERVER.md "What is counted". */
export const CAUSES = [
  {
    key: "connect_timeout",
    label: "Did not open in time",
    means: "The connection did not open before the time allowed for it ran out.",
  },
  {
    key: "unreachable",
    label: "Refused or no route",
    means: "The connection was refused, or there was no route to the address.",
  },
  {
    key: "closed",
    label: "Closed during the handshake",
    means: "The peer closed the connection before the handshake finished.",
  },
  {
    key: "silent",
    label: "Silent after connecting",
    means: "The connection opened and the handshake did not finish in time.",
  },
  {
    key: "wrong_network",
    label: "Another chain or service",
    means:
      "Something answered that is not a node of this chain: another chain, or another service on the port.",
  },
  {
    key: "malformed",
    label: "Broke the protocol",
    means: "It answered as a node of this chain with something the protocol does not allow.",
  },
  {
    key: "local",
    label: "This server could not connect",
    means:
      "This server could not open the connection: its own sockets, ports or firewall. It says nothing about the endpoint.",
  },
] as const;
export type CauseKey = (typeof CAUSES)[number]["key"];

export interface Family {
  /** False when the round could not dial the family: `known` is real, the rest is nobody trying. */
  measured: boolean;
  known: number;
  tried: number;
  reached: number;
  unfinished: number;
  failed: Record<CauseKey, number>;
}

export interface Round {
  started: number;
  seconds: number;
  complete: boolean;
  truncated: boolean;
  reached: number;
  v2: number;
  families: Record<FamilyKey, Family>;
  versions: { software: Record<string, number>; protocol: Record<string, number> };
  geography: { edition: string; reached: Distribution } | null;
}

/** A round in the history: a family it did not dial is null, never zero. */
export type Point = {
  started: number;
  seconds: number;
  complete: boolean;
  reached: number;
  v2: number;
} & Record<FamilyKey, number | null>;

export interface PublicReport {
  /** Seconds from one round's start to the next. */
  interval: number;
  latest: Round;
  /** Oldest first, the latest included. */
  rounds: Point[];
}

/**
 * The round the latest is compared with, the one kept before it, or why there is no change to
 * show: a round cut off is a floor and a family more is another count, so neither makes a change.
 */
export function change(report: PublicReport): { before: Point } | { why: string } {
  const last = report.rounds.at(-1);
  const before = report.rounds.at(-2);
  if (!last || !before || last.started !== report.latest.started)
    return { why: "The first round kept. A change needs two." };
  if (!last.complete)
    return { why: "No change shown: this round was cut off, so its count is a floor." };
  if (!before.complete) return { why: "No change shown: the round before was cut off." };
  const same = FAMILIES.every(({ key }) => (last[key] === null) === (before[key] === null));
  return same
    ? { before }
    : { why: "No change shown: the round before measured other address families." };
}

/** No round kept for two intervals: the report is old, not merely between rounds. */
export const isStale = (report: PublicReport, now: number): boolean =>
  now - report.latest.started > 2 * report.interval;

// The server writes a group as its client's name, then the release where it is numeric
// (crates/server/src/nodes.rs `software_label`).
const RELEASE = / \d{1,3}(?:\.\d{1,3}){0,2}$/;

/**
 * The reached endpoints by the client they report, largest first. `remaining` counts the ones in
 * release groups past the report's ranking, which no longer say whose they are.
 */
export function byClient(software: Record<string, number>) {
  const counts = new Map<string, number>();
  let remaining = 0;
  for (const [label, count] of Object.entries(software)) {
    if (label === "Remaining versions") {
      remaining += count;
      continue;
    }
    const name = label.replace(RELEASE, "");
    counts.set(name, (counts.get(name) ?? 0) + count);
  }
  const rows = [...counts].map(([name, count]) => ({ name, count }));
  rows.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { rows, remaining };
}

/** The ways the Versions view groups the endpoints a round reached. */
export const KINDS = [
  { key: "client", label: "Client", title: "Reported clients" },
  { key: "release", label: "Release", title: "Reported releases" },
  { key: "protocol", label: "Protocol", title: "Protocol versions" },
] as const;
export type Kind = (typeof KINDS)[number]["key"];

/** The groups the server makes of what has no name of its own (`crates/server/src/nodes.rs`). */
const APART = [
  {
    key: "Other",
    label: "Other clients",
    means: "Endpoints whose client this server has no name for.",
  },
  {
    key: "Unknown",
    label: "Unknown",
    means: "Endpoints whose client could not be read from what they sent.",
  },
  {
    key: "Remaining versions",
    label: "Smaller groups",
    means: "Endpoints in groups past the largest the report lists, added up.",
  },
] as const;

/**
 * A round's reached endpoints by what they report, largest first: by client, by a client's
 * release, or by protocol version. `apart` holds the groups that name nothing, in a fixed order.
 */
export function ranked(versions: Round["versions"], kind: Kind) {
  const counts = new Map<string, number>();
  const unnamed = new Map<string, number>();
  const source = kind === "protocol" ? versions.protocol : versions.software;
  for (const [label, count] of Object.entries(source)) {
    if (APART.some((group) => group.key === label)) {
      unnamed.set(label, (unnamed.get(label) ?? 0) + count);
      continue;
    }
    const name = kind === "client" ? label.replace(RELEASE, "") : label;
    counts.set(name, (counts.get(name) ?? 0) + count);
  }
  const rows = [...counts].map(([name, count]) => ({ name, count }));
  rows.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const apart = APART.flatMap(({ key, label, means }) => {
    const count = unnamed.get(key);
    return count === undefined ? [] : [{ name: label, count, means }];
  });
  return { rows, apart };
}

/** A part of a whole in percent, and zero of nothing. */
export const share = (part: number, whole: number) => (whole === 0 ? 0 : (100 * part) / whole);

/** "1 endpoint", "1 271 endpoints". */
export const endpoints = (n: number) => `${groupDigits(n)} ${n === 1 ? "endpoint" : "endpoints"}`;

/** The latest round over every family: what it knew of, tried, and how each visit ended. */
export function coverage(round: Round) {
  const families = FAMILIES.map(({ key, label }) => ({ key, label, counts: round.families[key] }));
  const sum = (pick: (f: Family) => number) => families.reduce((n, f) => n + pick(f.counts), 0);
  const causes = CAUSES.map(({ key, label }) => ({ key, label, count: sum((f) => f.failed[key]) }));
  const failed = causes.filter((c) => c.count > 0);
  failed.sort((a, b) => b.count - a.count);
  return {
    families,
    known: sum((f) => f.known),
    tried: sum((f) => f.tried),
    reached: sum((f) => f.reached),
    unfinished: sum((f) => f.unfinished),
    failed: failed.reduce((n, c) => n + c.count, 0),
    causes: failed,
    unmeasured: families.filter((f) => !f.counts.measured),
  };
}

/** "IPv6", "IPv6 and Tor v3", "IPv4, IPv6 and Tor v3". */
export function listed(names: readonly string[]): string {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}
