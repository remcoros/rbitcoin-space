import { describe, expect, it } from "vitest";
import {
  canClaim,
  claimId,
  type Faucet,
  isFaucet,
  isReceipt,
  receiveAddress,
  rules,
  signInUrl,
} from "./faucet";

const address = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const receipt = {
  id: "ab".repeat(16),
  txid: "cd".repeat(32),
  amount: 1_000_000,
  created: 1_797_000_000,
  state: "confirmed",
} as const;
const view: Faucet = {
  provider: "github",
  providers: ["github", "discord", "x"],
  secure: true,
  min_age_months: 6,
  csrf: "token",
  version: "quote",
  status: {
    state: "ready",
    eligible: true,
    payout: 1_000_000,
    balance: 2_000_000,
    return_address: address,
    repeat_days: 0,
    receipts: [receipt],
  },
};

describe("Testnet5 faucet", () => {
  it("recognises native SegWit and Taproot, leaving checksum checks to the signer", () => {
    for (const dest of [
      address,
      "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7",
      "tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c",
    ]) {
      expect(receiveAddress(`  ${dest.toUpperCase()} `)).toBe(dest);
    }
    for (const bad of [
      address.replace("tb", "bc"),
      address.replace("tb", "Tb"),
      "tb1pfees9rn5nz",
      "tb1q",
      "unrelated text",
    ]) {
      expect(receiveAddress(bad)).toBeNull();
    }
  });

  it("uses the current rules in both singular and plural", () => {
    expect(rules(0, 0)).toBe("Each provider account can claim once.");
    expect(rules(1, 1)).toContain(
      "once a day. Your account must be at least 1 calendar month old.",
    );
    expect(rules(7, 6)).toContain(
      "every 7 days. Your account must be at least 6 calendar months old.",
    );
  });

  it("rejects unknown providers, unsigned receipt histories and malformed answers", () => {
    expect(isFaucet(view)).toBe(true);
    for (const bad of [{ provider: null }, { providers: ["toString"] }, { provider: "github/" }]) {
      expect(isFaucet({ ...view, ...bad })).toBe(false);
    }
    for (const bad of [
      { payout: 0 },
      { payout: 0.1 },
      { balance: -1 },
      { state: "constructor" },
      { return_address: "bc1q" },
    ]) {
      expect(isFaucet({ ...view, status: { ...view.status, ...bad } })).toBe(false);
    }
    for (const bad of [
      { state: "unknown" },
      { txid: "data:text/plain,invalid" },
      { amount: Number.MAX_VALUE },
    ]) {
      expect(isReceipt({ ...receipt, ...bad })).toBe(false);
    }
  });

  it("keeps claims closed without a secure, eligible account, checked funds and a clear previous payment", () => {
    expect(canClaim(view)).toBe(true);
    for (const blocked of [{ provider: null }, { csrf: null }, { secure: false }]) {
      expect(canClaim({ ...view, ...blocked })).toBe(false);
    }
    const cases: Partial<Faucet["status"]>[] = [
      { eligible: false },
      { balance: null },
      { balance: 0 },
      { state: "paused" },
      { receipts: [{ ...receipt, state: "pending" }] },
      { receipts: [{ ...receipt, state: "unresolved" }] },
    ];
    for (const blocked of cases) {
      expect(canClaim({ ...view, status: { ...view.status, ...blocked } })).toBe(false);
    }
  });

  it("opens only the selected provider and generates a new request ID", () => {
    const url = "https://github.com/login/oauth/authorize?state=mock";
    expect(signInUrl({ url }, "github")).toBe(url);
    expect(signInUrl({ url }, "discord")).toBeNull();
    for (const bad of [
      "http://github.com/",
      "https://github.com.example/",
      "data:text/plain,invalid",
      "/",
    ]) {
      expect(signInUrl({ url: bad }, "github")).toBeNull();
    }
    const first = claimId();
    expect(first).toMatch(/^[a-f0-9]{32}$/);
    expect(claimId()).not.toBe(first);
  });
});
