import { recognise } from "../../lib/address";
import { groupDigits } from "../../lib/format";
import { onNetwork } from "../../lib/network";

export const PROVIDERS = { github: "GitHub", discord: "Discord", x: "X" };
export type Provider = keyof typeof PROVIDERS;

export const AVAILABILITY = {
  ready: ["Available", "The faucet covers the transaction fee."],
  paused: ["Paused", "Payouts are paused. Check back later."],
  recovery: ["Paused", "The operator is checking previous payments. Check back later."],
  unfunded: ["Needs a refill", "There are too few coins for another payout. Try after a refill."],
  waiting: ["Waiting", "The faucet is waiting for spendable coins. Check back later."],
  fee: ["Fee limit", "The fee exceeds the faucet’s limit. Try again when fees or limits change."],
  limit: ["Limit reached", "The faucet has reached its rolling 24-hour limit. Try again later."],
  unavailable: ["Unavailable", "Payouts are unavailable. Try again later."],
  busy: ["Busy", "Another payment is in progress. Try again in a moment."],
  retired: ["Closed", "This faucet no longer sends payments."],
} as const;
export const STAGES = {
  pending: "Waiting for submission",
  submitted: "Accepted by node",
  confirmed: "Confirmed",
  unresolved: "Unresolved",
};
export interface Receipt {
  id: string;
  amount: number;
  created: number;
  state: keyof typeof STAGES;
  txid: string;
}
export interface Faucet {
  status: {
    state: keyof typeof AVAILABILITY;
    payout: number;
    payable_lengths: number[];
    balance: number | null;
    return_address: string | null;
    repeat_days: number;
    eligible: boolean;
    receipts: Receipt[];
  };
  providers: Provider[];
  provider: Provider | null;
  csrf: string | null;
  version: string;
  min_age_months: number;
  session_remaining: number | null;
  secure: boolean;
}

export function rules(days: number, months: number): string {
  const interval = days === 0 ? "" : days === 1 ? " daily" : ` every ${groupDigits(days)} days`;
  const age = months === 0 ? "" : ` (${groupDigits(months)}+ month${months === 1 ? "" : "s"} old)`;
  return `Normally one claim${interval} per provider account${age}.`;
}

/** Check the form locally so a mistaken paste stays here. Only the signer validates the address. */
export function receiveAddress(input: string): string | null {
  const parsed = recognise(input.trim());
  if (!parsed?.networks.includes("testnet5")) return null;
  return ["p2wpkh", "p2wsh", "p2tr"].includes(parsed.type) ? parsed.address : null;
}

const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const count = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const provider = (v: unknown): v is Provider =>
  typeof v === "string" && Object.hasOwn(PROVIDERS, v);

export function isReceipt(v: unknown): v is Receipt {
  if (!record(v)) return false;
  const { id, amount, created, state, txid } = v;
  return (
    typeof id === "string" &&
    /^[0-9a-f]{32}$/.test(id) &&
    count(amount) &&
    amount > 0 &&
    count(created) &&
    created <= 253402300799 &&
    typeof state === "string" &&
    Object.hasOwn(STAGES, state) &&
    typeof txid === "string" &&
    /^[0-9a-f]{64}$/.test(txid)
  );
}

export function isFaucet(v: unknown): v is Faucet {
  if (!record(v) || !record(v["status"])) return false;
  const { providers, provider: signedIn, csrf, version, min_age_months: months, secure } = v;
  const {
    state,
    payout,
    payable_lengths: lengths,
    balance,
    return_address: address,
    repeat_days: days,
    eligible,
    receipts,
  } = v["status"];
  return (
    typeof state === "string" &&
    Object.hasOwn(AVAILABILITY, state) &&
    count(payout) &&
    payout > 0 &&
    Array.isArray(lengths) &&
    lengths.length <= 2 &&
    lengths.every((len) => len === 22 || len === 34) &&
    (state !== "ready" || lengths.length > 0) &&
    (balance === null || count(balance)) &&
    (address === null || (typeof address === "string" && receiveAddress(address) === address)) &&
    count(days) &&
    typeof eligible === "boolean" &&
    Array.isArray(receipts) &&
    receipts.length <= 50 &&
    receipts.every((r) => isReceipt(r)) &&
    Array.isArray(providers) &&
    providers.every((p) => provider(p)) &&
    (signedIn === null
      ? receipts.length === 0 && v["session_remaining"] === null
      : provider(signedIn) && count(v["session_remaining"]) && v["session_remaining"] <= 1800) &&
    (csrf === null || (typeof csrf === "string" && csrf.length > 0)) &&
    typeof version === "string" &&
    version.length > 0 &&
    count(months) &&
    typeof secure === "boolean"
  );
}

export function canClaim(f: Faucet): boolean {
  const { state, balance, payout, eligible, receipts } = f.status;
  return (
    f.secure &&
    f.csrf !== null &&
    f.provider !== null &&
    f.session_remaining !== null &&
    f.session_remaining > 0 &&
    state === "ready" &&
    balance !== null &&
    balance >= payout &&
    eligible &&
    !receipts.some((r) => r.state === "pending" || r.state === "unresolved")
  );
}

export function availableFor(lengths: number[]): string | undefined {
  if (!lengths.includes(34))
    return "Only single-key native SegWit addresses fit the current payout and fee limits.";
  if (!lengths.includes(22))
    return "Only Taproot or native SegWit script addresses fit the current payout and fee limits.";
  return undefined;
}

export function fitsPayout(destination: string, lengths: number[]): boolean {
  return lengths.includes(recognise(destination)?.type === "p2wpkh" ? 22 : 34);
}

const ORIGINS = {
  github: ["https://github.com"],
  discord: ["https://discord.com"],
  x: ["https://x.com", "https://twitter.com"],
};

/** Only the provider selected by the visitor can receive the sign-in redirect. */
export function signInUrl(value: unknown, chosen: Provider): string | null {
  if (!record(value) || typeof value["url"] !== "string") return null;
  try {
    const url = new URL(value["url"]);
    return !url.username && !url.password && ORIGINS[chosen].includes(url.origin) ? url.href : null;
  } catch {
    return null;
  }
}

export function claimId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

export class RefusalError extends Error {
  override name = "RefusalError";
}

/** Separate from the explorer client. No cache, redirects or automatic retries of a payment. */
export async function request(
  signal: AbortSignal,
  action?: {
    path: "login" | "logout" | "claim" | "receipt";
    csrf: string;
    body: Record<string, string>;
  },
): Promise<unknown> {
  const url = onNetwork("testnet5", "/app/faucet") + (action ? `/${action.path}` : "");
  const res = await fetch(url, {
    signal,
    cache: "no-store",
    credentials: "same-origin",
    mode: "same-origin",
    redirect: "error",
    referrerPolicy: "same-origin",
    ...(action
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Faucet-CSRF": action.csrf },
          body: JSON.stringify(action.body),
        }
      : {}),
  });
  const reply: unknown = await res.json();
  if (res.ok) return reply;
  if (record(reply) && typeof reply["problem"] === "string")
    throw new RefusalError(reply["problem"]);
  throw new Error("Missing response");
}
