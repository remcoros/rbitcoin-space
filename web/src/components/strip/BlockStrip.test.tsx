import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearApiCache } from "../../lib/api";
import type { Block } from "../../lib/esplora";
import { fakeBlock } from "../../lib/fakes";
import { clearSummaries } from "../../lib/summary";
import { mount, waitFor } from "../test-utils";
import { BlockStrip } from "./BlockStrip";
import type { StripMark } from "./mark";
import { EMPTY_MODEL } from "./projection";

const TIP = 100_000;
const newest = (tip: number): Block[] => Array.from({ length: 10 }, (_, i) => fakeBlock(tip - i));

beforeEach(() => {
  clearApiCache();
  clearSummaries();
  // Pages of the past and fee facts are not this file's: every ask is a 404.
  vi.stubGlobal("fetch", async () => Response.json({ error: "not found" }, { status: 404 }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function strip(mark: () => StripMark | undefined) {
  const [blocks] = createSignal<Block[] | undefined>(newest(TIP));
  return mount(() => (
    <BlockStrip
      blocks={blocks}
      error={() => undefined}
      retry={() => undefined}
      status={() => "live"}
      stale={() => false}
      projection={() => EMPTY_MODEL}
      network="mainnet"
      heading="h2"
      quiet
      mark={mark}
    />
  ));
}

describe("a page's mark on the strip", () => {
  it("marks a mined block only while the block at its height has its hash", async () => {
    const [mark, setMark] = createSignal<StripMark | undefined>({
      subject: "tx-a",
      at: { height: TIP - 2, hash: "f".repeat(64) },
      title: "This transaction",
    });
    const el = strip(mark);
    await waitFor(() => expect(el.querySelectorAll("li[data-height]")).toHaveLength(10));
    // Another block stands at that height: a reorganisation the page has not heard of.
    expect(el.querySelector(".strip-tile--marked")).toBeNull();
    setMark({
      subject: "tx-a",
      at: { height: TIP - 2, hash: fakeBlock(TIP - 2).id },
      title: "This transaction",
      detail: (tip) => `${tip - (TIP - 2) + 1} confirmations`,
    });
    flush();
    const tile = el.querySelector<HTMLElement>(".strip-tile--marked");
    expect(tile?.dataset["height"]).toBe(String(TIP - 2));
    expect(tile?.querySelector(".strip-tile__tag")?.textContent).toBe(
      "This transaction3 confirmations",
    );
  });

  it("anchors the lane on a block deeper than it reaches, and lets go for another subject", async () => {
    const deep = TIP - 70_000;
    const [mark, setMark] = createSignal<StripMark | undefined>({
      subject: "block-old",
      at: { height: deep, hash: fakeBlock(deep).id },
      title: "This block",
    });
    const el = strip(mark);
    // The lane starts 25 000 blocks above the mark, after the newer ones it skips.
    await waitFor(() =>
      expect(el.querySelector(".block-strip__skipped")?.textContent).toBe(
        "45\u202F000 newer blocks",
      ),
    );
    // A page about something waiting: back to a lane from the tip.
    setMark({ subject: "tx-new", at: { projected: 0 }, title: "This transaction" });
    flush();
    expect(el.querySelector(".block-strip__skipped")).toBeNull();
    // And the same deep block again, as another subject's, anchors afresh.
    setMark({ subject: "tx-old", at: { height: deep, hash: fakeBlock(deep).id }, title: "Here" });
    flush();
    expect(el.querySelector(".block-strip__skipped")?.textContent).toBe("45\u202F000 newer blocks");
  });
});
