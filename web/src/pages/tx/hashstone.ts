// Hashstone, the post-quantum script rules Shrincsnet runs, read from an input: P2MR outputs, and
// script leaves of version 0xc2, where a key's length says what kind of key it is. No other network
// has these rules, so nothing here applies to one. Attacker-controlled bytes, as in script.ts.
import type { Vin } from "../../lib/esplora";
import type { Network } from "../../lib/network";
import { classify, hexToBytes, ops } from "./script";

export type KeyKind = "SHRINCS" | "P-521" | "secp256k1";

const KIND_BY_LENGTH: Record<number, KeyKind | undefined> = {
  32: "secp256k1",
  48: "SHRINCS",
  66: "P-521",
};

/** The longest script followed, in hex digits: room for 140 of the longest keys. */
const MAX_SCRIPT = 20_000;

export interface SignerKey {
  kind: KeyKind;
  /** Its signature's size in bytes; 0 when it did not sign. */
  size: number;
}

export interface Leaf {
  script: string;
  /** What each witness item is, by its index, where the script says. Plain, for `sameContent`. */
  items: Readonly<Record<number, string>>;
  /** The keys the script checks, in its order; none when it is not a script followed here. */
  keys: readonly SignerKey[];
  /** How many of the keys have to sign; null when that is not one number. */
  need: number | null;
}

/** Pay to Merkle root (BIP360): a 32-byte witness v2 program. */
export const isP2mr = (hex: string, network: Network): boolean =>
  network === "shrincsnet" && /^5220[0-9a-f]{64}$/i.test(hex);

/** An output script's plain name on `network`: `classify`'s, or P2MR where that exists. */
export const scriptName = (hex: string, network: Network): string =>
  isP2mr(hex, network) ? "P2MR" : classify(hex).label;

/** The 0xc2 leaf an input spends through, in P2MR or Taproot; null for any other spend. */
export function leafOf(vin: Vin, network: Network): Leaf | null {
  const spent = vin.prevout?.scriptpubkey ?? "";
  const p2mr = isP2mr(spent, network);
  if (network !== "shrincsnet" || (!p2mr && classify(spent).kind !== "p2tr")) return null;
  const w = vin.witness ?? [];
  const annex = w.length > 1 && w.at(-1)?.startsWith("50") === true;
  const end = annex ? w.length - 1 : w.length;
  const control = w[end - 1] ?? "";
  const script = w[end - 2];
  // The leaf version, Taproot's internal key (P2MR has none), then 32 bytes a step of the path.
  const path = control.length / 2 - (p2mr ? 1 : 33);
  // Its low bit is the parity of Taproot's output key; P2MR, which has none, wants it set.
  const version = Number.parseInt(control.slice(0, 2), 16) & (p2mr ? 0xff : 0xfe);
  if (script === undefined || version !== (p2mr ? 0xc3 : 0xc2)) return null;
  if (path < 0 || path % 32 !== 0 || path > 32 * 128) return null;

  const items: Record<number, string> = { [end - 2]: "script", [end - 1]: "control block" };
  if (annex) items[end] = "annex";
  const read = follow(script, end - 2);
  for (const at of read?.preimages ?? []) items[at] = "preimage";
  const keys = (read?.checks ?? []).map(({ kind, at }) => {
    const size = (w[at] ?? "").length / 2;
    items[at] = size > 0 ? `${kind} signature` : `${kind}, no signature`;
    return { kind, size };
  });
  return { script, items, keys, need: read?.need ?? null };
}

/** A value on the stack, as far as it matters who signed. */
type Value =
  | { is: "item"; at: number }
  | { is: "push"; data: Uint8Array }
  | { is: "number"; n: number }
  /** The outcome of this many signature checks, added up. */
  | { is: "signed"; of: number }
  /** Whether a threshold was met. */
  | { is: "met" }
  | { is: "other" };

