import { afterEach, expect, test, vi } from "vitest";
import { mount, waitFor } from "../../components/test-utils";
import NodesPage from "./NodesPage";

vi.mock(import("../../lib/config"), () => ({
  loadConfig: async () => ({
    networks: ["mainnet", "signet"],
    version: "",
    ark: {},
    nodes: ["mainnet", "signet"],
    lightning: [],
    broadcast: false,
    observatory: ["signet"],
  }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const time = Math.floor(Date.now() / 900_000) * 900 - 3600;
const point = { time, ipv4: 8, ipv6: 2, connected: 3 };
const report = {
  from: time - 95 * 900,
  interval: 900,
  expected: 96,
  day_ago: { ...point, time: time - 86400, ipv4: 6 },
  week_ago: null,
  points: [{ ...point, time: time - 1800 + 23, ipv4: 7 }, point],
};
function serve(reply: (url: string) => Response) {
  const book = vi.fn<typeof reply>(reply);
  vi.stubGlobal("fetch", async (url: string) =>
    url.includes("address-book") ? book(url) : Response.json({ error: "offline" }, { status: 502 }),
  );
  return book;
}

test("advertises reports on the configured network even when peers are offline, without fetching them", async () => {
  const request = serve(() => Response.json(report));
  const signet = mount(() => <NodesPage />, "/signet/nodes");
  const main = mount(() => <NodesPage />, "/nodes");
  await waitFor(() =>
    expect(signet.querySelector("a[href='/signet/nodes?view=address-book']")).not.toBeNull(),
  );
  await waitFor(() => expect(main.textContent).toContain("Could not update peer observations"));
  expect(main.textContent).not.toContain("Address book");
  expect(request).not.toHaveBeenCalled();
});

test("uses known endpoints, the exact comparisons and only sampled quarter hours", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  const request = serve(() => Response.json(report));
  const el = mount(() => <NodesPage />, "/signet/nodes?view=address-book&period=unknown");
  await waitFor(() => expect(el.querySelector(".chart__csv")).not.toBeNull());
  expect(request).toHaveBeenCalledWith("/signet/app/nodes/address-book?period=24h");
  expect(el.textContent).not.toContain("Could not update peer observations");
  expect(el.textContent).toContain("Updates delayed");
  expect(el.textContent).toContain("2 of 96");
  expect(el.querySelector(".book strong")?.textContent).toBe("10");
  expect(Array.from(el.querySelectorAll(".book dd"), (n) => n.textContent)).toStrictEqual([
    "3",
    "+2 (+25.0%)",
    "—",
  ]);
  expect(el.querySelector(".periods a[href$='30d']")?.getAttribute("href")).toBe(
    "/signet/nodes?view=address-book&period=30d",
  );
  const ticks = Array.from(el.querySelectorAll(".chart__tick text"), (n) => n.textContent);
  expect(ticks.length).toBeGreaterThan(1);
  expect(new Set(ticks).size).toBe(ticks.length);
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
});

test("exports the first zero reading and omits the percentage against a zero baseline", async () => {
  const zero = { ...point, ipv4: 0, ipv6: 0, connected: 0 };
  const request = serve(() =>
    Response.json({
      ...report,
      from: time - 671 * 900,
      expected: 672,
      points: [zero],
      day_ago: zero,
    }),
  );
  const el = mount(() => <NodesPage />, "/signet/nodes?view=address-book&period=7d");
  await waitFor(() => expect(el.querySelector(".chart__figures")).not.toBeNull());
  expect(request).toHaveBeenCalledWith("/signet/app/nodes/address-book?period=7d");
  expect(el.querySelector(".book strong")?.textContent).toBe("0");
  expect(el.querySelector(".book__split")?.childElementCount).toBe(0);
  expect(el.textContent).toContain("1 of 672");
  expect(el.textContent).not.toContain("%");
  expect(el.querySelector(".chart__csv")).not.toBeNull();
});

test("distinguishes a disabled report from a retryable failure", async () => {
  let status = 503;
  serve(() => Response.json({ error: "address book unavailable" }, { status }));
  const el = mount(() => <NodesPage />, "/signet/nodes?view=address-book");
  await waitFor(() => expect(el.textContent).toContain("Waiting for an address book report"));
  expect(el.querySelector('[role="status"]')?.textContent).toContain(
    "Waiting for an address book report",
  );
  status = 404;
  el.querySelector<HTMLButtonElement>(".state--empty button")?.click();
  await waitFor(() => expect(el.textContent).toContain("reports are off"));
  expect(el.querySelector(".book")).toBeNull();
});

test("keeps the period controls with the summary and pauses peer polling while reading the book", async () => {
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const peers = vi.fn<() => Response>(() => Response.json({ error: "offline" }, { status: 502 }));
  vi.stubGlobal("fetch", async (url: string) =>
    url.includes("address-book") ? pending.then(() => Response.json(report)) : peers(),
  );
  const el = mount(() => <NodesPage />, "/signet/nodes?view=address-book");
  await waitFor(() => expect(el.textContent).toContain("Loading address book history"));
  expect(el.querySelector(".periods")).toBeNull();
  release();
  await waitFor(() => expect(el.querySelector(".periods")).not.toBeNull());
  expect(el.querySelector(".book strong")?.textContent).toBe("10");
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(el.querySelector(".chart__csv")).not.toBeNull());
  expect(peers).toHaveBeenCalledOnce();
  el.querySelector<HTMLAnchorElement>(".nodes__views a")?.click();
  await waitFor(() => expect(el.textContent).toContain("Could not update peer observations"));
  expect(peers).toHaveBeenCalledTimes(2);
});

test("checks the actual time on tab return even before the shared clock ticks", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue((time + 300) * 1000);
  const request = serve(() => Response.json(report));
  const el = mount(() => <NodesPage />, "/signet/nodes?view=address-book");
  await waitFor(() => expect(el.querySelector(".book strong")).not.toBeNull());
  clock.mockReturnValue((time + 900) * 1000);
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
});

test.each([429, 503])(
  "keeps a busy response (%i) distinct from a missing first report",
  async (status) => {
    serve(() => Response.json({ error: "server busy" }, { status }));
    const el = mount(() => <NodesPage />, "/signet/nodes?view=address-book");
    await waitFor(() =>
      expect(el.querySelector('[role="status"]')?.textContent).toContain("server is busy"),
    );
    expect(el.textContent).not.toContain("Waiting for an address book report");
    expect(el.querySelector(".book__history")).toBeNull();
  },
);

test("shows a failed period beside the choices without offering the previous CSV", async () => {
  serve((url) =>
    url.endsWith("period=7d")
      ? Response.json({ error: "unavailable" }, { status: 502 })
      : Response.json(report),
  );
  const el = mount(() => <NodesPage />, "/signet/nodes?view=address-book");
  await waitFor(() => expect(el.querySelector(".chart__csv")).not.toBeNull());
  el.querySelector<HTMLAnchorElement>(".periods a[href$='7d']")?.click();
  await waitFor(() =>
    expect(el.querySelector('.book__history [role="alert"]')?.textContent).toContain(
      "Could not update the address book",
    ),
  );
  expect(el.querySelector(".book strong")?.textContent).toBe("10");
  expect(el.querySelector(".periods a[aria-current='page']")?.getAttribute("href")).toContain(
    "period=7d",
  );
  expect(el.querySelector(".chart__csv")).toBeNull();
});

test("coverage counts only measured snapshots and keeps the local book separate", async () => {
  const coverage = {
    known: 18,
    reporting: 2,
    observers: 3,
    shared: 2,
    reached_v4: 4,
    reached_v6: 1,
    matched: 3,
  };
  const request = serve(() =>
    Response.json({ ...report, points: [report.points[0], { ...point, coverage }] }),
  );
  const el = mount(() => <NodesPage />, "/signet/nodes?view=coverage");
  await waitFor(() => expect(el.querySelector(".chart__csv")).not.toBeNull());
  expect(el.querySelector(".book strong")?.textContent).toBe("5");
  expect(Array.from(el.querySelectorAll(".book dd"), (n) => n.textContent)).toStrictEqual([
    "2 of 3",
    "2",
    "3 of 18",
  ]);
  expect(el.textContent).toContain("Partial coverage");
  expect(el.textContent).toContain("1 of 96 quarter hours sampled");
  expect(el.querySelector(".periods a[href$='7d']")?.getAttribute("href")).toBe(
    "/signet/nodes?view=coverage&period=7d",
  );
  el.querySelector<HTMLAnchorElement>(".nodes__views a[href$='view=address-book']")?.click();
  await waitFor(() => expect(el.querySelector(".book strong")?.textContent).toBe("10"));
  expect(el.textContent).toContain("2 of 96 quarter hours sampled");
  expect(request).toHaveBeenCalledOnce();
});

test("coverage distinguishes old records from a measured zero", async () => {
  let response = Response.json(report);
  serve(() => response);
  const el = mount(() => <NodesPage />, "/signet/nodes?view=coverage");
  await waitFor(() => expect(el.textContent).toContain("No coverage snapshots in this period"));
  expect(el.querySelector(".chart__csv")).toBeNull();
  response = Response.json({
    ...report,
    points: [
      {
        ...point,
        time: time - 900,
        connected: 0,
        coverage: {
          observers: 1,
          reporting: 1,
          known: 10,
          shared: 0,
          reached_v4: 0,
          reached_v6: 0,
          matched: 0,
        },
      },
      // A clock rollback can put a pre-migration row after a measured snapshot.
      point,
    ],
  });
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(el.querySelector(".book strong")?.textContent).toBe("0"));
  expect(el.textContent).not.toContain("Partial coverage");
  await waitFor(() => expect(el.querySelector(".chart__csv")).not.toBeNull());
});

