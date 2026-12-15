import { afterEach, expect, test, vi } from "vitest";
import { mount, waitFor } from "../../components/test-utils";
import { byNetwork, byCountry, concentration, type GeographyReport } from "./distribution";
import NodesPage from "./NodesPage";

vi.mock(import("../../lib/config"), () => ({ loadConfig: async () => null }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const time = Math.floor(Date.now() / 900_000) * 900 - 3600;
const at = { time, reporting: 1, observers: 2, edition: "2026-12" };
const known = {
  countries: { DE: 4, US: 5, SG: 1 },
  unknown_country: 2,
  networks: [
    { asn: 64496, organization: "<img>", count: 8 },
    { asn: 64497, organization: null, count: 3 },
  ],
  unknown_network: 1,
  other_networks: 0,
};
const reached = {
  countries: {},
  unknown_country: 0,
  networks: [],
  unknown_network: 0,
  other_networks: 0,
};
const point = {
  ...at,
  known: { total: 12, top_five_countries: 10, top_five_networks: 11 },
  reached: { total: 0, top_five_countries: 0, top_five_networks: 0 },
};
const snapshot = { ...at, known, reached };
const report: GeographyReport = {
  interval: 900,
  from: time - 95 * 900,
  expected: 96,
  latest: snapshot,
  day_ago: { ...snapshot, time: time - 86400, known: { ...known, countries: { DE: 6, US: 4 } } },
  week_ago: null,
  points: [{ ...point, time: time - 1800 + 17 }, point],
};

function open(reply: (url: string) => Response) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  const requests = vi.fn<typeof reply>(reply);
  vi.stubGlobal("fetch", async (url: string) =>
    url.includes("/nodes/geography?")
      ? requests(url)
      : Response.json({ error: "offline" }, { status: 503 }),
  );
  const el = mount(() => <NodesPage />, "/signet/nodes?view=geography&period=invalid");
  return { el, requests };
}

test("distinguishes absent countries, unranked AS numbers and missing baseline samples", () => {
  expect(byCountry(known, report.day_ago?.known).map((r) => r.previous)).toStrictEqual([4, 6, 0]);
  expect(byNetwork(known, undefined)[0]?.previous).toBeUndefined();
  expect(byNetwork(known, reached)[0]?.previous).toBe(0);
  const tail = { ...known, networks: known.networks.slice(0, 1), other_networks: 3 };
  expect(byNetwork(known, tail).map((r) => r.previous)).toStrictEqual([8, undefined]);
});
test("concentration keeps time gaps, unknowns in the denominator and zero samples in the figures", () => {
  const plot = concentration(report, "known");
  expect(plot.times).toStrictEqual([time - 1800, time]);
  expect(plot.series[0].values[0]).toBeCloseTo(83.333);
  expect(plot.series[1].values[0]).toBeCloseTo(91.667);
  const empty = concentration(report, "reached");
  expect(empty.series[0].values).toStrictEqual([null, null]);
  expect(empty.notes.map((n) => n.values[0])).toStrictEqual([0, 1, 2]);
});
test("ranks observed locations, changes the comparison and switches to empty reached data locally", async () => {
  const { el, requests } = open(() => Response.json(report));
  await waitFor(() => expect(el.querySelector(".chart__csv")).not.toBeNull());
  expect(el.textContent).toContain("Updates delayed");
  expect(el.textContent).toContain("Partial coverage");
  expect(el.textContent).toContain("IP Geolocation by DB-IP");
  expect(
    el.querySelector(".nodes__views [aria-current=page]")?.previousElementSibling?.textContent,
  ).toBe("Address book");
  const deltas = () =>
    Array.from(el.querySelectorAll(".geo__ranks li .mono:last-child"), (n) => n.textContent);
  expect(deltas()).toStrictEqual(["+1", "−2", "+1"]);
  expect(el.querySelector(".geo__pick span")?.textContent).toContain("41.7%");
  el.querySelector<HTMLButtonElement>(".geo__ranks li:last-child button")?.click();
  await waitFor(() => expect(el.querySelector(".geo__pick span")?.textContent).toContain("8.3%"));
  const select = el.querySelector<HTMLSelectElement>(".geo__ranks select");
  if (!select) throw new Error("Missing comparison control");
  select.value = "week";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await waitFor(() => expect(deltas()).toStrictEqual(["—", "—", "—"]));
  el.querySelector<HTMLButtonElement>(".geo__tabs button:last-child")?.click();
  await waitFor(() => expect(el.textContent).toContain("<img> · AS64496"));
  expect(el.querySelector(".geo img")).toBeNull();
  el.querySelector<HTMLButtonElement>(".geo__toggle button:last-child")?.click();
  await waitFor(() => expect(el.textContent).toContain("No country data"));
  expect(el.querySelector(".chart__csv")).not.toBeNull();
  expect(requests).toHaveBeenCalledExactlyOnceWith("/signet/app/nodes/geography?period=24h");
});

test("a focused country overrides a stationary map preview and keeps focus on refresh", async () => {
  let latest = snapshot;
  const { el } = open(() => Response.json({ ...report, latest }));
  await waitFor(() => expect(el.querySelector(".geo__world")).not.toBeNull());
  const singapore = el.querySelector<HTMLButtonElement>(".geo__ranks li:last-child button");
  if (!singapore) throw new Error("Missing country button");
  const select = async () => {
    singapore.focus();
    singapore.click();
    await waitFor(() => expect(singapore.getAttribute("aria-pressed")).toBe("true"));
  };
  await select();
  el.querySelector('.geo__world [data-band="5"]')?.dispatchEvent(
    new PointerEvent("pointerenter", { pointerType: "mouse" }),
  );
  await waitFor(() => expect(singapore.getAttribute("aria-pressed")).toBe("false"));
  await select();
  latest = { ...snapshot, reporting: 2 };
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(el.textContent).toContain("2 of 2 observers"));
  expect(document.activeElement).toBe(singapore);
});

