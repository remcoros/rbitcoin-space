import { readFileSync } from "node:fs";
import { API, DESTINATION, FAUCET, RECEIPT, visitor, withFaucet } from "./faucet-answers";
import { expect, test } from "./fixtures";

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
  await expect(page.getByText("One claim per account (6+ months old).")).toBeVisible();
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
    await expect(receipts).toContainText("Broadcast");
    await expect(receipts).toContainText("32 000 sats");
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
    let requests = 0;
    let claimed = "";
    await page.route(`${API}/claim`, (route) => {
      requests++;
      claimed = (route.request().postDataJSON() as { id: string }).id;
      return route.fulfill({ status: 503, json: { problem: "unavailable" } });
    });
    await page.goto(FAUCET);
    const address = page.getByLabel("Testnet5 receive address");
    await address.fill(DESTINATION);
    const claim = page.getByRole("button", { name: "Request 1 000 000 sats" });
    await claim.click();
    await expect(address).toHaveValue("");
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByRole("alert")).toContainText(
      "Check your wallet and refresh your receipts",
    );
    await expect(claim).toBeDisabled();
    view.status.receipts = [{ ...RECEIPT, id: claimed }];
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByRole("region", { name: "Your receipts" })).toContainText("Broadcast");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(claim).toBeDisabled();
    await address.fill(DESTINATION);
    await expect(claim).toBeEnabled();
    expect(requests).toBe(1);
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
    return route.fulfill({ json: {} });
  });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in with X" })).toBeVisible();
});
