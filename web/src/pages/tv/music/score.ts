// The score: what the music plays, bar by bar, as plain data. No audio here, so every decision is
// tested without a sound card, and the same seed always gives the same music.
//
// The long form is a pure function of the seed and the bar index: a section is 16 bars (about 53 s
// at 72 bpm), a movement eight sections (about 7 minutes), and each movement draws its own key,
// tempo and arc of sparse, full and breakdown sections. The chain moves only what it should: the
// arrival rate sets how busy the hats are, and a block found turns the chords at the next even bar
// not yet written.

export type Voice = "keys" | "bass" | "kick" | "snare" | "rim" | "hat" | "bell";
export type Section = "sparse" | "full" | "breakdown";

/** One note: when it starts in its bar, its pitch, how hard and how long. */
export interface Note {
  readonly voice: Voice;
  /** Seconds from the start of the bar (or of the block, for the bell). */
  readonly at: number;
  /** MIDI note number; drums carry 0. */
  readonly midi: number;
  /** 0 to 1. */
  readonly vel: number;
  /** Seconds. */
  readonly dur: number;
}

/** A written bar. */
export interface Bar {
  readonly index: number;
  readonly seconds: number;
  readonly section: Section;
  /** The tonic's pitch class, 0 (C) to 11. */
  readonly key: number;
  readonly progression: number;
  /** The chord's place in its progression. */
  readonly chord: number;
  readonly notes: readonly Note[];
}

/** Everything the score remembers between bars. Nothing in it grows. */
export interface Score {
  readonly seed: number;
  /** The next bar to write. */
  readonly bar: number;
  readonly progression: number;
  /** The bar the progression began on. */
  readonly since: number;
  /** A block asked for new chords. */
  readonly turn: boolean;
  /** How busy the hats are, 0 to 1, from the arrival rate. */
  readonly density: number;
}

export const SECTION_BARS = 16;
export const MOVEMENT_BARS = SECTION_BARS * 8;
/** Blocks this close together are one moment: one bell and one turn, never a wall of them. */
export const BELL_MERGE_SECONDS = 4;

// Rootless voicings, the intervals above the chord's root.
const QUALITY = {
  maj9: [4, 7, 11, 14],
  m9: [3, 7, 10, 14],
  m11: [3, 10, 14, 17],
  dom13: [4, 10, 14, 21],
  sus9: [5, 10, 14, 19],
  six9: [4, 9, 14, 19],
  dom7b9: [4, 10, 13, 19],
} as const;
type Quality = keyof typeof QUALITY;

interface Chord {
  /** Semitones above the key's tonic. */
  readonly root: number;
  readonly q: Quality;
}

const c = (root: number, q: Quality): Chord => ({ root, q });

/** The progressions, in degrees of a major key: one chord a bar. */
export const PROGRESSIONS: readonly (readonly Chord[])[] = [
  [c(5, "maj9"), c(4, "m9"), c(2, "m9"), c(7, "dom13")], // IV iii ii V, the approved draft's
  [c(2, "m9"), c(7, "dom13"), c(0, "maj9"), c(9, "m9")], // ii V I vi
  [c(0, "maj9"), c(9, "m11"), c(2, "m9"), c(7, "sus9")], // I vi ii V
  [c(9, "m9"), c(5, "maj9"), c(0, "six9"), c(7, "dom13")], // vi IV I V
  [c(0, "maj9"), c(4, "m9"), c(5, "maj9"), c(5, "m9")], // I iii IV iv
  [c(2, "m11"), c(4, "m9"), c(5, "maj9"), c(7, "sus9")], // ii iii IV V
  [c(9, "m9"), c(2, "m9"), c(7, "dom13"), c(0, "maj9")], // vi ii V I
  [c(5, "maj9"), c(4, "m9"), c(9, "dom7b9"), c(2, "m11")], // IV iii VI ii
  [
    c(2, "m9"),
    c(7, "dom13"),
    c(4, "m9"),
    c(9, "m9"),
    c(2, "m9"),
    c(7, "sus9"),
    c(0, "maj9"),
    c(0, "six9"),
  ], // ii V iii vi ii V I I, eight bars
];

