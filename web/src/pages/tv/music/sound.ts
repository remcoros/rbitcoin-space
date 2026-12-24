// The sound: Web Audio voices that play what the score writes. It works on a live AudioContext
// and on an OfflineAudioContext alike, so a render to a file runs exactly this code.

import {
  begin,
  bell,
  brightness,
  hash,
  keyAt,
  rings,
  stream,
  withArrivals,
  withBlock,
  write,
  type Note,
  type Score,
} from "./score";

export interface Player {
  /** Write every bar that starts before `until`, in context seconds. */
  writeUntil: (until: number) => void;
  /** If the next bar should already have started, move it to just after `now`. True when it did. */
  catchUp: (now: number) => boolean;
  fees: (rate: number, at: number) => void;
  arrivals: (vbps: number) => void;
  /** A bell at `at` when `ring`, and new chords from the next even bar not yet written. */
  block: (at: number, ring?: boolean) => void;
  /** 0 to 1, on a curve that sounds even. */
  volume: (v: number, at: number) => void;
  fadeIn: (at: number) => void;
  fadeOut: (at: number) => void;
  /** Notes sounding or waiting to sound, each holding its own nodes until it ends. */
  voices: () => number;
  /** Stop the loops and disconnect everything. */
  dispose: () => void;
}

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);
// Gains under this are silence; an exponential ramp cannot reach zero.
const FLOOR = 0.0001;

