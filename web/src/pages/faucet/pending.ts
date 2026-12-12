import { claimId, type Faucet, isReceipt, type Receipt, RefusalError, request } from "./faucet";

const KEY = "faucet.pending";
export interface Pending {
  id: string;
  session: string;
  destination: string;
}

// The HTTPS-only claim flow never puts the CSRF token or the address in browser storage.
async function fingerprint(...parts: string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function payment(
  csrf: string,
  address: string,
  original?: Pending,
): Promise<Pending | undefined> {
  const id = original?.id ?? claimId();
  const destination = await fingerprint(csrf, id, address);
  if (original) return original.destination === destination ? original : undefined;
  return { id, destination, session: await fingerprint(csrf) };
}

export function savePending(item?: Pending): boolean {
  try {
    if (item) sessionStorage.setItem(KEY, JSON.stringify(item));
    else sessionStorage.removeItem(KEY);
    return true;
  } catch {
    // When storage is blocked keep the request in memory for the lifetime of this page.
    return false;
  }
}

export function readPending(): Pending | undefined {
  try {
    const item: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    if (typeof item !== "object" || !item) return undefined;
    if (!("id" in item && "session" in item && "destination" in item)) return undefined;
    const { id, session, destination } = item;
    if (
      typeof id === "string" &&
      /^[0-9a-f]{32}$/.test(id) &&
      typeof session === "string" &&
      /^[0-9a-f]{64}$/.test(session) &&
      typeof destination === "string" &&
      /^[0-9a-f]{64}$/.test(destination)
    )
      return { id, session, destination };
  } catch {
    // Storage may be blocked or malformed.
  }
  return undefined;
}

/** A missing receipt permits an explicit retry of this same request. Never resend on refresh. */
export async function checkPayment(
  signal: AbortSignal,
  f: Faucet,
  item: Pending,
): Promise<Receipt | "other_session" | "unknown" | "missing"> {
  if (!f.provider || !f.csrf || item.session !== (await fingerprint(f.csrf))) {
    return "other_session";
  }
  const found = f.status.receipts.find((r) => r.id === item.id);
  if (found) return found;
  if (f.status.state === "unavailable") return "unknown";
  try {
    const answer = await request(signal, { path: "receipt", csrf: f.csrf, body: { id: item.id } });
    if (typeof answer === "object" && answer && "receipt" in answer) {
      if (answer.receipt === null) return "missing";
      if (isReceipt(answer.receipt) && answer.receipt.id === item.id) return answer.receipt;
    }
  } catch (error) {
    if (error instanceof RefusalError && error.message === "signed_out") throw error;
    // Keep the original request reserved until an authoritative answer arrives.
  }
  return "unknown";
}
