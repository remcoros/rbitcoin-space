import { readFileSync } from "node:fs";
import { API, DESTINATION, FAUCET, RECEIPT, visitor, withFaucet } from "./faucet-answers";
import { expect, test } from "./fixtures";
import { gate } from "./regtest";

test("the public faucet shows its rules, returns and sign-in choices, even after cancellation", async ({
  page,
}) => {
  const view = visitor();
  await withFaucet(page, view);
  await page.goto(`${FAUCET}?error=denied`);
  await expect(page.getByRole("alert")).toContainText("Sign-in was cancelled");
  await expect(page).toHaveURL(FAUCET);
  const tab = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Faucet" });
  await expect(tab).toHaveAttribute("href", FAUCET);
  await expect(tab).toHaveAttribute("aria-current", "true");
  await expect(page.getByText("1 000 000 sats")).toBeVisible();
  await expect(page.getByText("234 567 890 sats")).toBeVisible();
  await expect(
    page.getByText("Normally one claim per provider account (6+ months old)."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /Sign in with/ })).toHaveCount(3);
  for (const name of ["GitHub", "Discord", "X"]) {
    const button = page.getByRole("button", { name: `Sign in with ${name}`, exact: true });
    await expect(button.locator('svg[aria-hidden="true"]')).toBeVisible();
  }
  await expect(page.getByRole("button", { name: "Copy return address" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Your receipts" })).toHaveCount(0);
  await expect(page.getByRole("contentinfo")).toContainText("rbitcoin.space");
  view.status.state = "retired";
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText("Closed", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy return address" })).toHaveCount(0);
});

test("a rejected provider response is distinct from an expired sign-in", async ({ page }) => {
  await withFaucet(page);
  await page.goto(`${FAUCET}?error=provider`);
  await expect(page.getByRole("alert")).toContainText("couldn't verify the provider's response");
  await expect(page).toHaveURL(FAUCET);
  await page.goto(`${FAUCET}?error=expired`);
  await expect(page.getByRole("alert")).toContainText("Sign-in expired");
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`an explicit request restores the receipt and opens its Testnet5 transaction in ${colorScheme}`, async ({
    page,
    baseURL,
  }) => {
    await page.emulateMedia({ colorScheme });
    const view = visitor();
    view.status.payout = 32_000; // The receive output in the recorded transaction below.
    await withFaucet(page, view);
    const signedIn = "https://github.com/login/oauth/authorize?state=mock";
    await page.route(signedIn, (route) => {
      view.provider = "github";
      view.session_remaining = 1800;
      return route.fulfill({ contentType: "text/plain", body: "Mock sign-in" });
    });
    await page.route(`${API}/login`, (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({ provider: "github" });
      expect(route.request().headers()["x-faucet-csrf"]).toBe(view.csrf);
      return route.fulfill({ json: { url: signedIn } });
    });
    let requests = 0;
    await page.route(`${API}/claim`, (route) => {
      requests++;
      const req = route.request();
      expect(req.method()).toBe("POST");
      expect(req.headers()["origin"]).toBe(baseURL);
      expect(req.headers()["x-faucet-csrf"]).toBe(view.csrf);
      const body = req.postDataJSON() as { id: string };
      expect(body).toEqual({
        version: view.version,
        address: DESTINATION,
        id: expect.stringMatching(/^[0-9a-f]{32}$/),
      });
      const receipt = { ...RECEIPT, id: body.id, amount: view.status.payout };
      view.status.eligible = false;
      view.status.receipts = [receipt];
      return route.fulfill({ json: { receipt } });
    });
    await page.goto(FAUCET);
    await page.getByRole("button", { name: "Sign in with GitHub" }).click();
    await expect(page).toHaveURL(signedIn);
    await page.goto(FAUCET);
    const address = page.getByLabel("Testnet5 receive address");
    await expect(address).toBeVisible();
    await page.reload();
    await address.fill(DESTINATION);
    await address.press("Enter");
    expect(requests).toBe(0);
    await page.getByRole("button", { name: "Request 32 000 sats" }).click();
    const receipts = page.getByRole("region", { name: "Your receipts" });
    await expect(receipts).toContainText("Accepted by node");
    await expect(receipts).toContainText("32 000 sats");
    await expect(page.getByRole("status").filter({ hasText: "Payment recorded" })).toContainText(
      "Accepted by node",
    );
    await expect(address).toHaveCount(0);
    await page.reload();
    const link = receipts.getByRole("link");
    await expect(link).toHaveAttribute("href", `/testnet5/tx/${RECEIPT.txid}`);
    expect(requests).toBe(1);

    // Drive the real transaction page with a recorded transaction in the same address format.
    const tx = JSON.parse(
      readFileSync(
        new URL("../../fixtures/esplora/testnet4/tx-unconfirmed.json", import.meta.url),
        "utf8",
      ),
    ) as unknown;
    await page.routeWebSocket("**/testnet5/app/ws", () => undefined);
    await page.route("/testnet5/api/blocks", (route) => route.fulfill({ json: [] }));
    await page.route("/testnet5/api/blocks/tip/height", (route) =>
      route.fulfill({ body: "160740" }),
    );
    const path = `/testnet5/api/tx/${RECEIPT.txid}`;
    await page.route(path, (route) => route.fulfill({ json: tx }));
    await page.route(`${path}/outspends`, (route) =>
      route.fulfill({ json: [{ spent: false }, { spent: false }] }),
    );
    await page.route(`${path}/status`, (route) => route.fulfill({ json: { confirmed: false } }));
    await page.route(`/testnet5/app/tx/${RECEIPT.txid}/*`, (route) => route.fulfill({ json: {} }));
    await link.click();
    await expect(page).toHaveURL(`/testnet5/tx/${RECEIPT.txid}`);
    await expect(
      page
        .getByRole("list", { name: "Outputs" })
        .getByRole("link")
        .filter({ hasText: DESTINATION.slice(-8) })
        .first(),
    ).toBeVisible();
  });
}

test("unresolved and unsubmitted payouts block a second request and do not link to an unseen transaction", async ({
  page,
}) => {
  const view = visitor("discord");
  view.status.receipts = [{ ...RECEIPT, state: "pending" }];
  await withFaucet(page, view);
  await page.goto(FAUCET);
  const receipts = page.getByRole("region", { name: "Your receipts" });
  await expect(receipts).toContainText("Waiting for submission");
  await expect(receipts.getByRole("link")).toHaveCount(0);
  await expect(page.getByLabel("Testnet5 receive address")).toHaveCount(0);
  view.status.receipts = [{ ...RECEIPT, state: "unresolved" }];
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(receipts).toContainText("Unresolved");
  await expect(receipts).toContainText("Check your wallet");
  await expect(page.getByLabel("Testnet5 receive address")).toHaveCount(0);
  view.status.receipts = [{ ...RECEIPT, state: "confirmed" }];
  view.status.eligible = false;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(receipts).toContainText("Confirmed");
  await page.route(`${API}/logout`, (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers()["x-faucet-csrf"]).toBe(view.csrf);
    view.provider = null;
    view.session_remaining = null;
    view.status.receipts = [];
    return route.fulfill({ json: {} });
  });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
  await expect(receipts).toHaveCount(0);
});

test.describe("a claim error", () => {
  test.use({ consoleErrorsAllowed: [/status of (409|503)/] });

  test("after a lost reply an eligible account can check the original receipt without requesting twice", async ({
    page,
  }) => {
    const view = visitor("github");
    await withFaucet(page, view);
    const ids: string[] = [];
    let found = false;
    await page.route(`${API}/claim`, (route) => {
      ids.push((route.request().postDataJSON() as { id: string }).id);
      return route.fulfill({ status: 503, json: { problem: "unavailable" } });
    });
    await page.route(`${API}/receipt`, (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().headers()["x-faucet-csrf"]).toBe(view.csrf);
      expect(route.request().postDataJSON()).toEqual({ id: ids[0] });
      return route.fulfill({ json: { receipt: found ? { ...RECEIPT, id: ids[0] } : null } });
    });
    await page.goto(FAUCET);
    const address = page.getByLabel("Testnet5 receive address");
    await address.fill(DESTINATION);
    const claim = page.getByRole("button", { name: "Request 1 000 000 sats" });
    await claim.click();
    const checking = page.getByRole("status").filter({ hasText: "Checking payment" });
    await expect(checking).toContainText("retry the same request");
    await expect(claim).toHaveCount(0);
    const saved = await page.evaluate(() => JSON.stringify(sessionStorage));
    expect(saved).toContain(ids[0]);
    expect(saved).not.toContain(DESTINATION);
    expect(saved).not.toContain(view.csrf);
    await page.reload();
    await expect(checking).toContainText("retry the same request");
    await expect(address).toHaveValue("");
    await expect(claim).toHaveCount(0);
    const retry = page.getByRole("button", { name: "Retry 1 000 000 sats" });
    await address.fill("tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c");
    await retry.click();
    await expect(page.getByRole("alert")).toContainText("same address");
    expect(ids).toHaveLength(1);
    await address.fill(DESTINATION);
    await retry.click();
    await expect(checking).toContainText("retry the same request");
    expect(ids).toEqual([ids[0], ids[0]]);
    found = true;
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByRole("region", { name: "Your receipts" })).toContainText(
      "Accepted by node",
    );
    await expect(checking).toHaveCount(0);
    await expect(claim).toBeDisabled();
    await address.fill(DESTINATION);
    await expect(claim).toBeEnabled();
    expect(ids).toHaveLength(2);
  });

  test("a failed receipt check prevents resubmission even when storage is blocked", async ({
    page,
  }) => {
    const view = visitor("github");
    await page.addInitScript(() => {
      Object.defineProperty(window, "sessionStorage", {
        get() {
          throw new Error("blocked");
        },
      });
    });
    await withFaucet(page, view);
    let id = "";
    await page.route(`${API}/claim`, (route) => {
      id = (route.request().postDataJSON() as { id: string }).id;
      return route.fulfill({ status: 503, json: { problem: "unavailable" } });
    });
    await page.route(`${API}/receipt`, (route) =>
      route.fulfill({ status: 503, json: { problem: "busy" } }),
    );
    await page.goto(FAUCET);
    await page.getByLabel("Testnet5 receive address").fill(DESTINATION);
    await page.getByRole("button", { name: "Request 1 000 000 sats" }).click();
    await expect(page.getByText(/Checking payment/)).toContainText("Keep this tab open");
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByLabel("Testnet5 receive address")).toHaveCount(0);
    view.status.receipts = [{ ...RECEIPT, id }];
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByText(/Checking payment/)).toHaveCount(0);
    await expect(page.getByLabel("Testnet5 receive address")).toBeVisible();
  });

  test("a busy refusal before dispatch leaves no outstanding payment", async ({ page }) => {
    await withFaucet(page, visitor("github"));
    await page.route(`${API}/claim`, (route) =>
      route.fulfill({ status: 503, json: { problem: "busy" } }),
    );
    await page.goto(FAUCET);
    await page.getByLabel("Testnet5 receive address").fill(DESTINATION);
    const claim = page.getByRole("button", { name: "Request 1 000 000 sats" });
    await claim.click();
    await expect(page.getByRole("alert")).toContainText("Try again in a moment");
    await expect(claim).toBeEnabled();
    await expect(page.getByText(/Checking payment/)).toHaveCount(0);
  });

  test("an acknowledged payment survives repeated signer and gateway outages", async ({ page }) => {
    const view = visitor("github");
    await withFaucet(page, view);
    await page.route(`${API}/claim`, (route) => {
      const { id } = route.request().postDataJSON() as { id: string };
      view.status.state = "unavailable";
      view.status.eligible = false;
      view.status.balance = null;
      return route.fulfill({ json: { receipt: { ...RECEIPT, id } } });
    });
    await page.goto(FAUCET);
    await page.getByLabel("Testnet5 receive address").fill(DESTINATION);
    await page.getByRole("button", { name: "Request 1 000 000 sats" }).click();
    const receipts = page.getByRole("region", { name: "Your receipts" });
    await expect(receipts).toContainText("last known receipts");
    await expect(receipts).toContainText("Accepted by node");
    const reload = page.getByRole("button", { name: "Refresh" });
    await reload.click();
    await expect(reload).toBeEnabled();
    await expect(receipts).toContainText("Accepted by node");
    await page.route(
      API,
      (route) => route.fulfill({ status: 503, json: { problem: "unavailable" } }),
      { times: 1 },
    );
    await reload.click();
    await expect(reload).toBeEnabled();
    await expect(receipts).toContainText("Accepted by node");
    view.csrf = "new-session";
    await reload.click();
    await expect(receipts).toContainText("Could not check your receipts");
    await expect(receipts.getByRole("link")).toHaveCount(0);
  });

  test("configuration failures allow a fresh attempt", async ({ page }) => {
    await withFaucet(page);
    await page.route("/app/config", (route) => route.fulfill({ status: 503, json: {} }), {
      times: 1,
    });
    await page.goto(FAUCET);
    await expect(page.getByRole("alert")).toContainText("Faucet unavailable");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("button", { name: "Sign in with GitHub" })).toBeVisible();
  });

  test("a changed quote needs another press and an offline faucet leaves the explorer available", async ({
    page,
  }) => {
    const view = visitor("github");
    let requests = 0;
    await withFaucet(page, view);
    await page.route(`${API}/claim`, (route) => {
      requests++;
      view.version = "new";
      view.status.payout = 500_000;
      return route.fulfill({ status: 409, json: { problem: "stale" } });
    });
    await page.goto(FAUCET);
    const address = page.getByLabel("Testnet5 receive address");
    await address.fill("something private");
    await page.getByRole("button", { name: "Request 1 000 000 sats" }).click();
    await expect(page.getByRole("alert")).toContainText("Check your receive address");
    expect(requests).toBe(0);
    await address.fill(DESTINATION);
    await page.getByRole("button", { name: "Request 1 000 000 sats" }).click();
    await expect(page.getByRole("alert")).toContainText("rules changed");
    await expect(page.getByRole("button", { name: "Request 500 000 sats" })).toBeEnabled();
    await page.route(API, (route) =>
      route.fulfill({ status: 503, json: { problem: "unavailable" } }),
    );
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByRole("alert")).toContainText("Faucet unavailable");
    await expect(page.getByRole("link", { name: "Blocks", exact: true })).toHaveAttribute(
      "href",
      "/testnet5/blocks",
    );
    expect(requests).toBe(1);
  });
});

