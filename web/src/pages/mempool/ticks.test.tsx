// The history chart keeps its axis labels when the minute's answer comes again the same: the ticks
// are worked out afresh each time, and a list keyed by identity rebuilt every label
// (UNSTABLE_LIST_IDENTITY, which shapeChecks turns into a failure).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectSameNodes, mount, shapeChecks, waitFor } from "../../components/test-utils";
import { clearApiCache } from "../../lib/api";
import MempoolPage from "./MempoolPage";
import { history, T0 } from "./testdata";

shapeChecks();

let asked = 0;
/** The page asks again just after the minute: answered the same, the `n`th ask. */
const nextMinute = async (n: number) => {
  await vi.advanceTimersByTimeAsync(60_000);
  await waitFor(() => expect(asked).toBe(n));
};
beforeEach(() => {
  clearApiCache();
  asked = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/v1/replacements")) return Response.json([]);
    asked++;
    return Response.json(history());
  });
  // happy-dom lays nothing out: give the chart a width to draw in.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the mempool history chart", () => {
  it("keeps its axis labels through answers that come again the same", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(T0 * 1000 + 30_000);
    const el = mount(() => <MempoolPage />, "/mempool?interval=2h");
    const labels = () => [...el.querySelectorAll(".mempool-label")];
    await waitFor(() => expect(labels().length).toBeGreaterThan(4));
    const before = labels();
    for (let minute = 1; minute <= 4; minute++) await nextMinute(minute + 1);
    expectSameNodes(labels(), before);
  });
});
