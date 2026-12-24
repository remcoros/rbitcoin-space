import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeContext } from "./fakeAudio";
import { createMusic, FADE_OUT_MS, type Sound } from "./music";

const last = () => {
  const ctx = FakeContext.made.at(-1);
  if (!ctx) throw new Error("no context");
  return ctx;
};
const asAudio = (ctx: FakeContext) => ctx as unknown as AudioContext;

/** A worker that never loads, for the clock's fallback. */
class FakeWorker {
  static made: FakeWorker[] = [];
  terminated = false;
  #error: (() => void) | undefined;
  constructor() {
    FakeWorker.made.push(this);
  }
  addEventListener(type: string, fn: () => void) {
    if (type === "error") this.#error = fn;
  }
  fail() {
    this.#error?.();
  }
  terminate() {
    this.terminated = true;
  }
}

/** The music, with each state it reports. */
function make() {
  const music = createMusic(7);
  const heard: Sound[] = [];
  music.subscribe((s) => heard.push(s));
  return { music, heard };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeContext.allowed = true;
  FakeContext.made = [];
  FakeWorker.made = [];
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("document", new EventTarget());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the TV view's music engine", () => {
  it("starts, stops, lets its notes end after the fade and starts again", () => {
    const { music, heard } = make();
    expect(music.state()).toBe("off");
    music.start();
    expect(music.state()).toBe("sounding");
    const first = last();
    expect(first.sources.some((s) => s.started)).toBe(true);

    music.stop();
    expect(music.state()).toBe("off");
    vi.advanceTimersByTime(FADE_OUT_MS + 100);
    expect(first.state).toBe("closed");
    // The notes queued before the stop end after the player let its shared nodes go.
    expect(() => first.endAll()).not.toThrow();
    expect(music.stats().voices).toBe(0);

    music.start();
    expect(FakeContext.made).toHaveLength(2);
    expect(music.state()).toBe("sounding");
    expect(heard).toStrictEqual(["sounding", "off", "sounding"]);
  });

  it("is held until a press resumes it", () => {
    FakeContext.allowed = false;
    const { music, heard } = make();
    music.start();
    expect(music.state()).toBe("held");
    FakeContext.allowed = true;
    music.start();
    expect(FakeContext.made).toHaveLength(1);
    expect(music.state()).toBe("sounding");
    expect(heard).toStrictEqual(["held", "sounding"]);
  });

  it("follows the context when the browser suspends or interrupts it", () => {
    const { music, heard } = make();
    music.start();
    last().become("suspended");
    expect(music.state()).toBe("held");
    music.start();
    expect(music.state()).toBe("sounding");
    // Safari's interruption is resumed the same way.
    last().become("interrupted");
    expect(music.state()).toBe("held");
    music.start();
    expect(heard).toStrictEqual(["sounding", "held", "sounding", "held", "sounding"]);
  });

  it("resumes a held context when started again during the fade", () => {
    const { music } = make();
    music.start();
    music.stop();
    last().become("suspended");
    music.start();
    expect(music.state()).toBe("sounding");
    vi.advanceTimersByTime(FADE_OUT_MS * 2);
    expect(last().state).toBe("running");
  });

  it("plays on a context made in an earlier press, and closes one it does not need", () => {
    const { music } = make();
    const given = new FakeContext();
    music.start(asAudio(given));
    expect(FakeContext.made).toHaveLength(1);
    expect(music.state()).toBe("sounding");
    const spare = new FakeContext();
    music.start(asAudio(spare));
    expect(spare.state).toBe("closed");
    expect(given.state).toBe("running");
  });

  it("rings no bell for a block while held, and one while sounding", () => {
    FakeContext.allowed = false;
    const { music } = make();
    music.start();
    const ctx = last();
    const before = ctx.sources.length;
    music.block();
    expect(ctx.sources).toHaveLength(before);

    FakeContext.allowed = true;
    music.start();
    // A second on, well inside the bell's merge window of the held block: that one rang
    // nothing, so it must not swallow this bell. Its bars written first.
    ctx.currentTime = 1;
    music.setVolume(0.8);
    const written = ctx.sources.length;
    music.block();
    expect(ctx.sources.length).toBeGreaterThan(written);
  });

  it("falls back to its own timer when the worker fails, and never after the stop", () => {
    const { music } = make();
    music.start();
    const worker = FakeWorker.made.at(-1);
    worker?.fail();
    expect(worker?.terminated).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    music.stop();
    vi.advanceTimersByTime(FADE_OUT_MS + 100);
    music.start();
    music.stop();
    const late = FakeWorker.made.at(-1);
    vi.advanceTimersByTime(FADE_OUT_MS + 100);
    late?.fail();
    expect(vi.getTimerCount()).toBe(0);
  });
});