export function createPlayer(ctx: BaseAudioContext, seed: number): Player {
  const rnd = stream(hash(seed, 0x50_55_4e_44));
  const lasting: AudioNode[] = [];
  const keep = <T extends AudioNode>(node: T): T => {
    lasting.push(node);
    return node;
  };
  const gain = (value: number) => {
    const g = keep(ctx.createGain());
    g.gain.value = value;
    return g;
  };
  const filter = (type: BiquadFilterType, frequency: number, q = Math.SQRT1_2) => {
    const f = keep(ctx.createBiquadFilter());
    f.type = type;
    f.frequency.value = frequency;
    f.Q.value = q;
    return f;
  };
  const loops: AudioScheduledSourceNode[] = [];

  // The master, last to first: fade, volume, a soft clip, a limiter, glue, a rumble filter.
  const fade = gain(0);
  fade.connect(ctx.destination);
  const vol = gain(1);
  vol.connect(fade);
  const clip = keep(ctx.createWaveShaper());
  clip.curve = curve(0.8, 1);
  clip.oversample = "4x";
  clip.connect(vol);
  const limiter = keep(ctx.createDynamicsCompressor());
  limiter.threshold.value = -3;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.12;
  limiter.connect(clip);
  const makeup = gain(0.65);
  makeup.connect(limiter);
  const glue = keep(ctx.createDynamicsCompressor());
  glue.threshold.value = -20;
  glue.knee.value = 8;
  glue.ratio.value = 2.5;
  glue.attack.value = 0.012;
  glue.release.value = 0.25;
  glue.connect(makeup);
  // Two high-passes, 24 dB an octave under 40 Hz: nothing for a TV's small speakers to rattle on.
  const rumble = filter("highpass", 40);
  rumble.connect(glue);
  const rumble2 = filter("highpass", 40);
  rumble2.connect(rumble);
  const mix = gain(1);
  mix.connect(rumble2);

  // The music's tone: a low-pass that the fee rate opens, after a little tape saturation.
  const tone = filter("lowpass", 1400, 0.9);
  tone.connect(mix);
  const sat = keep(ctx.createWaveShaper());
  sat.curve = curve(1, 1.6);
  sat.connect(tone);

  // Keys and bass duck under the kick.
  const duck = gain(1);
  duck.connect(sat);
  const keysBus = gain(0.85);
  keysBus.connect(duck);
  // The fee rate also lifts the keys' upper mids, where a filter alone had too little to open.
  const shelf = filter("highshelf", 2200);
  shelf.connect(keysBus);
  const trem = gain(1);
  trem.connect(shelf);
  const tremLfo = keep(ctx.createOscillator());
  tremLfo.frequency.value = 4.2;
  const tremDepth = gain(0.1);
  tremLfo.connect(tremDepth).connect(trem.gain);
  loops.push(tremLfo);
  const bassBus = gain(0.45);
  bassBus.connect(duck);
  const drums = gain(0.7);
  drums.connect(sat);
  // Hats skip the tone filter: through it they vanished.
  const hats = filter("lowpass", 10_000);
  hats.connect(mix);

  // Tape wow: a slow wobble of the keys' pitch, in cents.
  const wow = keep(ctx.createOscillator());
  wow.frequency.value = 0.45;
  const wowDepth = gain(9);
  wow.connect(wowDepth);
  loops.push(wow);

  // A room for the keys.
  const verb = keep(ctx.createConvolver());
  verb.buffer = impulse(2.6);
  const verbSend = gain(0.3);
  trem.connect(verbSend).connect(verb).connect(tone);

  // The bell skips the tone filter, so it is clear however dark the music is.
  const bellBus = gain(0.8);
  bellBus.connect(mix);
  const bellVerb = keep(ctx.createConvolver());
  bellVerb.buffer = impulse(4);
  const bellWet = gain(0.5);
  bellBus.connect(bellWet).connect(bellVerb).connect(mix);

  // The drums' noise. No vinyl crackle: on a TV's speakers it read as a fault, not a texture.
  const noise = noiseBuffer(2);

  let score: Score = begin(seed);
  let nextAt = 0;
  let bright = 0.45;
  let lastBell: number | undefined;
  let settleAt = Number.NEGATIVE_INFINITY;
  let live = 0;
  let started = false;
  // Notes still ending after dispose find the shared nodes already disconnected.
  let disposed = false;
  // 700 Hz at 0.1 sat/vB to 5 kHz at 10, even steps between.
  const cutoff = () => 700 * 10 ** (0.85 * bright);

  function curve(ceiling: number, drive: number) {
    const n = 2048;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      out[i] = (ceiling * Math.tanh(drive * x)) / Math.tanh(drive);
    }
    return out;
  }

  function noiseBuffer(sec: number) {
    const b = ctx.createBuffer(1, Math.floor(sec * ctx.sampleRate), ctx.sampleRate);
    const d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = rnd() * 2 - 1;
    return b;
  }

  function impulse(sec: number) {
    const len = Math.floor(sec * ctx.sampleRate);
    const b = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = b.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        lp += 0.35 * (rnd() * 2 - 1 - lp); // a darker tail
        d[i] = lp * (1 - i / len) ** 3.2;
      }
    }
    return b;
  }

  /** Free a note's nodes when its last source ends. */
  function release(last: AudioScheduledSourceNode, nodes: readonly AudioNode[], also?: () => void) {
    live++;
    last.addEventListener(
      "ended",
      () => {
        for (const n of nodes) n.disconnect();
        also?.();
        live--;
      },
      { once: true },
    );
  }

  function osc(frequency: number, type: OscillatorType = "sine") {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.value = frequency;
    return o;
  }

  function envelope(peak: number, t: number, attack: number, end: number) {
    const g = ctx.createGain();
    g.gain.setValueAtTime(FLOOR, t);
    g.gain.linearRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(FLOOR, end);
    return g;
  }

  // An FM electric piano: a sine bent by a sine at the same pitch, and a short tine on top.
  function keys(t: number, midi: number, vel: number, dur: number) {
    const f = hz(midi);
    const car = osc(f);
    const mod = osc(f);
    const idx = ctx.createGain();
    idx.gain.setValueAtTime(f * (1.2 + 3.2 * bright) * vel, t);
    idx.gain.exponentialRampToValueAtTime(f * (0.15 + 0.9 * bright) + 1, t + 0.9);
    mod.connect(idx).connect(car.frequency);
    const nodes: AudioNode[] = [car, mod, idx];
    // The tine's strike lasts 60 ms, and only where the context's rate can carry its pitch.
    if (f * 14 < ctx.sampleRate * 0.45) {
      const tine = osc(f * 14);
      const tineIdx = ctx.createGain();
      tineIdx.gain.setValueAtTime(f * 0.9 * vel, t);
      tineIdx.gain.exponentialRampToValueAtTime(1, t + 0.06);
      tine.connect(tineIdx).connect(car.frequency);
      tine.start(t);
      tine.stop(t + 0.1);
      nodes.push(tine, tineIdx);
    }
    car.detune.value = (rnd() - 0.5) * 8;
    wowDepth.connect(car.detune);
    const peak = 0.15 * vel;
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(FLOOR, t);
    amp.gain.linearRampToValueAtTime(peak, t + 0.006);
    amp.gain.exponentialRampToValueAtTime(peak * 0.35, t + dur * 0.6);
    amp.gain.exponentialRampToValueAtTime(FLOOR, t + dur + 0.5);
    car.connect(amp).connect(trem);
    const end = t + dur + 0.6;
    for (const o of [car, mod]) {
      o.start(t);
      o.stop(end);
    }
    nodes.push(amp);
    release(car, nodes, () => {
      if (!disposed) wowDepth.disconnect(car.detune);
    });
  }

  function bass(t: number, midi: number, vel: number, dur: number) {
    const o = osc(hz(midi), "triangle");
    const sub = osc(hz(midi));
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 320;
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(FLOOR, t);
    amp.gain.linearRampToValueAtTime(0.17 * vel, t + 0.015);
    amp.gain.exponentialRampToValueAtTime(0.08 * vel, t + dur * 0.7);
    amp.gain.exponentialRampToValueAtTime(FLOOR, t + dur + 0.12);
    o.connect(lp);
    sub.connect(lp);
    lp.connect(amp).connect(bassBus);
    for (const x of [o, sub]) {
      x.start(t);
      x.stop(t + dur + 0.2);
    }
    release(o, [o, sub, lp, amp]);
  }

  function kick(t: number, vel: number) {
    const o = ctx.createOscillator();
    o.frequency.setValueAtTime(115, t);
    o.frequency.exponentialRampToValueAtTime(50, t + 0.11);
    const amp = envelope(0.3 * vel, t, 0.002, t + 0.32);
    o.connect(amp).connect(drums);
    o.start(t);
    o.stop(t + 0.4);
    release(o, [o, amp]);
    duck.gain.setValueAtTime(0.72, t);
    duck.gain.linearRampToValueAtTime(1, t + 0.28);
  }

  function noiseHit(
    t: number,
    type: BiquadFilterType,
    frequency: number,
    q: number,
    peak: number,
    length: number,
    to: AudioNode,
  ) {
    const n = ctx.createBufferSource();
    n.buffer = noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = frequency;
    f.Q.value = q;
    const amp = envelope(peak, t, 0.001, t + length);
    n.connect(f).connect(amp).connect(to);
    n.start(t, rnd() * 1.5);
    n.stop(t + length + 0.02);
    release(n, [n, f, amp]);
  }

  function snare(t: number, vel: number) {
    noiseHit(t, "bandpass", 1700, 0.7, 0.22 * vel, 0.2, drums);
    const body = ctx.createOscillator();
    body.frequency.setValueAtTime(200, t);
    body.frequency.exponentialRampToValueAtTime(150, t + 0.08);
    const amp = envelope(0.1 * vel, t, 0.001, t + 0.1);
    body.connect(amp).connect(drums);
    body.start(t);
    body.stop(t + 0.12);
    release(body, [body, amp]);
  }

  // A cross-stick: a woody click for the quiet sections.
  function rim(t: number, vel: number) {
    const o = osc(1250, "triangle");
    const amp = envelope(0.12 * vel, t, 0.001, t + 0.045);
    o.connect(amp).connect(drums);
    o.start(t);
    o.stop(t + 0.06);
    release(o, [o, amp]);
    noiseHit(t, "highpass", 2500, 0.7, 0.05 * vel, 0.02, drums);
  }

  function hat(t: number, vel: number, dur: number) {
    noiseHit(t, "highpass", 7000, 0.7, 0.09 * vel, dur, hats);
  }

  function bellNote(t: number, midi: number, vel: number, dur: number) {
    const f = hz(midi);
    const car = osc(f);
    const mod = osc(f * 3.5);
    const idx = ctx.createGain();
    idx.gain.setValueAtTime(f * 2.2, t);
    idx.gain.exponentialRampToValueAtTime(f * 0.05, t + dur * 0.55);
    mod.connect(idx).connect(car.frequency);
    const amp = envelope(0.16 * vel, t, 0.004, t + dur);
    car.connect(amp).connect(bellBus);
    for (const o of [car, mod]) {
      o.start(t);
      o.stop(t + dur + 0.1);
    }
    release(car, [car, mod, idx, amp]);
  }

  function play(n: Note, t: number) {
    switch (n.voice) {
      case "keys": {
        keys(t, n.midi, n.vel, n.dur);
        break;
      }
      case "bass": {
        bass(t, n.midi, n.vel, n.dur);
        break;
      }
      case "kick": {
        kick(t, n.vel);
        break;
      }
      case "snare": {
        snare(t, n.vel);
        break;
      }
      case "rim": {
        rim(t, n.vel);
        break;
      }
      case "hat": {
        hat(t, n.vel, n.dur);
        break;
      }
      case "bell": {
        bellNote(t, n.midi, n.vel, n.dur);
        break;
      }
    }
  }

  function setBrightness(x: number, at: number) {
    bright = x;
    // A swell in flight settles to the cutoff it was given, so a new one waits for it.
    const from = Math.max(at, settleAt);
    tone.frequency.setTargetAtTime(cutoff(), from, 2.5);
    shelf.gain.setTargetAtTime((bright - 0.5) * 4, from, 2.5);
  }
  setBrightness(bright, 0);

  return {
    writeUntil(until) {
      if (!started) return;
      while (nextAt < until) {
        const { bar, next } = write(score);
        score = next;
        for (const n of bar.notes) play(n, nextAt + n.at);
        nextAt += bar.seconds;
      }
    },
    catchUp(now) {
      if (nextAt >= now + 0.05) return false;
      nextAt = now + 0.05;
      return true;
    },
    fees(rate, at) {
      if (Number.isFinite(rate) && rate >= 0) setBrightness(brightness(rate), at);
    },
    arrivals(vbps) {
      score = withArrivals(score, vbps);
    },
    block(at, ring = true) {
      // A held context's clock stands still, so a silent block neither reads nor sets the bell's
      // time: it would swallow the first real bell after a resume, or be swallowed by an old one.
      if (!ring) {
        score = withBlock(score);
        return;
      }
      // Blocks a few seconds apart are one moment: one bell, one turn of the chords.
      if (!rings(lastBell, at)) return;
      lastBell = at;
      score = withBlock(score);
      for (const n of bell(keyAt(seed, score.bar))) play(n, at + n.at);
      // The music opens a little with it, and settles back.
      const top = Math.min(cutoff() * 2.2, 7000);
      tone.frequency.setTargetAtTime(top, at, 0.08);
      tone.frequency.setTargetAtTime(cutoff(), at + 0.4, 1.6);
      settleAt = at + 0.4;
    },
    volume(v, at) {
      if (!Number.isFinite(v)) return;
      const x = Math.min(1, Math.max(0, v));
      vol.gain.setTargetAtTime(x * x, at, 0.05);
    },
    fadeIn(at) {
      if (!started) {
        started = true;
        nextAt = at + 0.1;
        for (const l of loops) l.start(at);
      }
      fade.gain.setTargetAtTime(1, at, 0.8);
    },
    fadeOut(at) {
      fade.gain.setTargetAtTime(0, at, 0.25);
    },
    voices: () => live,
    dispose() {
      disposed = true;
      for (const l of loops) {
        if (started) l.stop();
      }
      for (const n of lasting) n.disconnect();
      lasting.length = 0;
    },
  };
}
