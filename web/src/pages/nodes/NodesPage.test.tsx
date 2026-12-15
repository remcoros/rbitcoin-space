import { afterEach, expect, test, vi } from "vitest";
import { mount, waitFor } from "../../components/test-utils";
import NodesPage from "./NodesPage";

vi.mock(import("../../lib/config"), () => ({
  loadConfig: async () => null,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const start = Math.floor(Date.now() / 1000) - 600;
const sample = {
  summary: {
    time: start,
    total: 1,
    v2: 1,
    ages: [1, 0, 0, 0, 0, 0],
    clients: { "Bitcoin Core": 1 },
    versions: { "Bitcoin Core 31.0": 1 },
    networks: { IPv6: 1 },
    history: [{ time: start, inbound: 1, outbound: 0 }],
  },
  peers: [
    {
      network: "IPv6",
      transport: "v2",
      inbound: true,
      client: "Bitcoin Core",
      release: "31.0",
      minutes: 2,
    },
  ],
  page: 1,
  pages: 1,
};
test("shows the selected network's sessions, keeps stale data marked and switches breakdowns locally", async () => {
  const ask = vi.fn<(url: string) => Promise<Response>>(async () => Response.json(sample));
  vi.stubGlobal("fetch", ask);
  const el = mount(() => <NodesPage />, "/signet/nodes");
  await waitFor(() => expect(el.querySelector("tbody")?.textContent).toContain("31.0"));
  expect(ask.mock.calls[0]?.[0]).toBe("/signet/app/nodes?page=1");
  expect(el.textContent).toContain("Updates delayed");
  expect(el.querySelector(".nodes__rank")?.textContent).toContain("100.0%");
  el.querySelector<HTMLButtonElement>(".nodes__switch")?.click();
  await waitFor(() =>
    expect(el.querySelector(".nodes__rank")?.textContent).toContain("Bitcoin Core 31.0"),
  );
  expect(ask).toHaveBeenCalledOnce();
});
test("distinguishes a completed empty observation from disabled monitoring", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      ...sample,
      peers: [],
      summary: {
        ...sample.summary,
        total: 0,
        v2: 0,
        ages: [0, 0, 0, 0, 0, 0],
        clients: {},
        versions: {},
        networks: {},
        history: [{ time: start, inbound: 0, outbound: 0 }],
      },
    }),
  );
  const el = mount(() => <NodesPage />, "/nodes");
  await waitFor(() => expect(el.textContent).toContain("No connected peers"));
  expect(el.querySelector(".nodes__rank")).toBeNull();
});
test("explains a disabled network without inventing an empty observation", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "not found" }, { status: 404 }));
  const el = mount(() => <NodesPage />, "/nodes");
  await waitFor(() => expect(el.textContent).toContain("observations are off"));
  expect(el.querySelector(".nodes__total")).toBeNull();
});

test.each([0, 1])("shows distinct whole-number ticks with a maximum of %i peer(s)", async (n) => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  const history = [start - 300, start].map((time) => ({ time, inbound: n, outbound: 0 }));
  vi.stubGlobal("fetch", async () =>
    Response.json({ ...sample, summary: { ...sample.summary, total: n, history } }),
  );
  const el = mount(() => <NodesPage />, "/nodes");
  await waitFor(() => expect(el.querySelector(".chart__tick")).not.toBeNull());
  const ticks = Array.from(el.querySelectorAll(".chart__tick text"), (t) => Number(t.textContent));
  expect(ticks.length).toBeGreaterThan(1);
  expect(ticks.every((tick) => Number.isInteger(tick))).toBe(true);
  expect(new Set(ticks).size).toBe(ticks.length);
});