test("a legacy-only day still offers longer periods with measured coverage", async () => {
  const snapshot = {
    ...point,
    time: time - 25 * 3600,
    coverage: {
      observers: 1,
      reporting: 1,
      known: 10,
      shared: 0,
      reached_v4: 3,
      reached_v6: 0,
      matched: 3,
    },
  };
  serve((url) =>
    Response.json(
      url.endsWith("7d")
        ? {
            ...report,
            from: time - 671 * 900,
            expected: 672,
            points: [snapshot, ...report.points],
          }
        : report,
    ),
  );
  const el = mount(() => <NodesPage />, "/signet/nodes?view=coverage");
  const empty = async () => {
    await waitFor(() => expect(el.textContent).toContain("No coverage snapshots in this period"));
    expect(el.querySelector(".book")).toBeNull();
    expect(el.querySelector(".chart__csv")).toBeNull();
    expect(el.querySelectorAll(".periods a")).toHaveLength(3);
  };
  await empty();
  el.querySelector<HTMLAnchorElement>(".periods a[href$='7d']")?.click();
  await waitFor(() => expect(el.querySelector(".chart__csv")).not.toBeNull());
  expect(el.querySelector(".book strong")?.textContent).toBe("3");
  el.querySelector<HTMLAnchorElement>(".periods a[href$='24h']")?.click();
  await empty();
});

