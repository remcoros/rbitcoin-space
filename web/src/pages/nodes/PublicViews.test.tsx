// The public network page's Geography, Versions and Transport views. The Overview and Coverage
// are in PublicPage.test.tsx.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, waitFor } from "../../components/test-utils";
import { measure } from "./distribution";
import { type Family, type Point, type PublicReport, ranked } from "./public";
import PublicPage from "./PublicPage";

vi.mock(import("../../lib/config"), () => ({ loadConfig: async () => null }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const HOUR = 3600;
const interval = 6 * HOUR;
const start = Math.floor(Date.now() / 1000) - HOUR;
const none = {
  unreachable: 0,
  connect_timeout: 0,
  closed: 0,
  silent: 0,
  wrong_network: 0,
  malformed: 0,
  local: 0,
};
const family = (reached: number, measured = true): Family => ({
  measured,
  known: 4 * reached + 100,
  tried: measured ? 4 * reached : 0,
  reached: measured ? reached : 0,
  unfinished: 0,
  failed: { ...none, connect_timeout: measured ? 3 * reached : 0 },
});
const point = (ago: number, more: Partial<Point> = {}): Point => ({
  started: start - ago * interval,
  seconds: 2400,
  complete: true,
  reached: 1000,
  v2: 700,
  ipv4: 960,
  ipv6: null,
  onion: 40,
  ...more,
});
const geography = {
  edition: "2026-12",
  reached: {
    countries: { US: 400, DE: 250, FI: 120, FR: 60, CA: 50, GB: 40, SG: 20 },
    unknown_country: 20,
    networks: [
      { asn: 64496, organization: "<img src=x>", count: 300 },
      { asn: 64497, organization: null, count: 200 },
      { asn: 64498, organization: "Third", count: 100 },
      { asn: 64499, organization: "Fourth", count: 60 },
      { asn: 64500, organization: "Fifth", count: 50 },
      { asn: 64501, organization: "Sixth", count: 40 },
    ],
    other_networks: 200,
    unknown_network: 10,
  },
};
/** Two complete rounds over IPv4 and Tor: 960 endpoints to place and 40 over Tor that cannot be. */
const report: PublicReport = {
  interval,
  latest: {
    started: start,
    seconds: 2400,
    complete: true,
    truncated: false,
    reached: 1000,
    v2: 700,
    families: { ipv4: family(960), ipv6: family(0, false), onion: family(40) },
    versions: {
      software: {
        "Bitcoin Core 31.1.0": 500,
        "Bitcoin Core 30.3.0": 200,
        "Bitcoin Knots 29.2.0": 150,
        "<b>bold</b>": 40,
        Other: 30,
        Unknown: 20,
        "Remaining versions": 60,
      },
      protocol: { "70016": 900, "70015": 70, "Remaining versions": 30 },
    },
    geography,
  },
  rounds: [point(1, { reached: 800, v2: 520 }), point(0)],
};
const cut: PublicReport = {
  ...report,
  latest: { ...report.latest, complete: false },
  rounds: [point(1), point(0, { complete: false })],
};

function open(view: string, data: PublicReport = report) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(640);
  vi.stubGlobal("fetch", async () => Response.json(data));
  return mount(() => <PublicPage />, `/signet/nodes/public${view && `?view=${view}`}`);
}
/** Text as a test reads it: the digit groups' narrow spaces as plain ones. */
const plain = (node: Element | null | undefined) =>
  (node?.textContent ?? "").replaceAll("\u202F", " ");
const text = (el: Element, selector: string) => plain(el.querySelector(selector));
const texts = (el: Element, selector: string) => Array.from(el.querySelectorAll(selector), plain);
const press = (el: Element, name: string) =>
  [...el.querySelectorAll("button")].find((b) => b.textContent === name)?.click();

describe("the views", () => {
  it.each([
    ["", "Overview"],
    ["geography", "Geography"],
    ["versions", "Versions"],
    ["transport", "Transport"],
    ["coverage", "Coverage"],
    ["no-such-view", "Overview"],
  ])("?view=%s is the %s tab, of five", async (view, label) => {
    const el = open(view);
    await waitFor(() => expect(el.querySelector(".public__stamp")).not.toBeNull());
    expect(
      Array.from(
        el.querySelectorAll(".nodes__views a"),
        (a) => `${a.textContent} ${a.getAttribute("href")}`,
      ),
    ).toStrictEqual([
      "Overview /signet/nodes/public",
      "Geography /signet/nodes/public?view=geography",
      "Versions /signet/nodes/public?view=versions",
      "Transport /signet/nodes/public?view=transport",
      "Coverage /signet/nodes/public?view=coverage",
    ]);
    expect(texts(el, '.nodes__views [aria-current="page"]')).toStrictEqual([label]);
  });

  it("are each a link away from the Overview's panel of the same thing", async () => {
    const el = open("");
    await waitFor(() => expect(el.querySelector(".geo__world")).not.toBeNull());
    const link = (name: string) =>
      [...el.querySelectorAll("a")].find((a) => a.textContent === name)?.getAttribute("href");
    expect(link("Countries and networks")).toBe("/signet/nodes/public?view=geography");
    expect(link("All versions")).toBe("/signet/nodes/public?view=versions");
    expect(link("V2 share by round")).toBe("/signet/nodes/public?view=transport");
  });

  it("offer no way to a map the round does not have", async () => {
    const el = open("", { ...report, latest: { ...report.latest, geography: null } });
    await waitFor(() => expect(text(el, ".public__where")).toContain("before locations"));
    expect(el.textContent).not.toContain("Countries and networks");
  });
});

describe("Geography", () => {
  const shown = async (data: PublicReport = report) => {
    const el = open("geography", data);
    await waitFor(() => expect(el.querySelector(".geo__world")).not.toBeNull());
    return el;
  };

  it("places the IPv4 and IPv6 endpoints and says Tor's are left out", async () => {
    const el = await shown();
    expect(text(el, ".geo__map h2")).toBe("960 reached IPv4 and IPv6 endpoints");
    expect(text(el, ".geo__map p")).toBe(
      "7 countries · 20 unknown locations. Only IPv4 and IPv6 endpoints can be placed: the 40 reached over Tor are left out.",
    );
    // One reading has nothing to compare with: no set to choose, no change column.
    expect(el.querySelector(".geo__toggle")).toBeNull();
    expect(el.querySelector(".geo__ranks select")).toBeNull();
    expect(texts(el, ".geo__labels span")).toStrictEqual(["Country", "Endpoints", "Share"]);
    expect(texts(el, ".geo__ranks li")[0]).toBe("United States40041.7%");
    expect(text(el, ".geo__credits")).toContain("IP Geolocation by DB-IP · 2026-12 edition");
    expect(text(el, ".geo__credits")).toContain("Map by Natural Earth");
    expect(el.querySelector(".public__floor")).toBeNull();
  });

  it("says only that Tor cannot be placed when the round dialled none", async () => {
    const families = { ...report.latest.families, onion: family(0, false) };
    const el = await shown({ ...report, latest: { ...report.latest, families } });
    expect(text(el, ".geo__map p")).toBe(
      "7 countries · 20 unknown locations. Only IPv4 and IPv6 endpoints can be placed.",
    );
  });

  it("shows a picked country's count and share, from the menu or the ranking", async () => {
    const el = await shown();
    expect(text(el, ".geo__pick span")).toBe("400 · 41.7%");
    const menu = el.querySelector<HTMLSelectElement>('select[aria-label="Country on map"]');
    if (!menu) throw new Error("Missing country menu");
    expect(menu.options).toHaveLength(7);
    menu.value = "SG";
    menu.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => expect(text(el, ".geo__pick span")).toBe("20 · 2.1%"));
    el.querySelector<HTMLButtonElement>(".geo__ranks li:nth-child(2) button")?.click();
    await waitFor(() => expect(text(el, ".geo__pick span")).toBe("250 · 26.0%"));
  });

  it("reaches every country, and every network with what the report could not name", async () => {
    const el = await shown();
    expect(el.querySelectorAll(".geo__ranks li")).toHaveLength(6);
    expect(text(el, ".geo__foot")).toContain("20 with unknown location");
    press(el, "Show all 7 countries");
    await waitFor(() => expect(el.querySelectorAll(".geo__ranks li")).toHaveLength(7));
    press(el, "Networks");
    await waitFor(() => expect(texts(el, ".geo__labels span")[0]).toBe("Network"));
    expect(texts(el, ".geo__ranks li")).toStrictEqual([
      "<img src=x> · AS6449630031.3%",
      "AS6449720020.8%",
      "Third · AS6449810010.4%",
      "Fourth · AS64499606.3%",
      "Fifth · AS64500505.2%",
      "Sixth · AS64501404.2%",
    ]);
    // A network's name is data: text, never markup.
    expect(el.querySelector(".geo img")).toBeNull();
    expect(text(el, ".geo__ranks")).toContain("200 endpoints on networks outside the top 32.");
    expect(text(el, ".geo__foot")).toContain("10 with unknown network");
  });

  it("measures how much the five largest countries and networks hold", async () => {
    const el = await shown();
    expect(texts(el, ".public__tiles > div")).toStrictEqual([
      "Countries7940 of 960 endpoints placed",
      "Top 5 countries88091.7% of these endpoints",
      // The sixth network's 40 are left out.
      "Top 5 networks71074.0% of these endpoints",
    ]);
    expect(measure(geography.reached)).toStrictEqual({
      total: 960,
      placed: 940,
      countries: 7,
      top_five_countries: 880,
      top_five_networks: 710,
    });
    expect(
      measure({ ...geography.reached, countries: {}, unknown_country: 0, networks: [] }),
    ).toStrictEqual({
      total: 0,
      placed: 0,
      countries: 0,
      top_five_countries: 0,
      top_five_networks: 0,
    });
  });

  it("gives no share of a round that placed and reached nothing", async () => {
    const empty = { countries: {}, unknown_country: 0, networks: [], other_networks: 0 };
    const el = await shown({
      ...report,
      latest: {
        ...report.latest,
        geography: { ...geography, reached: { ...empty, unknown_network: 0 } },
      },
    });
    expect(texts(el, ".public__tiles > div").slice(1)).toStrictEqual([
      "Top 5 countries0No endpoints to take a share of",
      "Top 5 networks0No endpoints to take a share of",
    ]);
  });

  it("says a round cut off is a floor", async () => {
    const el = await shown(cut);
    expect(text(el, ".public__floor")).toContain("so its counts are a floor");
  });

  it("says so when the round was kept before locations were recorded", async () => {
    const el = open("geography", { ...report, latest: { ...report.latest, geography: null } });
    await waitFor(() => expect(el.textContent).toContain("before locations were recorded"));
    expect(el.querySelector(".geo__world")).toBeNull();
    expect(el.querySelector(".public__tiles")).toBeNull();
  });
});