const KEYS = [0, 2, 3, 5, 7, 8, 9, 10]; // C D E♭ F G A♭ A B♭
const TEMPI = [68, 70, 72, 72, 74, 76];
const ARCS: readonly (readonly Section[])[] = [
  ["sparse", "sparse", "full", "full", "full", "breakdown", "full", "full"],
  ["breakdown", "sparse", "full", "full", "sparse", "full", "full", "full"],
  ["sparse", "full", "full", "breakdown", "sparse", "full", "full", "sparse"],
  ["sparse", "full", "full", "full", "breakdown", "breakdown", "full", "full"],
];
const PENTATONIC = new Set([0, 2, 4, 7, 9]);

// Kick and snare patterns: [sixteenth, chance, velocity].
type Hits = readonly (readonly [number, number, number])[];
const GROOVES: readonly { readonly kick: Hits; readonly snare: Hits }[] = [
  {
    kick: [
      [0, 1, 1],
      [7, 0.45, 0.6],
      [8, 1, 0.9],
      [10, 0.35, 0.55],
    ],
    snare: [
      [4, 1, 0.9],
      [12, 1, 1],
      [15, 0.15, 0.25],
    ],
  },
  {
    kick: [
      [0, 1, 1],
      [3, 0.3, 0.5],
      [10, 1, 0.85],
      [11, 0.25, 0.5],
    ],
    snare: [
      [4, 1, 0.9],
      [7, 0.12, 0.2],
      [12, 1, 1],
    ],
  },
  {
    // Half time.
    kick: [
      [0, 1, 1],
      [6, 0.3, 0.5],
      [11, 0.5, 0.6],
    ],
    snare: [
      [8, 1, 1],
      [14, 0.15, 0.25],
    ],
  },
];

// Salts keep each decision's random numbers apart.
const SALT = { key: 1, tempo: 2, arc: 3, groove: 4, comp: 5, turn: 6, pick: 7, bar: 8 } as const;

