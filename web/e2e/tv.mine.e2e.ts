// Mines on the run's node, so it runs after every other test (the `mines` project).
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.use({ viewport: { width: 1920, height: 1080 } });

/** Where focus is: on a mined tile wholly inside the strip, on one cut by its edge, or elsewhere. */
const focusAt = (page: Page) =>
  page.evaluate(() => {
    const active = document.activeElement;
    const lane = document.querySelector(".block-strip__lane");
    const view = document.querySelector(".block-strip__scroller");
    if (!active || !lane?.contains(active) || !view) return "elsewhere";
    const r = active.getBoundingClientRect();
    const v = view.getBoundingClientRect();
    return r.left >= v.left - 1 && r.right <= v.right + 1 ? "seen" : "cut";
  });

test("the TV view keeps keyboard focus on a tile in view when a new block pushes it on", async ({
  page,
  mine,
}) => {
  await page.goto("/regtest/tv");
  await expect(page.locator(".block-strip--fit")).toHaveCount(1);
  const lane = page.getByRole("list", { name: "Mined blocks, newest first" });
  await expect(lane.getByRole("link").first()).toBeVisible();
  // The oldest tile wholly in view, which the next block pushes past the strip's edge.
  const last = await page.evaluate(() => {
    const v = document.querySelector(".block-strip__scroller")?.getBoundingClientRect();
    const links = [...document.querySelectorAll(".block-strip__lane > li[data-height] a")];
    let at = -1;
    links.forEach((a, i) => {
      const r = a.getBoundingClientRect();
      if (v !== undefined && r.left >= v.left - 1 && r.right <= v.right + 1) at = i;
    });
    return at;
  });
  expect(last).toBeGreaterThan(0);
  await lane.getByRole("link").nth(last).focus();
  expect(await focusAt(page)).toBe("seen");

  const [hash] = await mine(1);
  await expect(lane.getByRole("link").first()).toHaveAttribute("href", `/regtest/block/${hash}`);
  // Once the new block has landed, focus is on a tile still seen, the strip not scrolled.
  await expect.poll(() => focusAt(page)).toBe("seen");
  await settled(page);
  expect(await focusAt(page)).toBe("seen");
  expect(await page.locator(".block-strip__scroller").evaluate((e) => e.scrollLeft)).toBe(0);

  // Focus outside the strip stays where it is.
  const home = page.getByRole("link", { name: /rbitcoin/i }).first();
  await home.focus();
  const [next] = await mine(1);
  await expect(lane.getByRole("link").first()).toHaveAttribute("href", `/regtest/block/${next}`);
  await settled(page);
  await expect(home).toBeFocused();
});

/**
 * Waits for the strip's glides to end: the moment a new block's sequence could move focus. Only
 * finite animations count (a loading placeholder pulses for ever), a cancelled glide is as good
 * as ended, and a glide that starts meanwhile is waited for too.
 */
async function settled(page: Page): Promise<void> {
  await page.locator(".block-strip").evaluate(async (strip) => {
    const seen = new Set<Animation>();
    for (let round = 0; round < 20; round++) {
      const glides = strip
        .getAnimations({ subtree: true })
        .filter((a) => !seen.has(a) && a.effect?.getComputedTiming().endTime !== Infinity);
      if (glides.length === 0) return;
      for (const a of glides) seen.add(a);
      await Promise.allSettled(glides.map(async (a) => a.finished));
    }
  });
}