describe("Versions", () => {
  const shown = async (data: PublicReport = report) => {
    const el = open("versions", data);
    await waitFor(() => expect(el.querySelector(".public__versions")).not.toBeNull());
    return el;
  };
  const pressed = (el: Element) =>
    Array.from(
      el.querySelectorAll('[aria-label="Version type"] button'),
      (b) => `${b.textContent}:${b.getAttribute("aria-pressed")}`,
    );

  it("ranks the clients over their releases, with the groups that name nothing apart", async () => {
    const el = await shown();
    expect(text(el, ".public__versions h2")).toBe("Reported clients");
    expect(pressed(el)).toStrictEqual(["Client:true", "Release:false", "Protocol:false"]);
    expect(text(el, ".public__basis")).toContain("Shares are of the 1 000 endpoints");
    expect(text(el, ".public__basis")).toContain("what an endpoint reports about itself");
    expect(texts(el, ".nodes__rank")).toStrictEqual([
      "Bitcoin Core70070.0%",
      "Bitcoin Knots15015.0%",
      "<b>bold</b>404.0%",
      "Other clientsEndpoints whose client this server has no name for.303.0%",
      "UnknownEndpoints whose client could not be read from what they sent.202.0%",
      "Smaller groupsEndpoints in groups past the largest the report lists, added up.606.0%",
    ]);
    expect(text(el, ".public__versions h3")).toBe("Without a name");
    // A client's name is data: text, never markup.
    expect(el.querySelector(".public__versions b")).toBeNull();
    expect(el.querySelector(".public__floor")).toBeNull();
  });

  it("lists each release, and each protocol version", async () => {
    const el = await shown();
    press(el, "Release");
    await waitFor(() => expect(text(el, ".public__versions h2")).toBe("Reported releases"));
    expect(pressed(el)).toStrictEqual(["Client:false", "Release:true", "Protocol:false"]);
    expect(texts(el, ".nodes__rank").slice(0, 4)).toStrictEqual([
      "Bitcoin Core 31.1.050050.0%",
      "Bitcoin Core 30.3.020020.0%",
      "Bitcoin Knots 29.2.015015.0%",
      "<b>bold</b>404.0%",
    ]);
    press(el, "Protocol");
    await waitFor(() => expect(text(el, ".public__versions h2")).toBe("Protocol versions"));
    expect(texts(el, ".nodes__rank")).toStrictEqual([
      "7001690090.0%",
      "70015707.0%",
      "Smaller groupsEndpoints in groups past the largest the report lists, added up.303.0%",
    ]);
    expect(text(el, ".public__basis")).toContain("the number an endpoint sends in its handshake");
  });

  it("does not call a round of unnamed clients a round that reached nothing", async () => {
    const el = await shown({
      ...report,
      latest: {
        ...report.latest,
        reached: 12,
        versions: { ...report.latest.versions, software: { Other: 12 } },
      },
    });
    expect(el.querySelector(".public__versions .state")).toBeNull();
    expect(texts(el, ".public__versions .nodes__rank")).toHaveLength(1);
    expect(text(el, ".public__versions .nodes__rank")).toContain("12100.0%");
  });

  it("has no heading for unnamed groups a round does not have", async () => {
    const versions = { software: { "Bitcoin Core 31.1.0": 1000 }, protocol: { "70016": 1000 } };
    const el = await shown({ ...report, latest: { ...report.latest, versions } });
    expect(texts(el, ".nodes__rank")).toStrictEqual(["Bitcoin Core1 000100.0%"]);
    expect(el.querySelector(".public__versions h3")).toBeNull();
  });

  it("says a round cut off is a floor", async () => {
    const el = await shown(cut);
    expect(text(el, ".public__floor")).toContain("so its counts are a floor");
  });

  it("groups by client, release and protocol, the unnamed in a fixed order", () => {
    const { versions } = report.latest;
    expect(ranked(versions, "client").rows.map((r) => r.name)).toStrictEqual([
      "Bitcoin Core",
      "Bitcoin Knots",
      "<b>bold</b>",
    ]);
    expect(ranked(versions, "release").rows).toHaveLength(4);
    expect(ranked(versions, "release").apart.map((r) => `${r.name} ${r.count}`)).toStrictEqual([
      "Other clients 30",
      "Unknown 20",
      "Smaller groups 60",
    ]);
    expect(ranked(versions, "protocol").apart.map((r) => r.count)).toStrictEqual([30]);
    // Equal counts fall back to the name, so the order never depends on the report's.
    expect(
      ranked({ software: { "b 1.0": 5, "a 1.0": 5 }, protocol: {} }, "client").rows.map(
        (r) => r.name,
      ),
    ).toStrictEqual(["a", "b"]);
  });
});

