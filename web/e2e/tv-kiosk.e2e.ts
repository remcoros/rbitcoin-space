// The TV view left running on a wall screen: controls on input, the cursor, Escape, the palette's
// shortcut and the reload after a deploy (docs/DESIGN.md "TV view").
import type { Page } from "@playwright/test";
import { CHECK_MS, IDLE_MS } from "../src/pages/tv/kiosk";
import { expect, test } from "./fixtures";
import { smallTargets } from "./targets";

/** The view has its data: the rail names the newest block. */
const ready = (page: Page) =>
  expect(
    page.getByRole("region", { name: "Since the last block" }).getByText(/^Block /),
  ).toBeVisible();
const controls = (page: Page) => page.getByRole("group", { name: "TV view controls" });
/** The palette's shortcut, ⌘K where the browser runs on Apple's systems. */
const paletteKey = async (page: Page) => {
  const apple = await page.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.userAgent));
  await page.keyboard.press(apple ? "Meta+k" : "Control+k");
};

/** One Tab. Safari's reaches only form fields unless the reader asks for more; Option-Tab all. */
const tab = (page: Page, browserName: string) =>
  page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");

test.use({ viewport: { width: 1920, height: 1080 } });

test("shows its controls on a key, and hides them 3 s after the last input", async ({
  page,
  browserName,
}) => {
  await page.clock.install();
  await page.goto("/regtest/tv");
  await ready(page);
  await expect(controls(page)).toBeHidden();
  await page.keyboard.press("Shift");
  await expect(controls(page)).toBeVisible();
  await expect(controls(page).getByRole("button", { name: "Leave TV view" })).toBeVisible();
  await expect(
    controls(page).getByRole("button", { name: /Switch to (dark|light) theme/ }),
  ).toBeVisible();
  await page.clock.runFor(IDLE_MS - 200);
  await expect(controls(page)).toBeVisible();
  await page.clock.runFor(400);
  await expect(controls(page)).toBeHidden();

  // Keyboard focus in the bar keeps it for as long as it stays there.
  await tab(page, browserName);
  await tab(page, browserName);
  await expect(controls(page).getByRole("button").first()).toBeFocused();
  await page.clock.runFor(IDLE_MS * 3);
  await expect(controls(page)).toBeVisible();
});

test("hides the cursor after 3 s without movement, and brings it back on movement", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/regtest/tv");
  await ready(page);
  const cursor = () => page.locator(".tv-rail").evaluate((e) => getComputedStyle(e).cursor);
  await page.mouse.move(400, 400);
  await page.mouse.move(420, 410);
  expect(await cursor()).not.toBe("none");
  await page.clock.runFor(IDLE_MS + 100);
  expect(await cursor()).toBe("none");
  await page.mouse.move(500, 420);
  expect(await cursor()).not.toBe("none");
});

test("Escape leaves for the network's home page", async ({ page }) => {
  await page.goto("/regtest/tv");
  await ready(page);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/regtest\/?$/);
  await expect(page.getByRole("banner")).toBeVisible();
  // Nothing of the view is left behind on the page it went to.
  await expect(page.locator("html.tv-cursorless, html.tv-root")).toHaveCount(0);
});

test("Ctrl K opens the command palette, and its Escape closes it without leaving", async ({
  page,
}) => {
  await page.goto("/regtest/tv");
  await ready(page);
  await paletteKey(page);
  const palette = page.getByRole("dialog", { name: "Go to" });
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  await expect(page).toHaveURL(/\/regtest\/tv$/);
});

test("a held Escape that closed the palette does not go on to leave", async ({ page }) => {
  await page.goto("/regtest/tv");
  await ready(page);
  await paletteKey(page);
  const palette = page.getByRole("dialog", { name: "Go to" });
  await expect(palette).toBeVisible();
  await page.keyboard.down("Escape");
  await expect(palette).toBeHidden();
  // The key's repeats, as a held key sends them once the palette has gone.
  await page.evaluate(() => {
    for (let i = 0; i < 3; i++) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat: true }));
    }
  });
  await page.keyboard.up("Escape");
  await expect(page).toHaveURL(/\/regtest\/tv$/);
});