test("refreshes the page still in view when a connection leaves during pagination", async () => {
  const ask = vi
    .fn<(url: string) => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ ...sample, pages: 2 }))
    .mockImplementation(async () => Response.json(sample));
  vi.stubGlobal("fetch", ask);
  const el = mount(() => <NodesPage />, "/nodes");
  await waitFor(() => expect(el.querySelector(".pagination")).not.toBeNull());
  el.querySelector<HTMLButtonElement>(".pagination button:last-child")?.click();
  await waitFor(() => expect(el.querySelector(".pagination")).toBeNull());
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(ask).toHaveBeenCalledTimes(3));
  expect(ask.mock.calls.map(([url]) => url)).toStrictEqual([
    "/app/nodes?page=1",
    "/app/nodes?page=2",
    "/app/nodes?page=1",
  ]);
});

const day = 86400;
const today = Math.floor(start / day) * day;
const observation = {
  first: today + 60,
  ipv4: 7,
  ipv6: 3,
  hours: [5, ...Array.from({ length: 23 }, () => 0)],
  clients: { "Bitcoin Core": 8, Other: 2 },
  days: [
    { start: today - 91 * day, ipv4: 5, ipv6: 0 },
    { start: today - 8 * day, ipv4: 0, ipv6: 0 },
    { start: today - 3 * day, ipv4: 10, ipv6: 10 },
    { start: today - 2 * day, ipv4: 9, ipv6: 1 },
    { start: today - day, ipv4: 7, ipv6: 1 },
  ],
};

test("keeps a partial window out of daily changes and compares exact UTC dates", async () => {
  const ask = vi.fn<() => Promise<Response>>(async () =>
    Response.json({
      ...sample,
      summary: { ...sample.summary, time: today + 300, observation },
    }),
  );
  vi.stubGlobal("fetch", ask);
  const el = mount(() => <NodesPage />, "/signet/nodes?view=network");
  await waitFor(() => expect(el.querySelector(".nodes__changes")).not.toBeNull());
  expect(el.querySelector(".nodes__total strong")?.textContent).toBe("10");
  expect(el.querySelector(".nodes__views a:last-child")?.getAttribute("href")).toBe(
    "/signet/nodes?view=network",
  );
  expect(el.textContent).toContain("Incomplete day");
  expect(el.textContent).toContain("Restart recovery status unknown");
  expect(el.textContent).not.toContain("starts a fresh count");
  expect(el.textContent).toContain("only complete days");
  expect(el.textContent).not.toContain("most sampled minutes");
  expect(el.querySelector(".nodes__hours")?.childElementCount).toBe(24);
  expect(
    Array.from(el.querySelectorAll(".nodes__changes dd"), (cell) => cell.textContent),
  ).toStrictEqual(["8", "−2 (−20.0%)", "+8", "—", "+3 (+60.0%)"]);
  el.querySelector<HTMLButtonElement>(".nodes__range button:last-child")?.click();
  await waitFor(() =>
    expect(el.querySelector(".nodes__range button:last-child")?.getAttribute("aria-pressed")).toBe(
      "true",
    ),
  );
  expect(ask).toHaveBeenCalledOnce();
});

test("the first valid zero sample is distinct from missing daily history", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      ...sample,
      summary: {
        ...sample.summary,
        time: today,
        observation: {
          ...observation,
          first: today,
          ipv4: 0,
          ipv6: 0,
          clients: {},
          hours: [1],
          days: [],
          partial_days: [],
          recovery: false,
        },
      },
    }),
  );
  const el = mount(() => <NodesPage />, "/nodes?view=network");
  await waitFor(() => expect(el.querySelector(".nodes__total strong")?.textContent).toBe("0"));
  expect(el.textContent).toContain("No gaps so far");
  expect(el.textContent).toContain("after midnight UTC");
  expect(el.textContent).toContain("resets on restart");
  expect(el.textContent).toContain("most sampled minutes");
  expect(el.querySelector(".nodes__changes")).toBeNull();
  expect(el.querySelector(".chart__csv")).toBeNull();
});