test("tracks a selected release or protocol without filling in unknown counts", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  const coverage = {
    observers: 2,
    reporting: 1,
    reached_v4: 4,
    reached_v6: 0,
    known: 10,
    shared: 0,
    matched: 3,
  };
  const sample = (offset: number, software: Record<string, number>) => ({
    ...point,
    time: time - offset * 900,
    coverage,
    versions: { software, protocol: { "70016": 4 } },
  });
  const request = serve((url) =>
    url.endsWith("30d")
      ? Response.json({ error: "offline" }, { status: 502 })
      : Response.json({
          ...report,
          points: [
            { ...point, time: time - 3600, coverage },
            sample(3, { "Bitcoin Core 30": 4 }),
            sample(2, { "Bitcoin Core 30": 3, "Remaining versions": 1 }),
            { ...sample(1, {}), coverage: { ...coverage, reached_v4: 0 } },
            sample(0, { "Bitcoin Core 30": 3, "rbitcoin 0.10": 1 }),
          ],
        }),
  );
  const el = mount(() => <NodesPage />, "/signet/nodes?view=coverage");
  const selected = () => el.querySelector(".adoption [aria-pressed=true]");
  const csv = () => el.querySelector(".adoption .chart__csv")?.getAttribute("aria-label");
  await waitFor(() => expect(csv()).toContain("Bitcoin Core 30"));
  expect(selected()?.textContent).toContain("75.0%");
  el.querySelector<HTMLButtonElement>(".adoption [aria-pressed=false]")?.click();
  await waitFor(() => expect(csv()).toContain("rbitcoin 0.10"));
  const details = el.querySelector<HTMLDetailsElement>(".adoption details");
  if (!details) throw new Error("missing adoption figures");
  details.open = true;
  details.dispatchEvent(new Event("toggle"));
  const rows = () => el.querySelectorAll(".adoption tbody tr");
  await waitFor(() => expect(rows()).toHaveLength(2));
  expect(rows()[1]?.textContent).toContain("0.0%");
  expect(rows()[0]?.textContent).toContain("25.0%");
  el.querySelector<HTMLButtonElement>(".adoption .nodes__switch")?.click();
  await waitFor(() => expect(csv()).toContain("Protocol 70016"));
  expect(request).toHaveBeenCalledOnce();
  el.querySelector<HTMLAnchorElement>(".periods a[href$='7d']")?.click();
  await waitFor(() => expect(csv()).toContain("Protocol 70016 adoption over 7 days"));
  el.querySelector<HTMLAnchorElement>(".periods a[href$='30d']")?.click();
  await waitFor(() => expect(el.querySelector(".book__history [role=alert]")).not.toBeNull());
  expect(el.querySelector(".adoption")).toBeNull();
});
