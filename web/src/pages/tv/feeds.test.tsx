import { type Accessor, createSignal, flush, type Setter } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, waitFor } from "../../components/test-utils";
import { clearApiCache } from "../../lib/api";
import { FakeSocket } from "../../lib/fakes";
import { useLiveStatus } from "../../lib/live";
import { history } from "../mempool/testdata";
import { createTvMempool, type TvMempool } from "./live";
import { createHistory, type HistoryFeed } from "./MempoolChart";

/** Each path's answer, by the path after the network's prefix (`/app/mempool/history/2h`). */
let replies: Record<string, () => Response | Promise<Response>>;
let asks: string[];
/** Each ask's signal, so a test can see whether one was cut off. */
let signals: (AbortSignal | undefined)[];
let start = Date.now();
/** The real timer, kept before the fake clock replaces it. */
const realTimeout = globalThis.setTimeout;

beforeEach(() => {
  // Answers are remembered page-wide, so each test starts well past the others' clock.
  start += 3_600_000;
  vi.useFakeTimers({ now: start, toFake: ["setTimeout", "clearTimeout", "setInterval", "Date"] });
  clearApiCache();
  asks = [];
  signals = [];
  replies = {};
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url, "http://x").pathname.replace(/^\/regtest/, "");
    asks.push(path);
    signals.push(init?.signal ?? undefined);
    const reply = replies[path];
    // A real reply comes back on a later task, outside the fake clock (as a body read does
    // under load): tests wait on what the page shows, never on the clock alone.
    await new Promise((resolve) => {
      realTimeout(resolve, 0);
    });
    return reply ? reply() : new Response("{}", { status: 404 });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const HISTORY = "/app/mempool/history/2h";
const historyAsks = () => asks.filter((a) => a === HISTORY).length;
const busy = () =>
  Response.json({ error: "busy; retry" }, { status: 503, headers: { "Retry-After": "1" } });

describe("the TV view's history", () => {
  let feed: HistoryFeed;
  let setTip: Setter<string | undefined>;
  let setOff: Setter<boolean>;
  function Probe() {
    const [tip, set] = createSignal<string>();
    const [off, turn] = createSignal(false);
    setTip = set;
    setOff = turn;
    feed = createHistory("regtest", tip, off);
    return null;
  }

  it("asks once as it opens, not again when the first tip arrives", async () => {
    replies[HISTORY] = () => Response.json(history());
    mount(() => <Probe />, "/regtest/tv");
    await waitFor(() => expect(feed.history()).toBeDefined());
    setTip("a");
    flush();
    await vi.advanceTimersByTimeAsync(100);
    expect(historyAsks()).toBe(1);
    setTip("b");
    flush();
    await vi.advanceTimersByTimeAsync(100);
    expect(historyAsks()).toBe(2);
  });

  it("lets an ask waiting out a refusal settle, then asks once for what came meanwhile", async () => {
    let refusals = 2;
    replies[HISTORY] = () => (refusals-- > 0 ? busy() : Response.json(history()));
    mount(() => <Probe />, "/regtest/tv");
    await vi.advanceTimersByTimeAsync(10);
    // Two blocks and a minute while the first ask backs off: none aborts it.
    setTip("a");
    flush();
    setTip("b");
    flush();
    setTip("c");
    flush();
    // The first ask and its two retries, then one for everything that came while it was out.
    await waitFor(async () => {
      await vi.advanceTimersByTimeAsync(500);
      expect(feed.history()).toBeDefined();
      expect(historyAsks()).toBe(4);
    });
    expect(feed.failed()).toBe(false);
    expect(signals.filter((x) => x?.aborted === true)).toHaveLength(0);
  });

  it("stops asking once the server says it keeps no history", async () => {
    replies[HISTORY] = () =>
      Response.json(
        { error: "mempool history needs a data directory on this server" },
        { status: 503 },
      );
    mount(() => <Probe />, "/regtest/tv");
    await waitFor(() => expect(feed.noStore()).toBe(true));
    setTip("a");
    flush();
    setTip("b");
    flush();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(historyAsks()).toBe(1);
  });

  it("drops an ask waiting out refusals when the tab hides, and asks once when it is shown", async () => {
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    const turn = (to: boolean) => {
      hidden = to;
      document.dispatchEvent(new Event("visibilitychange"));
    };
    try {
      replies[HISTORY] = busy;
      mount(() => <Probe />, "/regtest/tv");
      await vi.advanceTimersByTimeAsync(10);
      expect(historyAsks()).toBe(1);
      turn(true);
      setTip("a");
      flush();
      setTip("b");
      flush();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      // No retry and no new ask while hidden: the one that was out is cut off.
      expect(historyAsks()).toBe(1);
      expect(signals[0]?.aborted).toBe(true);
      replies[HISTORY] = () => Response.json(history());
      turn(false);
      await waitFor(() => expect(feed.history()).toBeDefined());
      expect(historyAsks()).toBe(2);
    } finally {
      Reflect.deleteProperty(document, "hidden");
    }
  });

  it("drops an ask waiting out refusals once the mempool is not tracked, and asks when it is", async () => {
    replies[HISTORY] = busy;
    mount(() => <Probe />, "/regtest/tv");
    await vi.advanceTimersByTimeAsync(10);
    expect(historyAsks()).toBe(1);
    setOff(true);
    flush();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(historyAsks()).toBe(1);
    expect(signals[0]?.aborted).toBe(true);
    replies[HISTORY] = () => Response.json(history());
    setOff(false);
    flush();
    await waitFor(() => expect(feed.history()).toBeDefined());
    expect(historyAsks()).toBe(2);
  });

  it("asks nothing while the mempool is not tracked", async () => {
    replies[HISTORY] = () => Response.json(history());
    mount(() => <Probe />, "/regtest/tv");
    await waitFor(() => expect(historyAsks()).toBe(1));
    setOff(true);
    flush();
    setTip("a");
    flush();
    setTip("b");
    flush();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(historyAsks()).toBe(1);
  });
});

describe("the TV view's mempool", () => {
  let feed: TvMempool;
  let status: Accessor<string>;
  function Probe() {
    const live = useLiveStatus();
    status = live;
    feed = createTvMempool("regtest", live);
    return null;
  }
  const snapshot = (count: number) =>
    FakeSocket.last().receive({
      topic: "mempool",
      type: "mempool",
      seq: count,
      count,
      vsize: 2_500_000,
      fees: 123_456,
      min_fee_rate: 100,
      bands: [1_000_000, 0, 0, 0, 0, 0, 500_000, 0, 0, 0, 0, 1_000_000],
      stale: false,
    });
  const summary = (count: number) => () =>
    Response.json({ count, vsize: 1_000, total_fee: 1_000, fee_histogram: [] });
  /** Waits out the client's backoff until it opens its next socket. */
  async function reconnect() {
    const before = FakeSocket.all.length;
    for (let i = 0; i < 60 && FakeSocket.all.length === before; i++) {
      await vi.advanceTimersByTimeAsync(500);
    }
    FakeSocket.last().hello();
  }

  it("keeps the newer polled figures after a reconnect until the new connection's snapshot", async () => {
    replies["/api/mempool"] = summary(200);
    mount(() => <Probe />, "/regtest/tv");
    FakeSocket.last().hello();
    snapshot(100);
    expect(feed.figures()?.count).toBe(100);
    FakeSocket.last().drop(1006);
    await waitFor(() => expect(feed.figures()?.count).toBe(200));
    await reconnect();
    expect(status()).toBe("live");
    // Greeted, but this connection has sent nothing yet: the snapshot from before is the older.
    expect(feed.figures()?.count).toBe(200);
    expect(feed.polling()).toBe(true);
    snapshot(300);
    expect(feed.figures()?.count).toBe(300);
    expect(feed.polling()).toBe(false);
  });

  it("never brings back an older answer on a second disconnect", async () => {
    replies["/api/mempool"] = summary(200);
    mount(() => <Probe />, "/regtest/tv");
    FakeSocket.last().hello();
    snapshot(100);
    FakeSocket.last().drop(1006);
    await waitFor(() => expect(feed.figures()?.count).toBe(200));
    await reconnect();
    snapshot(300);
    expect(feed.figures()?.count).toBe(300);
    // The next ask is slow to answer: until it does, the socket's 300 is the newest reading.
    replies["/api/mempool"] = () =>
      new Promise<Response>(() => {
        // Never answers.
      });
    FakeSocket.last().drop(1006);
    await waitFor(() => expect(status()).not.toBe("live"));
    expect(feed.figures()?.count).toBe(300);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(feed.figures()?.count).toBe(300);
  });

  it("drops an HTTP answer asked for before a snapshot that came meanwhile", async () => {
    // Every ask made while the socket is down answers only when the test says.
    const answers: ((r: Response) => void)[] = [];
    replies["/api/mempool"] = () =>
      new Promise<Response>((resolve) => {
        answers.push(resolve);
      });
    mount(() => <Probe />, "/regtest/tv");
    FakeSocket.last().hello();
    snapshot(100);
    FakeSocket.last().drop(1006);
    await reconnect();
    const mempoolAsks = () => asks.filter((a) => a === "/api/mempool").length;
    await waitFor(() => {
      expect(answers.length).toBeGreaterThan(0);
      expect(answers).toHaveLength(mempoolAsks());
    });
    snapshot(300);
    expect(feed.polling()).toBe(false);
    // The snapshot switches polling off, which aborts the asks still in flight.
    const pending = signals.filter((_, i) => asks[i] === "/api/mempool");
    expect(pending).toHaveLength(answers.length);
    expect(pending.every((x) => x?.aborted === true)).toBe(true);
    // The answer asked for before the snapshot lands after it: it is the older reading.
    for (const answer of answers) answer(summary(200)());
    await vi.advanceTimersByTimeAsync(10);
    FakeSocket.last().drop(1006);
    await waitFor(() => expect(status()).not.toBe("live"));
    expect(feed.figures()?.count).toBe(300);
  });

  it("says nothing failed once the server says the mempool is not tracked", async () => {
    replies["/api/mempool"] = () => new Response("down", { status: 500 });
    mount(() => <Probe />, "/regtest/tv");
    FakeSocket.last().hello();
    snapshot(100);
    FakeSocket.last().drop(1006);
    await waitFor(() => expect(feed.error()).toBeDefined());
    await reconnect();
    FakeSocket.last().receive({ topic: "mempool", type: "off" });
    expect(feed.off()).toBe(true);
    expect(feed.error()).toBeUndefined();
  });
});
