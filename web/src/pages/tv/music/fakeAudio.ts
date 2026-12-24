// A small stand-in for Web Audio, for the engine's tests: enough of each node for the player to
// build its graph, with connections that complain the way a browser's do, and a context whose
// state the test moves. The page never loads it.

type Listener = () => void;

/** Listeners called directly, so one that throws fails the test. */
function emitter() {
  const listeners = new Map<string, Set<Listener>>();
  return {
    addEventListener: (type: string, fn: Listener) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, fn: Listener) => {
      listeners.get(type)?.delete(fn);
    },
    fire: (type: string) => {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
}

interface Param {
  value: number;
}
function param() {
  const p = {
    value: 0,
    setValueAtTime: (v: number) => set(v),
    linearRampToValueAtTime: (v: number) => set(v),
    exponentialRampToValueAtTime: (v: number) => set(v),
    setTargetAtTime: (v: number) => set(v),
  };
  const set = (v: number) => {
    p.value = v;
    return p;
  };
  return p;
}

interface Node {
  outs: Set<Node | Param>;
}
function node() {
  const outs = new Set<Node | Param>();
  return {
    ...emitter(),
    outs,
    connect<T extends Node | Param>(to: T): T {
      outs.add(to);
      return to;
    },
    disconnect(to?: Node | Param) {
      if (to === undefined) {
        outs.clear();
        return;
      }
      if (!outs.delete(to)) throw new DOMException("not connected", "InvalidAccessError");
    },
  };
}

function source() {
  const s = {
    ...node(),
    frequency: param(),
    detune: param(),
    type: "sine",
    buffer: null as AudioBuffer | null,
    loop: false,
    started: false,
    stopped: false,
    ended: false,
    start: () => {
      s.started = true;
    },
    stop: () => {
      s.stopped = true;
    },
  };
  return s;
}
type Source = ReturnType<typeof source>;

export class FakeContext {
  /** Whether a resume is let through, as a press would. */
  static allowed = true;
  static made: FakeContext[] = [];
  readonly #events = emitter();
  readonly addEventListener = this.#events.addEventListener;
  readonly removeEventListener = this.#events.removeEventListener;
  state: AudioContextState | "interrupted" = "suspended";
  currentTime = 0;
  readonly sampleRate = 8000;
  readonly destination = node();
  readonly sources: Source[] = [];
  /** Every node made, sources among them. */
  readonly nodes: unknown[] = [];

  constructor() {
    FakeContext.made.push(this);
    if (FakeContext.allowed) this.state = "running";
  }

  /** Move to `state` and tell the listeners, as the browser does. */
  become(state: AudioContextState | "interrupted") {
    if (this.state === state) return;
    this.state = state;
    this.#events.fire("statechange");
  }
  resume() {
    if (this.state !== "closed" && FakeContext.allowed) this.become("running");
    return Promise.resolve();
  }
  suspend() {
    if (this.state !== "closed") this.become("suspended");
    return Promise.resolve();
  }
  close() {
    this.become("closed");
    return Promise.resolve();
  }
  /** Let every stopped source end, as the browser does once its stop time passes. */
  endAll() {
    for (const s of this.sources) {
      if (!s.started || !s.stopped || s.ended) continue;
      s.ended = true;
      s.fire("ended");
    }
  }

  readonly createGain = () => this.#made({ ...node(), gain: param() });
  readonly createBiquadFilter = () =>
    this.#made({
      ...node(),
      type: "lowpass",
      frequency: param(),
      Q: param(),
      gain: param(),
    });
  readonly createWaveShaper = () =>
    this.#made({
      ...node(),
      curve: null as Float32Array | null,
      oversample: "none",
    });
  readonly createDynamicsCompressor = () =>
    this.#made({
      ...node(),
      threshold: param(),
      knee: param(),
      ratio: param(),
      attack: param(),
      release: param(),
    });
  readonly createConvolver = () => this.#made({ ...node(), buffer: null as AudioBuffer | null });
  readonly createOscillator = () => this.#source();
  readonly createBufferSource = () => this.#source();
  readonly createBuffer = (channels: number, length: number) => {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      getChannelData: (ch: number) => data[ch] ?? new Float32Array(length),
      sampleRate: this.sampleRate,
    };
  };

  #made<T>(n: T): T {
    this.nodes.push(n);
    return n;
  }
  #source() {
    const s = this.#made(source());
    this.sources.push(s);
    return s;
  }
}