test("Escape while the palette's code is still downloading closes it, and stays", async ({
  page,
}) => {
  // The palette's code is held back, as on a slow connection, until the test lets it go.
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let asked: (() => void) | undefined;
  const asking = new Promise<void>((resolve) => {
    asked = resolve;
  });
  await page.route(/\/Palette-[^/]*\.js$/, async (route) => {
    asked?.();
    await held;
    await route.continue();
  });
  await page.goto("/regtest/tv");
  await ready(page);
  await paletteKey(page);
  // The download is under way: the palette will open once it arrives.
  await asking;
  const went: string[] = [];
  page.on("framenavigated", (f) => went.push(f.url()));
  await page.keyboard.press("Escape");
  release?.();
  // Nothing to wait on proves that nothing navigated: a leave would land within this.
  await page.waitForTimeout(500);
  expect(went).toStrictEqual([]);
  await expect(page).toHaveURL(/\/regtest\/tv$/);
  await expect(page.getByRole("dialog", { name: "Go to" })).toBeHidden();
  // Once it has nothing left to close, Escape leaves.
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/regtest\/?$/);
});

test("a mouse's first movement after a keyboard-only start shows the cursor and the bar", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/regtest/tv");
  await ready(page);
  await page.clock.runFor(IDLE_MS + 100);
  await expect(page.locator("html.tv-cursorless")).toHaveCount(1);
  await page.mouse.move(600, 500);
  await expect(page.locator("html.tv-cursorless")).toHaveCount(0);
  await expect(controls(page)).toBeVisible();
});

test("full screen ends when a link leads off the view", async ({ page }) => {
  await page.goto("/regtest/tv");
  await ready(page);
  await page.mouse.move(600, 500);
  await page.getByRole("button", { name: "Full screen" }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  await page
    .getByRole("link", { name: /rbitcoin/i })
    .first()
    .click();
  await expect(page.getByRole("banner")).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(false);
});

test("full screen granted only after the view was left ends at once", async ({ page }) => {
  // The browser takes its time to grant it, as when it asks the reader first: here until the
  // test lets it, once the view is gone, so the grant can only land after the leaving.
  await page.goto("/regtest/tv");
  await ready(page);
  await page.evaluate(() => {
    const root = document.documentElement;
    const grant = root.requestFullscreen.bind(root);
    root.requestFullscreen = (options) => {
      root.dataset["asked"] = "";
      return new Promise((resolve) => {
        document.addEventListener("test-grant", resolve, { once: true });
      })
        .then(() => grant(options))
        .then(() => {
          // Granted, not refused: full screen did begin, after the view was left.
          root.dataset["granted"] = "";
        });
    };
  });
  await page.mouse.move(600, 500);
  await page.getByRole("button", { name: "Full screen" }).click();
  await expect(page.locator("html[data-asked]")).toHaveCount(1);
  await page.getByRole("button", { name: "Leave TV view" }).click();
  await expect(page.getByRole("banner")).toBeVisible();
  await page.evaluate(() => document.dispatchEvent(new Event("test-grant")));
  await expect(page.locator("html[data-granted]")).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(false);
});

test("Escape leaves straight after the button ended full screen", async ({ page }) => {
  await page.goto("/regtest/tv");
  await ready(page);
  await page.mouse.move(600, 500);
  const button = page.getByRole("button", { name: "Full screen" });
  await button.click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  await button.click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(false);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/regtest\/?$/);
});

test("Music plays on a press, stops on the next, and plays again after a reload", async ({
  page,
}) => {
  // The engine's code is fetched with the controls, never with the page.
  const fetched: string[] = [];
  page.on("request", (r) => {
    if (/\/music-[^/]*\.js$/.test(r.url())) fetched.push(r.url());
  });
  await page.goto("/regtest/tv");
  await ready(page);
  expect(fetched).toStrictEqual([]);
  await page.mouse.move(600, 500);
  const music = controls(page).getByRole("button", { name: "Music" });
  await expect(music).toHaveAttribute("aria-pressed", "false");
  // Fetched when the controls showed, ahead of the press, which would import it anyway.
  await expect.poll(() => fetched.length).toBe(1);
  await music.click();
  await expect(music).toHaveAttribute("aria-pressed", "true");
  // `playing` is the engine's own audio context running.
  await expect(music).toHaveAttribute("data-music", "playing");
  expect(fetched).toHaveLength(1);
  await music.click();
  await expect(music).toHaveAttribute("aria-pressed", "false");
  await expect(music).toHaveAttribute("data-music", "off");

  // Wanted again, then the page reloads (a deploy): it waits for a press unless the browser lets
  // it sound, and the first key anywhere on the view is that press.
  await music.click();
  await expect(music).toHaveAttribute("data-music", "playing");
  await page.reload();
  await ready(page);
  // A movement shows the controls, and is no press: a browser sounds a page only after a press.
  await page.mouse.move(620, 520);
  await expect(music).toHaveAttribute("aria-pressed", "true");
  await expect(music).toHaveAttribute("data-music", /^(waiting|playing)$/);
  await page.keyboard.press("Shift");
  await expect(music).toHaveAttribute("data-music", "playing");
});

