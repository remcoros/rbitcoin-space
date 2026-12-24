// The home panels keep their rows when an answer comes again the same: each answer is new objects
// for the same records, and a list keyed by identity would rebuild every row (shapeChecks fails
// the test on that, as UNSTABLE_LIST_IDENTITY).
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectSameNodes, mount, shapeChecks, waitFor } from "../../components/test-utils";
import { clearApiCache } from "../../lib/api";
import { DifficultyBars } from "./DifficultyBars";
import { FeePanel } from "./FeePanel";
import type { FeeAnswer } from "./fees";
import { sharesOf } from "./mempool";
import { WaitingBar } from "./MempoolPanel";

shapeChecks();

const TIP = "ab".repeat(32);

beforeEach(() => {
  clearApiCache();
  vi.stubGlobal("fetch", async () =>
    Response.json(
      // Blocks 973 728 to 975 523: the first twelve at 9 minutes, the rest at 11.
      { start: 973_728, intervals: Array.from({ length: 1796 }, (_, i) => (i < 12 ? 540 : 660)) },
      { headers: { "x-bitcoin-chain-tip": TIP, "x-bitcoin-chain-tip-height": "975523" } },
    ),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** The rows, by element, before and after the answer comes again four times. */
async function rows(el: HTMLElement, selector: string, again: () => void) {
  await waitFor(() => expect(el.querySelectorAll(selector).length).toBeGreaterThan(1));
  const before = [...el.querySelectorAll(selector)];
  for (let i = 0; i < 4; i++) {
    again();
    flush();
  }
  return { before, after: [...el.querySelectorAll(selector)] };
}

describe("an answer that comes again the same", () => {
  it("keeps the fee panel's waits", async () => {
    const answer = (): FeeAnswer => ({
      source: "projected",
      levels: [
        { name: "high", blocks: 1, minutes: 10, rate: 12 },
        { name: "medium", blocks: 3, minutes: 30, rate: 8 },
        { name: "low", blocks: 6, minutes: 60, rate: 4 },
        { name: "no_rush", blocks: 144, minutes: 1440, rate: 1 },
      ],
    });
    const [now, setNow] = createSignal(answer());
    const el = mount(() => <FeePanel answer={now} />);
    const { before, after } = await rows(el, ".home-fees__item", () => setNow(answer()));
    expectSameNodes(after, before);
  });

  it("keeps the waiting bar's bands, and the list of them", async () => {
    const bands = () => sharesOf([0, 100, 0, 400, 2_000, 50, 0, 7, 0, 0, 0, 3]);
    const [now, setNow] = createSignal(bands());
    const el = mount(() => <WaitingBar bands={now()} />);
    const { before, after } = await rows(el, ".home-waiting__band, .home-waiting__row", () =>
      setNow(bands()),
    );
    expectSameNodes(after, before);
  });

  it("keeps the difficulty bars when the tip is read again unchanged", async () => {
    const [tick, setTick] = createSignal(0);
    const el = mount(() => (
      <DifficultyBars
        network="signet"
        tip={() => {
          tick();
          return TIP;
        }}
      />
    ));
    const { before, after } = await rows(el, ".home-diffbars__plot rect", () =>
      setTick((n) => n + 1),
    );
    expectSameNodes(after, before);
  });
});
