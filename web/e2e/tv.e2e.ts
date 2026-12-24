import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/** The left edge of each element, in CSS pixels. */
const left = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((e) => e.getBoundingClientRect().left);

test.describe("the TV view on a 1080p screen", () => {
  test.use({ viewport: { width: 1920, height: 1080 } });

  test("stands alone, without the site's header or footer", async ({ page }) => {
    await page.goto("/regtest/tv");
    await expect(page.getByRole("heading", { level: 1, name: "TV view" })).toBeAttached();
    await expect(page.getByRole("banner")).toHaveCount(0);
    await expect(page.getByRole("contentinfo")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Skip to content" })).toHaveCount(1);
    // A test network keeps its band.
    await expect(page.getByRole("region", { name: "Test network" })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Live" })).toBeVisible();
  });

  test("fits the stage to the screen, with the strip's now line continued below it", async ({
    page,
  }) => {
    await page.goto("/regtest/tv");
    await expect(
      page.getByRole("list", { name: "Mined blocks, newest first" }).getByRole("link").first(),
    ).toBeVisible();
    const fit = await page.evaluate(() => {
      const root = document.documentElement;
      const stage = document.querySelector(".tv__stage")?.getBoundingClientRect();
      return {
        rem: Number.parseFloat(getComputedStyle(root).fontSize),
        scrollW: root.scrollWidth,
        scrollH: root.scrollHeight,
        stage: stage && { right: stage.right, bottom: stage.bottom, width: stage.width },
      };
    });
    // The band's 1.8125 rem and 2 px come off the height: the stage is 54 rem of what is left.
    expect(fit.rem).toBeCloseTo((1080 - 2) / 55.8125, 1);
    expect(fit.scrollW).toBeLessThanOrEqual(1920);
    expect(fit.scrollH).toBeLessThanOrEqual(1080);
    expect(fit.stage?.width).toBeCloseTo(96 * fit.rem, 0);
    expect(fit.stage?.bottom).toBeLessThanOrEqual(1080);
    // No "back to now": the strip stands still at its line.
    await expect(page.getByRole("button", { name: "Back to now" })).toHaveCount(0);
    const strip = await left(page, ".block-strip__now");
    const below = await left(page, ".tv__now");
    expect(Math.abs(strip - below)).toBeLessThanOrEqual(1);
  });

  test("gives the page's normal size back on the way out", async ({ page }) => {
    await page.goto("/regtest/tv");
    await expect(page.locator("html.tv-root")).toHaveCount(1);
    await page
      .getByRole("link", { name: /rbitcoin/i })
      .first()
      .click();
    await expect(page.getByRole("banner")).toBeVisible();
    await expect(page.locator("html.tv-root")).toHaveCount(0);
    const rem = await page.evaluate(() => getComputedStyle(document.documentElement).fontSize);
    expect(rem).toBe("16px");
  });
});

test.describe("the TV view's strip on the stage", () => {
  test.use({ viewport: { width: 1920, height: 1080 } });

  test("keeps the keys to the tiles in view, loads no past, and offers no drag", async ({
    page,
  }) => {
    const pages: string[] = [];
    page.on("request", (r) => {
      if (/\/api\/v1\/blocks\/\d+$/.test(r.url())) pages.push(r.url());
    });
    await page.goto("/regtest/tv");
    const newest = page
      .getByRole("list", { name: "Mined blocks, newest first" })
      .getByRole("link")
      .first();
    await expect(newest).toBeVisible();
    await newest.focus();
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press("ArrowRight");
    }
    const seen = await page.evaluate(() => {
      const focused = document.activeElement?.getBoundingClientRect();
      const view = document.querySelector(".block-strip__scroller")?.getBoundingClientRect();
      return focused && view ? focused.right <= view.right + 1 : false;
    });
    expect(seen).toBe(true);
    await page.locator(".block-strip__scroller").hover();
    await expect(page.locator(".block-strip__scroller[data-grab]")).toHaveCount(0);
    expect(pages).toStrictEqual([]);
  });

  test("syncs the browser's theme colour without a header", async ({ page }) => {
    await page.goto("/regtest/tv");
    await expect(page.getByRole("heading", { level: 1, name: "TV view" })).toBeAttached();
    await expect(page.locator('meta[name="theme-color"]')).toHaveCount(1);
    await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute(
      "content",
      /^(light|dark)$/,
    );
  });
});

test.describe("the TV view off the stage", () => {
  test("stacks for a reader's larger text, the strip scrolling as on the home page", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "the text size is set through Chromium's DevTools");
    await page.setViewportSize({ width: 1920, height: 1080 });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.setFontSizes", { fontSizes: { standard: 32, fixed: 26 } });
    await page.goto("/regtest/tv");
    await expect(page.getByRole("heading", { name: "Since the last block" })).toBeVisible();
    await expect(page.locator("html.tv-root")).toHaveCount(0);
    await expect(page.locator(".block-strip--fit")).toHaveCount(0);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(
      "32px",
    );
  });

  test("stacks on a test network where its band would take the stage under three quarters of the text", async ({
    page,
  }) => {
    // 1152 × 648 holds the stage on mainnet, but the band leaves 54 rem of 11.57 px: under 12.
    await page.setViewportSize({ width: 1152, height: 648 });
    await page.goto("/regtest/tv");
    await expect(page.getByRole("heading", { name: "Since the last block" })).toBeVisible();
    await expect(page.locator("html.tv-root")).toHaveCount(0);
    // A pixel short of the edge, still stacked.
    await page.setViewportSize({ width: 1152, height: 671 });
    await expect(page.locator("html.tv-root")).toHaveCount(0);
    // From 672 px the band leaves at least 12 px a rem: the stage.
    await page.setViewportSize({ width: 1152, height: 672 });
    await expect(page.locator("html.tv-root")).toHaveCount(1);
    const rem = await page.evaluate(() =>
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    );
    expect(rem).toBeGreaterThanOrEqual(12);
  });

  test("stacks on a portrait screen, the strip scrolling as on the home page", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 2560 });
    await page.goto("/regtest/tv");
    await expect(page.getByRole("heading", { name: "Since the last block" })).toBeVisible();
    await expect(page.locator("html.tv-root")).toHaveCount(0);
    await expect(page.locator(".block-strip--fit")).toHaveCount(0);
    const scrolls = await page
      .locator(".block-strip__scroller")
      .evaluate((e) => getComputedStyle(e).overflowX);
    expect(scrolls).toBe("auto");
  });
});

test.describe("the TV view on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("stacks in one column that scrolls down, never sideways", async ({ page }) => {
    await page.goto("/regtest/tv");
    await expect(page.getByRole("heading", { name: "Since the last block" })).toBeVisible();
    const sizes = await page.evaluate(() => ({
      rem: getComputedStyle(document.documentElement).fontSize,
      scrollW: document.documentElement.scrollWidth,
      scrollH: document.documentElement.scrollHeight,
    }));
    expect(sizes.rem).toBe("16px");
    expect(sizes.scrollW).toBeLessThanOrEqual(390);
    expect(sizes.scrollH).toBeGreaterThan(844);
    await expect(page.locator(".tv__now")).toBeHidden();
  });
});
