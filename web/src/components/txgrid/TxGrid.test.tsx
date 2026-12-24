// The grid's square count and ranks follow its transactions in the same flush: a copy the layout's
// effect wrote showed the new transactions with the old ranks for a frame (EFFECT_RELAY_TEAR). And
// a live grid, one with a renderer and a size, lays new transactions out without a strict read.
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, shapeChecks } from "../test-utils";
import type { GridTx } from "./layout";
import TxGrid from "./TxGrid";

// happy-dom has no WebGL: a renderer that records what it is given stands in.
const uploads = vi.hoisted(() => ({ count: 0 }));
vi.mock(import("./gl"), async (original) => {
  const gl = await original();
  const renderer = {
    init: () => true,
    upload: () => {
      uploads.count++;
    },
    draw: () => undefined,
  };
  return { ...gl, Renderer: { create: () => renderer } as unknown as typeof gl.Renderer };
});

shapeChecks();

/** A box the size of a block's frame, reported at once, as the browser does on observe. */
class FakeResize {
  private readonly told: ResizeObserverCallback;
  constructor(told: ResizeObserverCallback) {
    this.told = told;
  }
  observe() {
    this.told(
      [{ contentRect: { width: 400, height: 300 } } as unknown as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
  disconnected = false;
  disconnect() {
    this.disconnected = true;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  uploads.count = 0;
});

const txs = (n: number): GridTx[] =>
  Array.from({ length: n }, (_, i) => ({ id: i, vsize: 200 + i, fee: 1_000 + i * 50 }));
const txid = () => Promise.resolve("a".repeat(64));

describe("the grid's squares", () => {
  it("are counted with the transactions they draw, in one flush", () => {
    const [now, setNow] = createSignal(txs(3));
    const el = mount(() => <TxGrid txs={now()} capacity={1_000_000} label="Grid" txid={txid} />);
    flush();
    const canvas = el.querySelector("canvas");
    expect(canvas?.dataset["squares"]).toBe("3");
    for (const n of [5, 5, 2]) {
      setNow(txs(n));
      flush();
      expect(canvas?.dataset["squares"]).toBe(String(n));
    }
  });

  it("are laid out again on a live grid when the transactions change, lit as picked", () => {
    vi.stubGlobal("ResizeObserver", FakeResize);
    const [now, setNow] = createSignal(txs(3));
    const [pick, setPick] = createSignal<((tx: GridTx) => boolean) | undefined>(undefined);
    mount(() => <TxGrid txs={now()} capacity={1_000_000} label="Grid" txid={txid} lit={pick()} />);
    flush();
    const first = uploads.count;
    expect(first).toBeGreaterThan(0);
    setPick(() => (tx: GridTx) => tx.id === 1);
    flush();
    for (const n of [5, 4]) {
      setNow(txs(n));
      flush();
    }
    expect(uploads.count).toBeGreaterThanOrEqual(first + 3);
  });
});
