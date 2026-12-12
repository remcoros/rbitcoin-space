import { describe, expect, it } from "vitest";
import {
  availableFor,
  canClaim,
  fitsPayout,
  claimId,
  type Faucet,
  isFaucet,
  isReceipt,
  receiveAddress,
  rules,
  signInUrl,
} from "./faucet";
import { checkPayment, payment, readPending, savePending } from "./pending";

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
  session_remaining: 1800,
  version: "quote",
  status: {
    state: "ready",
    payable_lengths: [22, 34],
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

  it("checks the output sizes the signer can afford now", () => {
    const taproot = "tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c";
    expect(fitsPayout(address, [22])).toBe(true);
    expect(fitsPayout(taproot, [22])).toBe(false);
    expect(fitsPayout(taproot, [34])).toBe(true);
    expect(fitsPayout(address, [34])).toBe(false);
    expect(availableFor([22])).toContain("single-key");
    expect(availableFor([34])).toContain("Taproot");
    expect(availableFor([34, 22])).toBeUndefined();
  });

  it("uses the current rules in both singular and plural", () => {
    expect(rules(0, 0)).toBe("Normally one claim per provider account.");
    expect(rules(0, 6)).toBe("Normally one claim per provider account (6+ months old).");
    expect(rules(1, 1)).toBe("Normally one claim daily per provider account (1+ month old).");
    expect(rules(7, 6)).toBe(
      "Normally one claim every 7 days per provider account (6+ months old).",
    );
  });

  it("rejects unknown providers, unsigned receipt histories and malformed answers", () => {
    expect(isFaucet(view)).toBe(true);
    expect(isFaucet({ ...view, session_remaining: -1 })).toBe(false);
    expect(isFaucet({ ...view, session_remaining: null })).toBe(false);
    expect(canClaim({ ...view, session_remaining: 0 })).toBe(false);
    for (const bad of [{ provider: null }, { providers: ["toString"] }, { provider: "github/" }]) {
      expect(isFaucet({ ...view, ...bad })).toBe(false);
    }
    for (const bad of [
      { payable_lengths: [] },
      { payable_lengths: [30] },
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

  it("restores a pending request only for the same tab session and original address", async () => {
    const item = await payment("token", address);
    if (!item) throw new Error("Missing request");
    try {
      expect(savePending(item)).toBe(true);
      expect(readPending()).toStrictEqual(item);
      await expect(payment("token", address, item)).resolves.toStrictEqual(item);
      await expect(payment("token", "other", item)).resolves.toBeUndefined();
      await expect(payment("another session", address, item)).resolves.toBeUndefined();
      const signal = new AbortController().signal;
      const previous = {
        ...view,
        status: { ...view.status, receipts: [{ ...receipt, id: item.id }] },
      };
      await expect(checkPayment(signal, previous, item)).resolves.toStrictEqual(
        previous.status.receipts[0],
      );
      await expect(checkPayment(signal, { ...previous, csrf: "other" }, item)).resolves.toBe(
        "other_session",
      );
      await expect(checkPayment(signal, { ...previous, provider: null }, item)).resolves.toBe(
        "other_session",
      );
    } finally {
      savePending();
    }
    expect(readPending()).toBeUndefined();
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