test("retries a failed return to a period even while its saved report is fresh", async () => {
  vi.spyOn(Date, "now").mockReturnValue((time + 300) * 1000);
  let busy = false;
  const { el, requests } = open(() =>
    busy ? Response.json({ error: "server busy" }, { status: 503 }) : Response.json(report),
  );
  await waitFor(() => expect(el.querySelector(".chart__csv")).not.toBeNull());
  busy = true;
  el.querySelector<HTMLAnchorElement>(".periods a[href$='7d']")?.click();
  await waitFor(() => expect(el.textContent).toContain("This page checks again every minute"));
  el.querySelector<HTMLAnchorElement>(".periods a[href$='24h']")?.click();
  await waitFor(() => {
    expect(el.querySelector(".chart__csv")).not.toBeNull();
    expect(el.textContent).toContain("This page checks again every minute");
  });
  busy = false;
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(requests).toHaveBeenCalledTimes(4));
  await waitFor(() => expect(el.textContent).not.toContain("This page checks again every minute"));
  expect(requests).toHaveBeenLastCalledWith("/signet/app/nodes/geography?period=24h");
});

test("legacy periods keep longer ranges available and failed switches hide the previous CSV", async () => {
  const { el } = open((url) => {
    if (url.endsWith("30d")) return Response.json({ error: "missing" }, { status: 502 });
    return Response.json(
      url.endsWith("24h")
        ? { ...report, latest: null, points: [] }
        : { ...report, expected: 672, from: time - 671 * 900 },
    );
  });
  await waitFor(() => expect(el.textContent).toContain("No geography snapshots"));
  expect(el.querySelector(".chart__csv")).toBeNull();
  el.querySelector<HTMLAnchorElement>(".periods a[href$='7d']")?.click();
  await waitFor(() => expect(el.querySelector(".chart__csv")).not.toBeNull());
  el.querySelector<HTMLAnchorElement>(".periods a[href$='30d']")?.click();
  await waitFor(() => expect(el.textContent).toContain("Could not update geography"));
  expect(el.querySelector(".chart__csv")).toBeNull();
  expect(el.querySelector(".geo__world")).not.toBeNull();
});
