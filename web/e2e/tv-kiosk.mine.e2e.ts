// The TV view's burn-in nudge on a real block: the stage moves once the new-block sequence is
// over, and never makes the page scroll (docs/DESIGN.md "TV view").
import { expect, test } from "./fixtures";

// The stage as wide as the window (20 px a rem), so a pixel to the right reaches past its edge.
test.use({ viewport: { width: 1920, height: 1200 } });

test("a block nudges the stage a pixel, after its sequence, with no page scroll", async ({
  page,
  mine,
}) => {
  await page.goto("/regtest/tv");
  const mined = page.getByRole("list", { name: "Mined blocks, newest first" });
  await expect(mined.getByRole("link").first()).toBeVisible();
  const stage = page.locator(".tv__stage");
  const shift = () => stage.evaluate((e) => new DOMMatrix(getComputedStyle(e).transform).e);
  expect(await shift()).toBe(0);
  const [hash = ""] = await mine(1);
  await expect(mined.getByRole("link").first()).toHaveAttribute("href", `/regtest/block/${hash}`);
  await expect.poll(shift).toBe(1);
  const size = await page.evaluate(() => ({
    w: document.documentElement.scrollWidth,
    h: document.documentElement.scrollHeight,
    x: window.scrollX,
    y: window.scrollY,
  }));
  expect(await stage.evaluate((e) => e.getBoundingClientRect().right)).toBe(1921);
  expect(size).toStrictEqual({ w: 1920, h: 1200, x: 0, y: 0 });
});