test("offers figures and CSV with one complete day and lists elapsed hours", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      ...sample,
      summary: {
        ...sample.summary,
        time: today + 3600,
        observation: { ...observation, days: observation.days.slice(-1) },
      },
    }),
  );
  const el = mount(() => <NodesPage />, "/nodes?view=network");
  await waitFor(() => expect(el.querySelector(".chart__csv")).not.toBeNull());
  expect(el.querySelector(".chart__figures")).not.toBeNull();
  const hours = el.querySelectorAll(".nodes__hourly li");
  expect(hours).toHaveLength(2);
  expect(hours[0]?.textContent).toContain("00:00 UTC · 5 of 60 minutes");
  expect(hours[1]?.textContent).toContain("01:00 UTC · 0 of 60 minutes");
});

test("shows a saved zero on a partial day before there are any complete days", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(320);
  const report = {
    ...observation,
    recovery: true,
    days: [],
    partial_days: [{ start: today - day, ipv4: 0, ipv6: 0, minutes: 1 }],
  };
  vi.stubGlobal("fetch", async () =>
    Response.json({ ...sample, summary: { ...sample.summary, observation: report } }),
  );
  const el = mount(() => <NodesPage />, "/nodes?view=network");
  await waitFor(() => expect(el.querySelector(".chart__partial")).not.toBeNull());
  expect(el.textContent).toContain("Restart recovery enabled");
  expect(el.textContent).toContain("matching checkpoint");
  expect(el.querySelector(".nodes__changes")).toBeNull();
  expect(el.querySelector(".chart__csv")).not.toBeNull();
  expect(el.querySelector(".chart__caption")?.textContent).toContain("0 complete and 1 incomplete");
  expect(el.querySelector("[role=slider]")?.getAttribute("aria-valuetext")).toContain(
    "Endpoints 0, IPv4 0, IPv6 0, Minutes sampled 1, Coverage 0.07% partial",
  );
});

test("interleaves incomplete days without joining the line or using them in changes", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(320);
  const point = (ago: number) => ({ start: today - ago * day, ipv4: 5, ipv6: 1 });
  const report = {
    ...observation,
    days: [point(9), point(5), point(4), point(2)],
    partial_days: [
      { ...point(31), minutes: 10 },
      { ...point(8), minutes: 1425 },
      { ...point(3), minutes: 1426 },
      { ...point(1), minutes: 1439, ipv4: 9 },
    ],
  };
  const ask = vi.fn<() => Promise<Response>>(async () =>
    Response.json({ ...sample, summary: { ...sample.summary, observation: report } }),
  );
  vi.stubGlobal("fetch", ask);
  const el = mount(() => <NodesPage />, "/nodes?view=network");
  const slider = () => el.querySelector<HTMLElement>("[role=slider]");
  const reading = () => slider()?.getAttribute("aria-valuetext");
  await waitFor(() => expect(el.querySelectorAll(".chart__partial")).toHaveLength(3));
  expect(el.querySelector(".chart__line")?.getAttribute("d")?.match(/L/g)).toHaveLength(1);
  expect(Array.from(el.querySelectorAll(".nodes__changes dd"), (d) => d.textContent)).toStrictEqual(
    ["6", "—", "0 (0.0%)", "—", "—"],
  );
  expect(reading()).toContain("Endpoints 10");
  expect(reading()).toContain("99.93% near complete");
  const summary = el.querySelector(".chart__caption")?.textContent;
  expect(summary).toContain("Endpoints on complete days went from 6");
  expect(summary).toContain("lowest 6, highest 6");
  expect(summary).toContain("4 complete and 3 incomplete");
  const key = (k: string) =>
    slider()?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  key("ArrowLeft");
  await waitFor(() => expect(reading()).toContain("100% complete"));
  key("ArrowLeft");
  await waitFor(() => expect(reading()).toContain("99.03% near complete"));
  key("Home");
  await waitFor(() => expect(reading()).toContain("100% complete"));
  key("ArrowRight");
  await waitFor(() => expect(reading()).toContain("98.96% partial"));
  el.querySelector<HTMLButtonElement>(".nodes__range button:last-child")?.click();
  await waitFor(() => expect(el.querySelectorAll(".chart__partial")).toHaveLength(4));
  expect(reading()).toContain("99.93% near complete");
  expect(ask).toHaveBeenCalledOnce();
});
