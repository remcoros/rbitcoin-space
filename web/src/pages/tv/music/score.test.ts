import { describe, expect, it } from "vitest";
import {
  BELL_MERGE_SECONDS,
  MOVEMENT_BARS,
  PROGRESSIONS,
  SECTION_BARS,
  begin,
  bell,
  brightness,
  densityOf,
  keyAt,
  rings,
  sectionAt,
  withArrivals,
  withBlock,
  write,
  type Bar,
  type Score,
} from "./score";

/** Write `n` bars from `score`, handing each bar's score to `change` first. */
function play(score: Score, n: number, change: (s: Score, i: number) => Score = (s) => s) {
  const bars: Bar[] = [];
  let s = score;
  for (let i = 0; i < n; i++) {
    const { bar, next } = write(change(s, i));
    bars.push(bar);
    s = next;
  }
  return { bars, score: s };
}

describe("the score", () => {
  it("writes the same music for the same seed, and other music for another", () => {
    const a = play(withArrivals(begin(7), 1500), 300).bars;
    const b = play(withArrivals(begin(7), 1500), 300).bars;
    const other = play(withArrivals(begin(8), 1500), 300).bars;
    expect(b).toStrictEqual(a);
    expect(other).not.toStrictEqual(a);
  });

  it("pins the first bar of seed 1", () => {
    const { bar } = write(withArrivals(begin(1), 1500));
    // F major at 74 bpm, starting sparse.
    expect({ key: bar.key, section: bar.section, seconds: bar.seconds }).toStrictEqual({
      key: 5,
      section: "sparse",
      seconds: 240 / 74,
    });
    expect(bar.notes).toHaveLength(15);
  });

  it("keeps every note in its range and its bar", () => {
    const { bars } = play(withArrivals(begin(3), 2500), 2000);
    const notes = bars.flatMap((bar) => bar.notes.map((n) => ({ ...n, seconds: bar.seconds })));
    const lowest = (xs: readonly number[]) => xs.reduce((a, b) => Math.min(a, b), Infinity);
    const highest = (xs: readonly number[]) => xs.reduce((a, b) => Math.max(a, b), -Infinity);
    expect(lowest(notes.map((n) => n.at))).toBeGreaterThanOrEqual(0);
    expect(notes.filter((n) => n.at >= n.seconds)).toStrictEqual([]);
    expect(notes.filter((n) => n.dur <= 0 || n.dur > n.seconds)).toStrictEqual([]);
    expect(lowest(notes.map((n) => n.vel))).toBeGreaterThan(0);
    expect(highest(notes.map((n) => n.vel))).toBeLessThanOrEqual(1);
    const keys = notes.filter((n) => n.voice === "keys").map((n) => n.midi);
    expect(lowest(keys)).toBeGreaterThanOrEqual(48);
    expect(highest(keys)).toBeLessThanOrEqual(84);
    // C2, 65 Hz, is the lowest: nothing for a TV's speaker to rattle on.
    const bass = notes.filter((n) => n.voice === "bass").map((n) => n.midi);
    expect(lowest(bass)).toBeGreaterThanOrEqual(36);
    expect(highest(bass)).toBeLessThan(55);
  });

  it("turns the chords at the next even bar not yet written", () => {
    // The clock writes a bar ahead: while bar 5 plays, bar 6 may already be written, and a block
    // then turns the chords at bar 8, not 6.
    const written = play(begin(11), 7).score;
    expect(written.bar).toBe(7);
    const odd = write(withBlock(written));
    expect(odd.bar.progression).toBe(written.progression);
    expect(odd.next.turn).toBe(true);
    const even = write(odd.next);
    expect(even.bar.progression).not.toBe(written.progression);
    expect(even.bar.chord).toBe(0);
    expect(even.next.turn).toBe(false);
    expect(even.next.since).toBe(8);
    // When the next bar to write is even, it turns there.
    const ready = play(begin(11), 6).score;
    const now = write(withBlock(ready));
    expect(now.bar.progression).not.toBe(ready.progression);
    expect(now.next.since).toBe(6);
  });

  it("turns once for a burst of blocks", () => {
    const s = withBlock(withBlock(withBlock(play(begin(4), 3).score)));
    const { bars } = play(s, 4);
    const changes = bars.filter((b, i) => i > 0 && b.progression !== bars[i - 1]?.progression);
    expect(changes).toHaveLength(1);
  });

  it("keeps a progression without blocks for at least a section's first part", () => {
    const { bars } = play(begin(5), SECTION_BARS);
    expect(new Set(bars.map((b) => b.progression)).size).toBe(1);
    expect(bars.map((b) => b.chord).slice(0, 5)).toStrictEqual(
      [0, 1, 2, 3, 0].map((i) => i % (PROGRESSIONS[bars[0]?.progression ?? 0]?.length ?? 4)),
    );
  });

  it("plays more hats when more arrives", () => {
    const hats = (vbps: number) =>
      play(withArrivals(begin(9), vbps), 256).bars.reduce(
        (n, b) => n + b.notes.filter((x) => x.voice === "hat").length,
        0,
      );
    const quiet = hats(100);
    const usual = hats(1700);
    const storm = hats(20_000);
    expect(usual).toBeGreaterThan(quiet * 1.3);
    expect(storm).toBeGreaterThan(usual * 1.2);
  });

  it("maps arrivals and fees on a log scale, and ignores nonsense", () => {
    expect(densityOf(250)).toBe(0);
    expect(densityOf(6000)).toBe(1);
    expect(densityOf(1225)).toBeCloseTo(0.5, 1);
    expect(densityOf(Number.NaN)).toBe(0);
    expect(densityOf(-5)).toBe(0);
    expect(brightness(0.1)).toBe(0);
    expect(brightness(1)).toBe(0.5);
    expect(brightness(10)).toBe(1);
    expect(brightness(5000)).toBe(1);
    expect(brightness(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("has sparse, full and breakdown sections, a section 16 bars long", () => {
    const kinds = new Set<string>();
    for (let b = 0; b < MOVEMENT_BARS * 8; b += SECTION_BARS) kinds.add(sectionAt(2, b));
    // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh array
    expect([...kinds].sort()).toStrictEqual(["breakdown", "full", "sparse"]);
    for (let b = 1; b < SECTION_BARS; b++) expect(sectionAt(2, b)).toBe(sectionAt(2, 0));
  });

  it("changes key now and then, only where a movement starts", () => {
    const keys = new Set<number>();
    for (let m = 0; m < 20; m++) {
      const first = keyAt(6, m * MOVEMENT_BARS);
      keys.add(first);
      expect(keyAt(6, m * MOVEMENT_BARS + MOVEMENT_BARS - 1)).toBe(first);
    }
    expect(keys.size).toBeGreaterThan(3);
  });

  it("uses every progression over a long listen", () => {
    const { bars } = play(begin(12), 4000);
    expect(new Set(bars.map((b) => b.progression)).size).toBe(PROGRESSIONS.length);
  });

  it("drops the drums in a breakdown and keeps them in a full section", () => {
    const { bars } = play(withArrivals(begin(13), 1500), MOVEMENT_BARS * 2);
    const drums = (b: Bar) =>
      b.notes.filter((n) => n.voice === "kick" || n.voice === "snare").length;
    const breakdown = bars.filter((b) => b.section === "breakdown");
    const full = bars.filter((b) => b.section === "full");
    expect(breakdown.length).toBeGreaterThan(0);
    expect(breakdown.map((b) => drums(b)).filter((n) => n > 0)).toStrictEqual([]);
    expect(full.map((b) => drums(b)).filter((n) => n === 0)).toStrictEqual([]);
  });

  it("grows nothing over 10 000 bars of blocks and changing arrivals", () => {
    let blocks = 0;
    const { bars, score } = play(begin(99), 10_000, (s, i) => {
      let next = withArrivals(s, (i * 37) % 9000);
      if (i % 53 === 0) {
        next = withBlock(next);
        blocks++;
      }
      return next;
    });
    expect(blocks).toBeGreaterThan(100);
    expect(score.bar).toBe(10_000);
    // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh array
    expect(Object.keys(score).sort()).toStrictEqual([
      "bar",
      "density",
      "progression",
      "seed",
      "since",
      "turn",
    ]);
    expect(score.since).toBeLessThanOrEqual(score.bar);
    expect(score.progression).toBeLessThan(PROGRESSIONS.length);
    const sizes = bars.map((b) => b.notes.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(64);
    // The last thousand bars are no busier than the first.
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    expect(mean(sizes.slice(-1000))).toBeLessThan(mean(sizes.slice(0, 1000)) * 1.25);
    for (const b of bars) {
      expect(Number.isFinite(b.seconds)).toBe(true);
      for (const n of b.notes) expect(Number.isFinite(n.at + n.midi + n.vel + n.dur)).toBe(true);
    }
  });
});

describe("the bell", () => {
  it("falls from the key's tonic, above the music", () => {
    expect(bell(0).map((n) => n.midi)).toStrictEqual([84, 79, 76]);
    expect(bell(9).map((n) => n.midi)).toStrictEqual([81, 76, 73]);
    for (let k = 0; k < 12; k++) for (const n of bell(k)) expect(n.midi).toBeGreaterThanOrEqual(71);
  });

  it("rings once for blocks a few seconds apart", () => {
    expect(rings(undefined, 10)).toBe(true);
    expect(rings(10, 10 + BELL_MERGE_SECONDS - 0.1)).toBe(false);
    expect(rings(10, 10 + BELL_MERGE_SECONDS)).toBe(true);
    // A clock that went back (a new context) never silences the bell.
    expect(rings(100, 2)).toBe(true);
  });
});
