import { createSignal, flush, type Setter, Show } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, waitFor } from "../../components/test-utils";
import { MusicToggle } from "./Music";
import type { Music, Sound } from "./music/music";

/** The fake engine: each call recorded, and whether the browser lets it sound. */
const fake = vi.hoisted(() => {
  const calls: string[] = [];
  // allowed: the browser lets it sound; audio: it can make an audio context at all.
  const state = { allowed: true, audio: true };
  const listeners = new Set<(s: Sound) => void>();
  let sound: Sound = "off";
  const become = (s: Sound) => {
    if (s === sound) return;
    sound = s;
    for (const l of listeners) l(s);
  };
  return {
    calls,
    state,
    listeners,
    made: 0,
    become,
    sound: () => sound,
    reset: () => {
      sound = "off";
      listeners.clear();
    },
  };
});

vi.mock(import("./music/music"), () => ({
  createMusic: (): Music => {
    fake.made++;
    return {
      start: (ctx) => {
        fake.calls.push(ctx ? "start with the press's context" : "start");
        if (!fake.state.audio) return;
        fake.become(fake.state.allowed ? "sounding" : "held");
      },
      stop: () => {
        fake.calls.push("stop");
        fake.become("off");
      },
      setVolume: () => undefined,
      setFees: (r) => fake.calls.push(`fees ${String(r)}`),
      setArrivals: (v) => fake.calls.push(`arrivals ${String(v)}`),
      block: () => fake.calls.push("block"),
      state: fake.sound,
      subscribe: (l) => {
        fake.listeners.add(l);
        return () => {
          fake.listeners.delete(l);
        };
      },
      stats: () => ({ voices: 0, late: 0, state: "running" }),
    };
  },
}));

/** A browser's audio context, made in a press before the engine loads. */
class PressContext {
  static made: PressContext[] = [];
  /** Whether a resume now counts: a touch's pointerdown comes before its gesture does. */
  static allow = true;
  constructor() {
    PressContext.made.push(this);
  }
  resumed = false;
  resumes = 0;
  get state(): AudioContextState {
    return this.resumed ? "running" : "suspended";
  }
  readonly resume = () => {
    this.resumes++;
    if (PressContext.allow) this.resumed = true;
    return Promise.resolve();
  };
  readonly close = () => {
    this.resumed = false;
    return Promise.resolve();
  };
}

let setHeight: Setter<number | undefined>;
let setFees: Setter<number | undefined>;
let setArrivals: Setter<number | undefined>;
let setShown: Setter<boolean>;
let setOpen: Setter<boolean>;

function Probe() {
  const [height, a] = createSignal<number | undefined>(100);
  const [fees, b] = createSignal<number | undefined>(3);
  const [arrivals, c] = createSignal<number | undefined>(900);
  const [shown, d] = createSignal(false);
  const [open, e] = createSignal(true);
  setHeight = a;
  setFees = b;
  setArrivals = c;
  setShown = d;
  setOpen = e;
  return (
    <Show when={open()}>
      <MusicToggle controls={shown} height={height} fees={fees} arrivals={arrivals} />
    </Show>
  );
}

