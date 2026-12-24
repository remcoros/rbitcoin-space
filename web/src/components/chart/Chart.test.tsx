// When a chart keeps the reader's selection and when it starts afresh (Chart's `view`).
import { createSignal, flush } from "solid-js";
import { beforeEach, describe, expect, it, test, vi } from "vitest";
import { mount, waitFor } from "../test-utils";
import Chart, { type ChartLane } from "./Chart";

const H = 3600;
const T = 1_794_441_600;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
});

const lane = (): ChartLane => ({
  x: Array.from({ length: 5 }, (_, i) => T + i * H),
  step: H,
  up: [{ name: "Opened", values: [1, 2, 3, 4, 5], fill: "red" }],
  down: [],
  labels: ["opened", "closed"],
  readings: [{ name: "Opened", fill: "red", text: (i) => String(i + 1) }],
  time: (t) => `span ${(t - T) / H}`,
  caption: "Spans",
});

/** A chart over samples at 0, 2 and 4 hours, with or without the lane, its props in signals. */
function setup(withLane: boolean) {
  const [label, setLabel] = createSignal("Channels, the last day");
  const [hi, setHi] = createSignal(T + 4 * H);
  const [view, setView] = createSignal("24h");
  const el = mount(() => (
    <Chart
      label={label()}
      view={view()}
      x={[T, T + 2 * H, T + 4 * H]}
      domain={[T, hi()]}
      left={{ format: String }}
      series={[{ name: "Channels", values: [10, 20, 30], draw: "line", format: String }]}
      lane={withLane ? lane() : undefined}
    />
  ));
  const key = (slider: HTMLElement, k: string) => {
    slider.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    flush();
  };
  return { el, setLabel, setHi, setView, key };
}

const slider = (el: HTMLElement) =>
  waitFor(() => {
    const s = el.querySelector<HTMLElement>("[role=slider]");
    expect(s?.querySelector("svg")).not.toBeNull();
    expect(s).not.toBeNull();
    return s as HTMLElement;
  });

describe("a chart's selection", () => {
  it("is kept when only the label or the domain's end changes, without a lane as on master", async () => {
    const { el, setLabel, setHi, key } = setup(false);
    const s = await slider(el);
    key(s, "Home");
    expect(s.getAttribute("aria-valuenow")).toBe("0");
    // A name arriving late, as a pool's does, and a newer end: the reader stays where they were.
    setLabel("Foundry USA, the last day");
    setHi(T + 5 * H);
    flush();
    expect(s.getAttribute("aria-valuenow")).toBe("0");
  });

  it("with a lane, is one time: kept as the domain's end moves on, cleared by another view", async () => {
    const { el, setLabel, setHi, setView, key } = setup(true);
    const s = await slider(el);
    // Stops: the samples and the spans' starts, merged: 0 to 4 hours, five of them.
    expect(s.getAttribute("aria-valuemax")).toBe("4");
    key(s, "Home");
    key(s, "ArrowRight");
    expect(s.getAttribute("aria-valuenow")).toBe("1");
    expect(s.getAttribute("aria-valuetext")).toContain("; span 1: Opened 2");
    setLabel("Channels, as of later");
    setHi(T + 4 * H + 600);
    flush();
    expect(s.getAttribute("aria-valuenow")).toBe("1");
    expect(s.getAttribute("aria-valuetext")).toContain("; span 1: Opened 2");
    // Another period: nothing picked, so the latest sample (4 hours) and its span.
    setView("1w");
    flush();
    expect(s.getAttribute("aria-valuenow")).toBe("4");
    expect(s.getAttribute("aria-valuetext")).toContain("; span 4: Opened 5");
  });

  it("stops at a span the domain cuts where the span is first drawn, so Home reaches it", async () => {
    const [lo] = createSignal(T + 600);
    const el = mount(() => (
      <Chart
        label="Channels"
        x={[T + 600, T + 2 * H]}
        domain={[lo(), T + 4 * H]}
        left={{ format: String }}
        series={[{ name: "Channels", values: [10, 20], draw: "line", format: String }]}
        lane={lane()}
      />
    ));
    const s = await slider(el);
    s.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    flush();
    expect(s.getAttribute("aria-valuenow")).toBe("0");
    expect(s.getAttribute("aria-valuetext")).toContain("; span 0: Opened 1");
  });
});

describe("a step-area", () => {
  /** A balance's steps at 0, 1 and 2 hours, held on to 4 hours, over the axis `zero` asks for. */
  const draw = (values: number[], zero: boolean) =>
    mount(() => (
      <Chart
        label="Balance"
        x={[T, T + H, T + 2 * H]}
        domain={[T, T + 4 * H]}
        gap={Number.POSITIVE_INFINITY}
        left={{ format: String, zero }}
        series={[{ name: "Balance", values, draw: "step-area", until: T + 4 * H, format: String }]}
      />
    ));
  const path = (el: Element, selector: string) =>
    waitFor(() => {
      const d = el.querySelector(selector)?.getAttribute("d");
      expect(d).toBeDefined();
      return d ?? "";
    });
  /** The largest x a path reaches. */
  const right = (d: string) =>
    Math.max(...[...d.matchAll(/[MLH](-?[\d.]+)/g)].map((m) => Number(m[1])));

  it("fills over an axis from zero, its line and area both held on to `until`", async () => {
    const el = draw([5, 3, 8], true);
    const line = await path(el, ".chart__line");
    const area = await path(el, ".chart__area");
    expect(area).not.toBe("");
    expect(right(area)).toBe(right(line));
    expect(line).toMatch(/H[\d.]+$/);
  });

  it("draws no area over a cut axis, only the line", async () => {
    const el = draw([500, 510, 520], false);
    const line = await path(el, ".chart__line");
    expect(line).not.toBe("");
    expect(el.querySelector(".chart__area")?.getAttribute("d")).toBe("");
  });
});

test("formats only the requested figure in each cell and updates an open table", async () => {
  const [amount, setAmount] = createSignal(42);
  const format = vi.fn<(n: number) => string>(String);
  const el = mount(() => (
    <Chart
      label="Endpoint counts"
      x={[T, T + H]}
      left={{ format: String }}
      bands={[
        { name: "Range", lo: [null, 1], hi: [4, 2], format: String, unit: "sat", narrow: "Span" },
      ]}
      series={[{ name: "Known", values: [3, amount()], draw: "line", unit: "sat", format }]}
      notes={[{ name: "Reporting", values: [null, 8], format: String }]}
    />
  ));
  await slider(el);
  format.mockClear();
  const details = el.querySelector("details");
  if (!details) throw new Error("missing figures disclosure");
  details.open = true;
  details.dispatchEvent(new Event("toggle"));
  flush();
  const cells = () =>
    Array.from(el.querySelectorAll("tbody td.table__num"), (cell) => cell.textContent);
  expect(cells()).toStrictEqual(["1 to 2", "42", "8", "no data", "3", "no data"]);
  expect(format).toHaveBeenCalledTimes(2);
  expect(el.querySelector("thead")?.textContent).toContain("Known, sat");
  setAmount(0);
  flush();
  expect(cells()).toStrictEqual(["1 to 2", "0", "8", "no data", "3", "no data"]);
});