test("the signer can go offline without hiding sign-out or implying there were no payments", async ({
  page,
}) => {
  const view = visitor("x");
  Object.assign(view.status, {
    state: "unavailable",
    return_address: null,
    balance: null,
    eligible: false,
  });
  await withFaucet(page, view);
  await page.goto(FAUCET);
  await expect(page.getByText("Could not check the node")).toBeVisible();
  await expect(page.getByText(/Could not check your receipts/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy return address" })).toHaveCount(0);
  await expect(page.getByLabel("Testnet5 receive address")).toHaveCount(0);
  await page.route(`${API}/logout`, (route) => {
    view.provider = null;
    view.session_remaining = null;
    return route.fulfill({ json: {} });
  });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in with X" })).toBeVisible();
});

test("the Faucet tab stays on Testnet5 from Decoder and on the trailing slash", async ({
  page,
}) => {
  await withFaucet(page);
  await page.goto(`${FAUCET}/`);
  const tab = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Faucet" });
  await expect(tab).toHaveAttribute("aria-current", "true");
  await page.goto("/decode");
  await expect(tab).toHaveAttribute("href", FAUCET);
  await tab.click();
  await expect(page).toHaveURL(FAUCET);
  await expect(page.getByRole("button", { name: "Sign in with GitHub" })).toBeVisible();
});

test("sign-in stays locked while the provider page is opening", async ({ page }) => {
  await withFaucet(page);
  const github = "https://github.com/login/oauth/authorize?state=mock";
  const provider = gate();
  await page.route(github, async (route) => {
    await provider.shut;
    await route.fulfill({ contentType: "text/plain", body: "Mock sign-in" });
  });
  await page.route(`${API}/login`, (route) => route.fulfill({ json: { url: github } }));
  await page.goto(FAUCET);
  const githubButton = page.getByRole("button", { name: "Sign in with GitHub" });
  // Install the observer before navigation. Playwright waits for pending navigations on locators.
  try {
    const locked = await githubButton.evaluate(
      (target) =>
        new Promise<number>((resolve) => {
          const observer = new MutationObserver(() => {
            if (!document.body.textContent.includes("reload the faucet")) return;
            observer.disconnect();
            resolve(document.querySelectorAll(".faucet__providers button:disabled").length);
          });
          observer.observe(document.body, { childList: true, subtree: true });
          if (!(target instanceof HTMLButtonElement)) throw new TypeError("Missing sign-in button");
          target.click();
        }),
    );
    expect(locked).toBe(3);
  } finally {
    provider.open();
  }
  await expect(page).toHaveURL(github);
});

test("focus hides private receipts while a session is checked again", async ({ page }) => {
  const view = visitor("github");
  view.status.receipts = [RECEIPT];
  await withFaucet(page, view);
  await page.goto(FAUCET);
  const receipts = page.getByRole("region", { name: "Your receipts" });
  await expect(receipts.getByRole("link")).toBeVisible();
  const lookup = gate();
  await page.route(API, async (route) => {
    await lookup.shut;
    await route.fulfill({ json: visitor() });
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  try {
    await expect(receipts).toHaveCount(0);
  } finally {
    lookup.open();
  }
  await expect(page.getByRole("button", { name: "Sign in with GitHub" })).toBeVisible();
  await expect(receipts).toHaveCount(0);
});

test("session expiry removes the address, receipts and links", async ({ page }) => {
  await page.clock.install();
  const view = visitor("github");
  view.session_remaining = 120;
  view.status.receipts = [RECEIPT];
  await withFaucet(page, view);
  await page.goto(FAUCET);
  const address = page.getByLabel("Testnet5 receive address");
  await address.fill(DESTINATION);
  const receipts = page.getByRole("region", { name: "Your receipts" });
  await expect(receipts.getByRole("link")).toBeVisible();
  await page.clock.fastForward(121_000);
  await expect(page.getByRole("alert")).toContainText("session expired");
  await expect(receipts).toHaveCount(0);
  await expect(address).toHaveCount(0);
});

test("a logout in another tab clears receipts without a refresh", async ({ page, context }) => {
  const view = visitor("github");
  view.status.receipts = [RECEIPT];
  await withFaucet(page, view);
  await page.goto(FAUCET);
  const receipts = page.getByRole("region", { name: "Your receipts" });
  await expect(receipts.getByRole("link")).toBeVisible();
  const other = await context.newPage();
  await withFaucet(other, view);
  await other.route(`${API}/logout`, (route) => {
    Object.assign(view, visitor());
    return route.fulfill({ json: {} });
  });
  await other.goto(FAUCET);
  await other.getByRole("button", { name: "Sign out" }).click();
  await expect(receipts).toHaveCount(0);
  await expect(other.getByRole("button", { name: "Sign in with GitHub" })).toBeVisible();
  await other.close();
});

test("fee limits explain which receive addresses fit and when no payment fits", async ({
  page,
}) => {
  const view = visitor("github");
  view.status.payable_lengths = [22];
  await withFaucet(page, view);
  await page.goto(FAUCET);
  await expect(page.getByRole("status").filter({ hasText: "Available" })).toContainText(
    "single-key",
  );
  const address = page.getByLabel("Testnet5 receive address");
  await address.fill("tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c");
  await expect(page.getByRole("button", { name: "Request 1 000 000 sats" })).toBeDisabled();
  await expect(page.getByRole("alert")).toContainText("single-key");
  view.status.state = "fee";
  view.status.payable_lengths = [];
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Fee limit" })).toContainText(
    "fee exceeds",
  );
  await expect(address).toHaveCount(0);
});