/** Whether a script can drop or compare `v` and still need every signature it asked for. */
const spare = (v: Value | undefined): boolean =>
  v !== undefined && v.is !== "signed" && v.is !== "met";

interface Followed {
  checks: { kind: KeyKind; at: number }[];
  preimages: number[];
  need: number | null;
}

/**
 * Runs a script over the places of its `given` witness items, not their values, to see which item
 * each key's check takes as its signature. Knows the opcodes of keys in a row, thresholds, hash
 * locks and time locks; a script with any other gets null, so that no signature is ever credited
 * to a key on a guess.
 */
function follow(script: string, given: number): Followed | null {
  if (script.length > MAX_SCRIPT) return null;
  const stack: Value[] = [];
  // The witness items lie under what the script pushes, the last one on top.
  let below = given;
  const pop = (): Value | undefined =>
    stack.pop() ?? (below > 0 ? { is: "item", at: --below } : undefined);
  const checks: Followed["checks"] = [];
  const preimages: number[] = [];
  let threshold: { need: number | null; of: number } | null = null;
  for (const { op, data, truncated } of ops(hexToBytes(script))) {
    if (truncated) return null;
    if (data) {
      stack.push({ is: "push", data });
      continue;
    }
    if (op === 0 || (op >= 0x51 && op <= 0x60)) {
      stack.push({ is: "number", n: op === 0 ? 0 : op - 0x50 });
      continue;
    }
    switch (op) {
      case 0xb1: // OP_CHECKLOCKTIMEVERIFY
      case 0xb2: {
        // OP_CHECKSEQUENCEVERIFY
        break;
      }
      case 0x75: {
        // OP_DROP
        if (!spare(pop())) return null;
        break;
      }
      case 0xa6: // OP_RIPEMD160
      case 0xa8: // OP_SHA256
      case 0xa9: // OP_HASH160
      case 0xaa: {
        // OP_HASH256
        const v = pop();
        if (v?.is !== "item") return null;
        preimages.push(v.at);
        stack.push({ is: "other" });
        break;
      }
      case 0x88: {
        // OP_EQUALVERIFY
        const [a, b] = [pop(), pop()];
        if (!spare(a) || !spare(b)) return null;
        break;
      }
      case 0xac: // OP_CHECKSIG
      case 0xad: // OP_CHECKSIGVERIFY
      case 0xba: {
        // OP_CHECKSIGADD
        const key = pop();
        const sum = op === 0xba ? pop() : { is: "signed" as const, of: 0 };
        const signature = pop();
        const kind = key?.is === "push" ? KIND_BY_LENGTH[key.data.length] : undefined;
        const before = sum?.is === "signed" ? sum.of : sum?.is === "number" && sum.n === 0 ? 0 : -1;
        if (!kind || before < 0 || signature?.is !== "item") return null;
        checks.push({ kind, at: signature.at });
        if (op !== 0xad) stack.push({ is: "signed", of: before + 1 });
        break;
      }
      case 0x9c: // OP_NUMEQUAL
      case 0x9d: // OP_NUMEQUALVERIFY
      case 0xa2: {
        // OP_GREATERTHANOREQUAL
        const [need, sum] = [pop(), pop()];
        if (!need || sum?.is !== "signed" || threshold) return null;
        if (need.is === "number" && (need.n < 1 || need.n > sum.of)) return null;
        threshold = { need: need.is === "number" ? need.n : null, of: sum.of };
        if (op !== 0x9d) stack.push({ is: "met" });
        break;
      }
      default: {
        return null;
      }
    }
  }
  const last = stack.at(-1);
  // Without a threshold every key has to sign, unless a sum is left that any one of them makes true.
  const all = threshold === null && !(last?.is === "signed" && last.of > 1) ? checks.length : null;
  // A threshold over only some of the keys is not "2 of 3" of them all.
  return { checks, preimages, need: threshold?.of === checks.length ? threshold.need : all };
}
