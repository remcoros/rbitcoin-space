import type { Page } from "@playwright/test";
import type { Faucet, Receipt } from "../src/pages/faucet/faucet";

export const FAUCET = "/testnet5/faucet";
export const API = "/testnet5/app/faucet";
export const DESTINATION = "tb1qknw6wjzzg622ucmqxhzmd5gdejggusy367aqt3";
export const RECEIPT: Receipt = {
  id: "ab".repeat(16),
  txid: "2d8b65963e039a9115207e4f7e73509235ab61dbf622979ba9465bb5f719cb97",
  amount: 1_000_000,
  created: 1_797_000_000,
  state: "submitted",
};

export function visitor(provider: Faucet["provider"] = null): Faucet {
  return {
    status: {
      state: "ready",
      payable_lengths: [22, 34],
      payout: 1_000_000,
      balance: 234_567_890,
      return_address: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
      repeat_days: 0,
      eligible: true,
      receipts: [],
    },
    providers: ["github", "discord", "x"],
    provider,
    secure: true,
    version: "first",
    min_age_months: 6,
    csrf: "test-csrf",
    session_remaining: provider ? 1800 : null,
  };
}

/** The normal regtest server has no faucet. Reuse its real app shell and stub just these routes. */
export async function withFaucet(page: Page, view = visitor()) {
  await page.route(/\/testnet5\/faucet\/?(?:\?.*)?$/, async (route) => {
    const url = new URL("/regtest/", route.request().url()).href;
    await route.fulfill({ response: await route.fetch({ url }) });
  });
  await page.route("/app/config", (route) =>
    route.fulfill({ json: { networks: ["testnet5"], faucet: true } }),
  );
  await page.route(API, (route) => route.fulfill({ json: view }));
}