const button = () => {
  const b = document.querySelector<HTMLButtonElement>("button");
  if (!b) throw new Error("no button");
  return b;
};
const press = async () => {
  button().click();
  await vi.advanceTimersByTimeAsync(0);
  flush();
};
const settle = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fake.calls.length = 0;
  fake.state.allowed = true;
  fake.state.audio = true;
  fake.reset();
  fake.made = 0;
  PressContext.made = [];
  PressContext.allow = true;
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the TV view's music toggle", () => {
  it("loads nothing until the controls show or it is pressed", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await settle();
    expect(fake.made).toBe(0);
    expect(button().getAttribute("aria-pressed")).toBe("false");
    expect(button().dataset["music"]).toBe("off");
  });

  it("starts on a press with the current figures, and stops on the next", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    expect(fake.calls).toStrictEqual(["fees 3", "arrivals 900", "start"]);
    expect(button().getAttribute("aria-pressed")).toBe("true");
    await settle();
    expect(button().dataset["music"]).toBe("playing");

    await press();
    expect(fake.calls.at(-1)).toBe("stop");
    expect(button().getAttribute("aria-pressed")).toBe("false");
    expect(button().dataset["music"]).toBe("off");
  });

  it("feeds changes and new blocks only while on, never the tip it opened on", async () => {
    mount(() => <Probe />, "/regtest/tv");
    setFees(5);
    setHeight(101);
    flush();
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    fake.calls.length = 0;
    setFees(8);
    setArrivals(1200);
    setHeight(102);
    flush();
    // A value gone (the projection off) is not fed as a number.
    setFees(undefined);
    flush();
    expect(fake.calls).toStrictEqual(["fees 8", "arrivals 1200", "block"]);

    await press();
    fake.calls.length = 0;
    setFees(9);
    setHeight(103);
    flush();
    expect(fake.calls).toStrictEqual([]);
  });

  it("does not ring for the first tip that arrives after it opened", async () => {
    const [height, set] = createSignal<number | undefined>(undefined);
    mount(
      () => (
        <MusicToggle controls={() => false} height={height} fees={() => 1} arrivals={() => 1} />
      ),
      "/regtest/tv",
    );
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    set(50);
    flush();
    expect(fake.calls).not.toContain("block");
    set(51);
    flush();
    expect(fake.calls).toContain("block");
  });

  it("rings for a block above the highest seen, never for a reorg's lower tip", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    fake.calls.length = 0;
    const blocks = () => fake.calls.filter((c) => c === "block").length;
    setHeight(101);
    flush();
    expect(blocks()).toBe(1);
    // The reorg: the feed shows the fork point, then the new chain's block at the same height.
    setHeight(100);
    flush();
    setHeight(101);
    flush();
    expect(blocks()).toBe(1);
    setHeight(102);
    flush();
    expect(blocks()).toBe(2);
  });

  it("fetches the engine when the controls show, ahead of a press", async () => {
    mount(() => <Probe />, "/regtest/tv");
    setShown(true);
    flush();
    await settle(0);
    // The module is fetched, but no music is made until it is wanted.
    expect(fake.made).toBe(0);
    await press();
    expect(fake.calls).toContain("start");
  });

  it("remembers the choice, and after a reload waits for a press to sound", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    expect(localStorage.getItem("tv-music")).toBe("on");
    setOpen(false);
    flush();
    document.body.replaceChildren();

    // The reload: the browser holds the sound until a press.
    fake.calls.length = 0;
    fake.state.allowed = false;
    mount(() => <Probe />, "/regtest/tv");
    await waitFor(() => expect(fake.calls).toContain("start"));
    expect(button().getAttribute("aria-pressed")).toBe("true");
    await settle();
    expect(button().dataset["music"]).toBe("waiting");

    // Any key on the view is the press.
    fake.state.allowed = true;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    await settle();
    expect(button().dataset["music"]).toBe("playing");
    expect(fake.calls.filter((c) => c === "start")).toHaveLength(2);

    // Pressing it off forgets the choice.
    await press();
    expect(localStorage.getItem("tv-music")).toBeNull();
  });

  it("starts at once after a reload where the browser lets it sound", async () => {
    localStorage.setItem("tv-music", "on");
    mount(() => <Probe />, "/regtest/tv");
    await waitFor(() => expect(fake.calls).toContain("start"));
    await settle();
    expect(button().dataset["music"]).toBe("playing");
  });

  it("works without storage", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    });
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    await press();
    expect(fake.calls.at(-1)).toBe("stop");
  });

  it("stops when the view is left", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    setOpen(false);
    flush();
    expect(fake.calls.at(-1)).toBe("stop");
    // A key after leaving wakes nothing.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(fake.calls.at(-1)).toBe("stop");
  });

  it("starts nothing when the view is left while the engine is still loading", async () => {
    localStorage.setItem("tv-music", "on");
    mount(() => <Probe />, "/regtest/tv");
    setOpen(false);
    flush();
    await settle();
    expect(fake.calls).not.toContain("start");
    // Nor makes an engine, or listens to one, for a view that is gone.
    expect(fake.made).toBe(0);
    expect(fake.listeners.size).toBe(0);
  });

  it("asks the press's context to resume again on a touch's end, which is when it counts", async () => {
    vi.stubGlobal("AudioContext", PressContext);
    localStorage.setItem("tv-music", "on");
    mount(() => <Probe />, "/regtest/tv");
    // A tap elsewhere on the view while the engine loads: its start does not count yet.
    PressContext.allow = false;
    window.dispatchEvent(new PointerEvent("pointerdown"));
    expect(PressContext.made).toHaveLength(1);
    expect(PressContext.made[0]?.state).toBe("suspended");
    PressContext.allow = true;
    window.dispatchEvent(new PointerEvent("pointerup"));
    expect(PressContext.made).toHaveLength(1);
    expect(PressContext.made[0]?.resumes).toBe(2);
    expect(PressContext.made[0]?.state).toBe("running");
  });

  it("stands off when the browser can make no audio context, and stops asking", async () => {
    fake.state.audio = false;
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    flush();
    expect(button().getAttribute("aria-pressed")).toBe("false");
    expect(button().title).toMatch(/could not play/);
    // Keys on the view ask nothing more of it.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    window.dispatchEvent(new PointerEvent("pointerdown"));
    expect(fake.calls.filter((c) => c.startsWith("start"))).toHaveLength(1);
  });

  it("takes a press while the engine loads as play, with the press's own audio context", async () => {
    vi.stubGlobal("AudioContext", PressContext);
    localStorage.setItem("tv-music", "on");
    mount(() => <Probe />, "/regtest/tv");
    expect(button().dataset["music"]).toBe("starting");
    // Pressed before the engine's code arrived.
    button().click();
    flush();
    expect(button().getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("tv-music")).toBe("on");
    // Made and resumed in the press itself, as Safari asks.
    expect(PressContext.made).toHaveLength(1);
    expect(PressContext.made[0]?.resumed).toBe(true);
    await waitFor(() => expect(fake.calls).toContain("start with the press's context"));
    flush();
    expect(button().dataset["music"]).toBe("playing");
    expect(fake.calls).not.toContain("stop");
  });

  it("takes a press while it waits as play, and shows waiting when the audio is interrupted", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    flush();
    expect(button().dataset["music"]).toBe("playing");
    // The browser suspends the audio (Chromium), or interrupts it (Safari).
    fake.become("held");
    flush();
    expect(button().dataset["music"]).toBe("waiting");
    expect(button().getAttribute("aria-pressed")).toBe("true");
    await press();
    expect(fake.calls).not.toContain("stop");
    expect(button().dataset["music"]).toBe("playing");
    // And any key resumes it as well.
    fake.become("held");
    flush();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    flush();
    expect(button().dataset["music"]).toBe("playing");
  });

  it("turns off, on, off and on with each press at once", async () => {
    mount(() => <Probe />, "/regtest/tv");
    await press();
    await waitFor(() => expect(fake.calls).toContain("start"));
    for (const [pressed, music] of [
      ["false", "off"],
      ["true", "playing"],
      ["false", "off"],
      ["true", "playing"],
    ] as const) {
      button().click();
      flush();
      expect(button().getAttribute("aria-pressed")).toBe(pressed);
      expect(button().dataset["music"]).toBe(music);
    }
    expect(fake.calls.filter((c) => c === "start")).toHaveLength(3);
  });

  it("lets the button's own press decide while it waits, however long it is held", async () => {
    localStorage.setItem("tv-music", "on");
    fake.state.allowed = false;
    mount(() => <Probe />, "/regtest/tv");
    await waitFor(() => expect(fake.calls).toContain("start"));
    flush();
    expect(button().dataset["music"]).toBe("waiting");
    fake.state.allowed = true;
    // Its pointer down wakes nothing, so the click after a long hold still plays.
    button().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    button().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    flush();
    expect(fake.calls.filter((c) => c === "start")).toHaveLength(1);
    await press();
    expect(button().dataset["music"]).toBe("playing");
    expect(fake.calls).not.toContain("stop");
  });

  it("stops on a second press while it still waits, when the browser never lets it sound", async () => {
    localStorage.setItem("tv-music", "on");
    fake.state.allowed = false;
    mount(() => <Probe />, "/regtest/tv");
    await waitFor(() => expect(fake.calls).toContain("start"));
    flush();
    expect(button().dataset["music"]).toBe("waiting");
    // The first press asks it to play; the browser still holds it.
    await press();
    expect(button().dataset["music"]).toBe("waiting");
    expect(fake.calls).not.toContain("stop");
    // The second turns it off and forgets the choice.
    await press();
    expect(fake.calls.at(-1)).toBe("stop");
    expect(button().dataset["music"]).toBe("off");
    expect(localStorage.getItem("tv-music")).toBeNull();
  });

  it("stops on a press straight after a key let it sound", async () => {
    localStorage.setItem("tv-music", "on");
    fake.state.allowed = false;
    mount(() => <Probe />, "/regtest/tv");
    await waitFor(() => expect(fake.calls).toContain("start"));
    fake.state.allowed = true;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    button().click();
    flush();
    expect(fake.calls.at(-1)).toBe("stop");
    expect(button().dataset["music"]).toBe("off");
  });
});