describe("Transport", () => {
  const shown = async (data: PublicReport = report) => {
    const el = open("transport", data);
    await waitFor(() => expect(el.querySelector(".chart__tick")).not.toBeNull());
    return el;
  };

  it("splits the latest round by the transport this server spoke", async () => {
    const el = await shown();
    expect(texts(el, ".public__parts li")).toStrictEqual([
      "V2, encrypted70070.0%",
      "V1, not encrypted30030.0%",
    ]);
    expect(text(el, ".public__result")).toMatch(
      /^Transport used\+5\.0 points of V2 share since the round of .* UTC\./,
    );
    expect(text(el, ".public__result")).toContain(
      "V1 and V2 describe the connection this server made",
    );
    expect(el.querySelector(".public__floor")).toBeNull();
    expect(el.querySelector(".nodes__legend")).toBeNull();
  });

  it("charts the V2 share on a scale that cannot repeat a label, with the counts as figures", async () => {
    const el = await shown();
    const ticks = texts(el, ".chart__tick text");
    expect(ticks[0]).toBe("0%");
    expect(ticks.at(-1)).toBe("100%");
    expect(new Set(ticks).size).toBe(ticks.length);
    const figures = el.querySelector<HTMLDetailsElement>(".chart__figures");
    if (!figures) throw new Error("Missing figures");
    figures.open = true;
    figures.dispatchEvent(new Event("toggle"));
    await waitFor(() => expect(figures.querySelector("tbody tr")).not.toBeNull());
    const columns = texts(figures, "thead th");
    for (const name of ["Over V2", "Over V1", "Reached", "Complete"])
      expect(columns.some((c) => c.startsWith(name))).toBe(true);
    expect(texts(figures, "tbody tr").some((row) => row.includes("65.0%"))).toBe(true);
  });

  it("calls a move too small to print a move, and only equal shares no change", async () => {
    const small = await shown({
      ...report,
      latest: { ...report.latest, reached: 3000, v2: 2099 },
      rounds: [point(1, { reached: 3000, v2: 2098 }), point(0, { reached: 3000, v2: 2099 })],
    });
    expect(text(small, ".public__result")).toContain("+under 0.1 points of V2 share since");
    const same = await shown({
      ...report,
      rounds: [point(1, { reached: 2000, v2: 1400 }), point(0)],
    });
    expect(text(same, ".public__result")).toContain("No change in the V2 share since");
  });

  it("shows no change against a round over other families, and says why", async () => {
    const el = await shown({ ...report, rounds: [point(1, { onion: null }), point(0)] });
    expect(text(el, ".public__result")).toContain(
      "No change shown: the round before measured other address families.",
    );
  });

  it("says the trend needs two rounds when one is kept", async () => {
    const el = await shown({ ...report, rounds: [point(0)] });
    expect(text(el, ".public__result")).toContain("The first round kept. A change needs two.");
    expect(text(el, ".public__trend")).toContain("One round kept so far. The trend needs two.");
  });

  it("says a round cut off is a floor, once, and marks it in the chart", async () => {
    const el = await shown(cut);
    expect(texts(el, ".public__floor")).toStrictEqual([
      "This round ran out of time before every visit was finished, so its counts are a floor.",
    ]);
    expect(el.querySelectorAll(".chart__partial")).toHaveLength(1);
    expect(text(el, ".public__result")).not.toContain("No change shown");
    expect(text(el, ".nodes__legend")).toContain("Diamonds mark rounds cut off");
  });

  it("has no split to draw for a round that reached nothing", async () => {
    const el = await shown({
      ...report,
      latest: { ...report.latest, reached: 0, v2: 0 },
      rounds: [point(1), point(0, { reached: 0, v2: 0, ipv4: 0, onion: 0 })],
    });
    expect(text(el, ".public__result")).toContain("This round reached no endpoint");
    expect(el.querySelector(".public__parts")).toBeNull();
  });
});