test.describe("on a landscape tablet", () => {
  // The stage's rem is under 16 px here (1280 / 96): the bar's buttons still reach a thumb's 44.
  test.use({ viewport: { width: 1280, height: 800 }, hasTouch: true });

  test("the revealed bar's buttons are each a thumb's target", async ({ page }) => {
    await page.goto("/regtest/tv");
    await ready(page);
    await expect(page.locator(".tv--stage")).toHaveCount(1);
    await page.touchscreen.tap(640, 600);
    // Faded all the way in: the check passes over what is still at no opacity.
    await expect(controls(page)).toHaveCSS("opacity", "1");
    expect(await smallTargets(page, ".tv-controls", false)).toStrictEqual([]);
  });
});

test.describe("on a 720p screen", () => {
  // The stage's own top bar is thinner than the controls here (720 / 54 px a rem).
  test.use({ viewport: { width: 1280, height: 720 } });

  test("the revealed bar and the focus ring on it are not cut at the top", async ({
    page,
    browserName,
  }) => {
    await page.goto("/regtest/tv");
    await ready(page);
    await tab(page, browserName);
    await tab(page, browserName);
    const button = controls(page).getByRole("button").first();
    await expect(button).toBeFocused();
    await expect(controls(page)).toHaveCSS("opacity", "1");
    const boxes = await button.evaluate((b) => {
      const ring = getComputedStyle(b);
      const out = Number.parseFloat(ring.outlineOffset) + Number.parseFloat(ring.outlineWidth);
      const bar = b.closest(".tv-controls")?.getBoundingClientRect();
      // The stage cuts what reaches past it, so its box, not the window's, is the limit.
      const clip = b.closest(".tv--stage")?.getBoundingClientRect();
      const r = b.getBoundingClientRect();
      return {
        out,
        bar: bar && { top: bar.top, bottom: bar.bottom, left: bar.left, right: bar.right },
        ring: {
          top: r.top - out,
          bottom: r.bottom + out,
          left: r.left - out,
          right: r.right + out,
        },
        clip: clip && { top: clip.top, bottom: clip.bottom, left: clip.left, right: clip.right },
        view: { width: innerWidth, height: innerHeight },
      };
    });
    expect(boxes.out).toBeGreaterThan(0);
    const { bar, ring, clip, view } = boxes;
    if (bar === undefined || clip === undefined) throw new Error("no bar or stage");
    for (const box of [bar, ring]) {
      expect(box.top).toBeGreaterThanOrEqual(Math.max(clip.top, 0));
      expect(box.left).toBeGreaterThanOrEqual(Math.max(clip.left, 0));
      expect(box.right).toBeLessThanOrEqual(Math.min(clip.right, view.width));
      expect(box.bottom).toBeLessThanOrEqual(Math.min(clip.bottom, view.height));
    }
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the stacked view is never nudged", async ({ page }) => {
    await page.goto("/regtest/tv");
    await ready(page);
    const transform = await page
      .locator(".tv__stage")
      .evaluate((e) => getComputedStyle(e).transform);
    expect(transform).toBe("none");
  });
});

test.describe("after a deploy", () => {
  // Five minutes on the page's clock look like five silent minutes on the live socket, so the fee
  // answers fall back to polling, and regtest's server has none yet: its 503 is expected here.
  test.use({ consoleErrorsAllowed: [/status of 503 .*\/api\/v1\/fees\/precise$/] });

  test("reloads once when the server runs another release, and never loops", async ({ page }) => {
    // Another release on the server: another commit and another version than the page was served.
    let asks = 0;
    await page.route("**/healthz", async (route) => {
      asks++;
      await route.fulfill({ json: { status: "ok", version: "99.0.0", revision: "f".repeat(40) } });
    });
    let loads = 0;
    page.on("load", () => loads++);
    await page.clock.install();
    await page.goto("/regtest/tv");
    await ready(page);
    expect(asks).toBe(0);
    await page.clock.fastForward(CHECK_MS);
    await expect.poll(() => loads).toBe(2);
    expect(asks).toBe(1);
    await ready(page);

    // The reloaded page is still told of the same release: it has reloaded for it once already.
    // The next check is armed only once the page has read an answer, so the clock moves until the
    // ask arrives rather than once.
    const askedAgain = async (count: number) => {
      await expect
        .poll(async () => {
          if (asks < count) await page.clock.fastForward(CHECK_MS);
          return asks;
        })
        .toBeGreaterThanOrEqual(count);
    };
    await askedAgain(2);
    await askedAgain(3);
    expect(loads).toBe(2);
    await expect(page.getByRole("heading", { level: 1, name: "TV view" })).toBeAttached();
  });
});