/** A 32-bit hash of whole numbers, the same on every machine. */
export function hash(...parts: readonly number[]): number {
  let h = 0x9e3779b9;
  for (const part of parts) {
    h = Math.imul(h ^ (part >>> 0), 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
  }
  return h >>> 0;
}

/** Random numbers in [0, 1) from a seed (mulberry32). */
export function stream(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(list: readonly T[], h: number): T => list[h % list.length] as T;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
/** `n` moved by octaves into [lo, lo + 12). */
const fold = (n: number, lo: number) => lo + ((((n - lo) % 12) + 12) % 12);

export const movementOf = (bar: number) => Math.floor(bar / MOVEMENT_BARS);
export const keyAt = (seed: number, bar: number) =>
  pick(KEYS, hash(seed, movementOf(bar), SALT.key));
export const tempoAt = (seed: number, bar: number) =>
  pick(TEMPI, hash(seed, movementOf(bar), SALT.tempo));
export const sectionAt = (seed: number, bar: number): Section =>
  pick(pick(ARCS, hash(seed, movementOf(bar), SALT.arc)), Math.floor(bar / SECTION_BARS) % 8);

/** The start of a piece. */
export function begin(seed: number): Score {
  const s = seed >>> 0;
  return {
    seed: s,
    bar: 0,
    progression: hash(s, SALT.pick) % PROGRESSIONS.length,
    since: 0,
    turn: false,
    density: 0,
  };
}

/** How busy the hats are for an arrival rate in vB/s: none at 250 or less, all at 6 000. */
export function densityOf(vbps: number): number {
  if (!Number.isFinite(vbps) || vbps <= 250) return 0;
  return clamp(Math.log10(vbps / 250) / Math.log10(6000 / 250), 0, 1);
}

/** How bright the music is for the next block's median rate in sat/vB: 0 at 0.1, 1 at 10. */
export function brightness(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0.1) return 0;
  return clamp((Math.log10(rate) + 1) / 2, 0, 1);
}

export const withArrivals = (score: Score, vbps: number): Score => ({
  ...score,
  density: densityOf(vbps),
});

/**
 * A block was found: new chords from the next even bar this score writes. A bar already written
 * keeps its chords, so a block that lands just after an even bar was written turns two bars on.
 */
export const withBlock = (score: Score): Score => ({ ...score, turn: true });

/** Whether a bell at `now` rings, given when the last one rang. */
export const rings = (last: number | undefined, now: number) =>
  last === undefined || now - last >= BELL_MERGE_SECONDS || now < last;

/** The block's bell: three notes falling from the tonic, high above the music. */
export function bell(key: number): Note[] {
  const top = fold(key, 79);
  return [top, top - 5, top - 8].map((midi, i) => ({
    voice: "bell",
    at: i * 0.16,
    midi,
    vel: 1 - i * 0.2,
    dur: 4.5,
  }));
}

/** The chord's notes, placed so that their middle stays near E4 whatever the key. */
export function voicing(key: number, chord: Chord, variant: number): number[] {
  const tones = QUALITY[chord.q].map((i) => key + chord.root + i);
  const mean = tones.reduce((a, b) => a + b, 0) / tones.length;
  const shift = Math.round((fold(mean, 58) - mean) / 12) * 12;
  const notes = tones.map((t) => t + shift);
  const low = notes[0] ?? 0;
  const high = notes.at(-1) ?? 0;
  if (variant === 1 && low + 12 <= 82) return [...notes.slice(1), low + 12];
  if (variant === 2 && high - 12 >= 50)
    // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh array; toSorted is newer than the browsers we build for
    return [high - 12, ...notes.slice(0, -1)].sort((a, b) => a - b);
  return notes;
}

/** Write the next bar, and the score as it stands after it. */
export function write(score: Score): { bar: Bar; next: Score } {
  const { seed, bar: index } = score;
  let { progression, since, turn } = score;
  const newMovement = index > 0 && index % MOVEMENT_BARS === 0;
  const newSection = index > 0 && index % SECTION_BARS === 0;
  const roll = stream(hash(seed, index, SALT.turn))();
  if (newMovement || (newSection && roll < 0.5) || (turn && index % 2 === 0)) {
    const others = PROGRESSIONS.length - 1;
    const step = 1 + (hash(seed, index, SALT.pick) % others);
    progression = (progression + step) % PROGRESSIONS.length;
    since = index;
    turn = false;
  }

  const prog = PROGRESSIONS[progression] ?? [];
  const place = (index - since) % prog.length;
  const chord = prog[place] ?? c(0, "maj9");
  const following = prog[(place + 1) % prog.length] ?? chord;
  const key = keyAt(seed, index);
  const bpm = tempoAt(seed, index);
  const section = sectionAt(seed, index);
  const sectionIndex = Math.floor(index / SECTION_BARS);
  const groove = pick(GROOVES, hash(seed, sectionIndex, SALT.groove));
  const comp = hash(seed, sectionIndex, SALT.comp) % 3;
  const lastOfSection = index % SECTION_BARS === SECTION_BARS - 1;
  const r = stream(hash(seed, index, SALT.bar));

  const beat = 60 / bpm;
  const seconds = beat * 4;
  const s16 = beat / 4;
  // Swung, with a loose hand; never before the bar starts.
  const at = (i: number) =>
    Math.max(0, i * s16 + (i % 2 === 1 ? s16 * 0.2 : 0) + (r() - 0.5) * 0.008);
  const notes: Note[] = [];
  const add = (voice: Voice, t: number, midi: number, vel: number, dur: number) => {
    notes.push({ voice, at: t, midi, vel: clamp(vel, 0, 1), dur });
  };

  // Keys: the chord rolled on the one, then a restrike in this section's way.
  const variant = Math.floor(r() * 3);
  const chordNotes = voicing(key, chord, variant);
  const soft = section === "sparse" ? 0.85 : section === "breakdown" ? 0.75 : 1;
  const hold = section === "breakdown" ? seconds * 0.95 : beat * 2.6;
  chordNotes.forEach((m, k) =>
    add("keys", k * 0.018 + r() * 0.01, m, (0.55 + r() * 0.2) * soft, hold),
  );
  if (section !== "breakdown") {
    const chance = section === "sparse" ? 0.5 : 1;
    const upper = chordNotes.slice(1);
    if (comp === 0 && r() < 0.55 * chance) {
      upper.forEach((m, k) => add("keys", at(10) + k * 0.014, m, 0.35 + r() * 0.1, beat * 1.2));
    } else if (comp === 1) {
      for (const step of [6, 14]) {
        if (r() < 0.5 * chance)
          upper
            .slice(1)
            .forEach((m, k) => add("keys", at(step) + k * 0.012, m, 0.32 + r() * 0.1, beat * 0.5));
      }
    } else if (comp === 2 && r() < 0.6 * chance) {
      chordNotes.forEach((m, k) =>
        add("keys", at(8) + k * 0.016, m, 0.38 + r() * 0.08, beat * 1.8),
      );
    }
  }

  // A melody note now and then, walking the key's pentatonic.
  const scale: number[] = [];
  for (let m = 67; m <= 84; m++) if (PENTATONIC.has((((m - key) % 12) + 12) % 12)) scale.push(m);
  const steps = section === "breakdown" ? [2, 4, 6, 8, 10, 12, 14] : [4, 6, 12, 14];
  const chance = section === "breakdown" ? 0.25 : section === "sparse" ? 0.12 : 0.16;
  let place2 = Math.floor(r() * scale.length);
  for (const step of steps) {
    if (r() < chance) {
      place2 = clamp(place2 + Math.floor(r() * 5) - 2, 0, scale.length - 1);
      add(
        "keys",
        at(step),
        scale[place2] ?? 72,
        0.4 * soft,
        beat * (section === "breakdown" ? 1.4 : 0.9),
      );
    }
  }

  // Bass: the root, low but above the rumble of small speakers.
  const root = fold(key + chord.root, 36);
  if (section === "full") {
    add("bass", 0, root, 1, beat * 1.6);
    if (r() < 0.6) add("bass", at(10), r() < 0.3 ? root + 7 : root, 0.8, beat * 0.9);
    if (r() < 0.25) add("bass", at(14), fold(key + following.root - 1, 36), 0.6, beat * 0.4);
  } else if (section === "sparse") {
    add("bass", 0, root, 0.8, beat * 3);
  } else if (place % 2 === 0) {
    add("bass", 0, root, 0.55, seconds * 0.9);
  }

  // Drums: the section's groove when full, a rim and a soft kick when sparse, none in a breakdown.
  if (section === "full") {
    for (const [step, p, vel] of groove.kick) if (r() < p) add("kick", at(step), 0, vel, 0.32);
    for (const [step, p, vel] of groove.snare) if (r() < p) add("snare", at(step), 0, vel, 0.2);
    if (lastOfSection)
      for (const step of [13, 14, 15])
        if (r() < 0.55) add("snare", at(step), 0, 0.3 + r() * 0.2, 0.15);
  } else if (section === "sparse") {
    if (r() < 0.5) add("kick", 0, 0, 0.6, 0.32);
    const half = groove.snare[0]?.[0] === 8;
    for (const step of half ? [8] : [4, 12]) add("rim", at(step), 0, 0.5, 0.06);
  }

  // Hats: the arrival rate's part. Quieter and thinner outside a full section.
  const d = score.density;
  const thin = section === "full" ? 1 : section === "sparse" ? 0.8 : 0.6;
  for (let i = 0; i < 16; i++) {
    const eighth = i % 2 === 0;
    const p =
      section === "breakdown"
        ? eighth
          ? 0.5 * d
          : 0
        : eighth
          ? (section === "full" ? 0.35 : 0.2) + (section === "full" ? 0.6 : 0.5) * d
          : (section === "full" ? 0.45 : 0.25) * d;
    if (r() < p)
      add("hat", at(i), 0, (eighth ? 0.75 : 0.45) * (i % 4 === 0 ? 1 : 0.8) * thin, 0.05);
  }
  if (section === "full" && r() < 0.1 + 0.15 * d) add("hat", at(14), 0, 0.4, 0.3);

  return {
    bar: { index, seconds, section, key, progression, chord: place, notes },
    next: { ...score, bar: index + 1, progression, since, turn },
  };
}
