// Local Bitcoin address & xpub encoding for client-side PSBT inspection.
// Pure TypeScript, zero dependencies, never sends data over the network.
import type { ScriptType } from "../../lib/esplora";
import { hash, toHex } from "../timestamp/hashes";
import { parseBareMultisig } from "../tx/script";

/** Address encoding family: signet, testnet4, testnet5 and shrincsnet all share testnet's address prefixes. */
export type AddressNetwork = "mainnet" | "testnet" | "regtest";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;

/** Single SHA-256 (`SHA256(data)`). */
export function sha256(data: Uint8Array): Uint8Array {
  return hash("sha256", data);
}

/** Bitcoin HASH160 (`RIPEMD160(SHA256(data))`). */
export function hash160(data: Uint8Array): Uint8Array {
  return hash("ripemd160", hash("sha256", data));
}

/** Double SHA-256 (`SHA256(SHA256(data))`). */
export function doubleSha256(data: Uint8Array): Uint8Array {
  return hash("sha256", hash("sha256", data));
}

const SECP256K1_P =
  0xffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_fffe_ffff_fc2fn;
const SECP256K1_N =
  0xffff_ffff_ffff_ffff_ffff_ffff_ffff_fffe_baae_dce6_af48_a03b_bfd2_5e8c_d036_4141n;
const SECP256K1_GX =
  0x79be_667e_f9dc_bbac_55a0_6295_ce87_0b07_029b_fcdb_2dce_28d9_59f2_815b_16f8_1798n;
const SECP256K1_GY =
  0x483a_da77_26a3_c465_5da4_fbfc_0e11_08a8_fd17_b448_a685_5419_9c47_d08f_fb10_d4b8n;

const modP = (a: bigint): bigint => {
  const r = a % SECP256K1_P;
  return r < 0n ? r + SECP256K1_P : r;
};

function modPow(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = modP(base);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % SECP256K1_P;
    b = (b * b) % SECP256K1_P;
    e >>= 1n;
  }
  return result;
}

const bytesToBig = (b: Uint8Array): bigint => {
  let x = 0n;
  for (const byte of b) x = (x << 8n) | BigInt(byte);
  return x;
};

const bigTo32Bytes = (x: bigint): Uint8Array => {
  const out = new Uint8Array(32);
  let v = x;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
};

/** BIP 340 lift_x: the curve point with x-coordinate `x` and even y, or null when none exists. */
function liftX(x: bigint): { x: bigint; y: bigint } | null {
  if (x <= 0n || x >= SECP256K1_P) return null;
  const c = modP(x * x * x + 7n);
  const y = modPow(c, (SECP256K1_P + 1n) >> 2n);
  if (modP(y * y) !== c) return null;
  return { x, y: (y & 1n) === 0n ? y : SECP256K1_P - y };
}

const COMPRESSED_PUBKEY_CACHE = new Map<string, boolean>();
const MAX_PUBKEY_CACHE_SIZE = 4_096;

/** Validates a 33-byte compressed secp256k1 point (prefix 0x02/0x03, 0 < x < p, x^3 + 7 quadratic residue). */
export function isCompressedPubkey(b: Uint8Array): boolean {
  if (b.length !== 33 || (b[0] !== 0x02 && b[0] !== 0x03)) return false;
  const key = toHex(b);
  const cached = COMPRESSED_PUBKEY_CACHE.get(key);
  if (cached !== undefined) return cached;
  const valid = liftX(bytesToBig(b.subarray(1))) !== null;
  if (COMPRESSED_PUBKEY_CACHE.size >= MAX_PUBKEY_CACHE_SIZE) COMPRESSED_PUBKEY_CACHE.clear();
  COMPRESSED_PUBKEY_CACHE.set(key, valid);
  return valid;
}

// Jacobian coordinates (X, Y, Z) for affine (X/Z^2, Y/Z^3); Z = 0 is the point at infinity.
type Jacobian = readonly [bigint, bigint, bigint];
const INFINITY: Jacobian = [0n, 1n, 0n];

function jDouble([x, y, z]: Jacobian): Jacobian {
  if (z === 0n || y === 0n) return INFINITY;
  const yy = modP(y * y);
  const s = modP(4n * x * yy);
  const m = modP(3n * x * x);
  const x3 = modP(m * m - 2n * s);
  return [x3, modP(m * (s - x3) - 8n * yy * yy), modP(2n * y * z)];
}

function jAdd(a: Jacobian, b: Jacobian): Jacobian {
  const [x1, y1, z1] = a;
  const [x2, y2, z2] = b;
  if (z1 === 0n) return b;
  if (z2 === 0n) return a;
  const z1z1 = modP(z1 * z1);
  const z2z2 = modP(z2 * z2);
  const u1 = modP(x1 * z2z2);
  const u2 = modP(x2 * z1z1);
  const s1 = modP(y1 * z2 * z2z2);
  const s2 = modP(y2 * z1 * z1z1);
  if (u1 === u2) return s1 === s2 ? jDouble(a) : INFINITY;
  const h = modP(u2 - u1);
  const r = modP(s2 - s1);
  const hh = modP(h * h);
  const hhh = modP(h * hh);
  const v = modP(u1 * hh);
  const x3 = modP(r * r - hhh - 2n * v);
  return [x3, modP(r * (v - x3) - s1 * hhh), modP(z1 * z2 * h)];
}

function jMul(p: Jacobian, k: bigint): Jacobian {
  let acc = INFINITY;
  for (let i = BigInt(k.toString(2).length) - 1n; i >= 0n; i--) {
    acc = jDouble(acc);
    if (((k >> i) & 1n) === 1n) acc = jAdd(acc, p);
  }
  return acc;
}

/** BIP 340 tagged hash: `SHA256(SHA256(tag) || SHA256(tag) || data)`. */
export function taggedHash(tag: string, data: Uint8Array): Uint8Array {
  const tagHash = sha256(new TextEncoder().encode(tag));
  const pre = new Uint8Array(64 + data.length);
  pre.set(tagHash, 0);
  pre.set(tagHash, 32);
  pre.set(data, 64);
  return sha256(pre);
}

/**
 * BIP 341 output key `Q = P + int(TapTweak(P || merkleRoot))·G` for x-only internal key `P`.
 * Returns null for an off-curve internal key, a tweak at or above the group order, or infinity.
 */
export function taprootTweakKey(
  internalKey: Uint8Array,
  merkleRoot: Uint8Array,
): { x: Uint8Array; yOdd: boolean } | null {
  if (internalKey.length !== 32) return null;
  const p = liftX(bytesToBig(internalKey));
  if (p === null) return null;
  const tweakInput = new Uint8Array(32 + merkleRoot.length);
  tweakInput.set(internalKey, 0);
  tweakInput.set(merkleRoot, 32);
  const t = bytesToBig(taggedHash("TapTweak", tweakInput));
  if (t >= SECP256K1_N) return null;
  const [x, y, z] = jAdd([p.x, p.y, 1n], jMul([SECP256K1_GX, SECP256K1_GY, 1n], t));
  if (z === 0n) return null;
  const zInv = modPow(z, SECP256K1_P - 2n);
  const zInv2 = modP(zInv * zInv);
  const ax = modP(x * zInv2);
  const ay = modP(y * zInv2 * zInv);
  return { x: bigTo32Bytes(ax), yOdd: (ay & 1n) === 1n };
}

/** Encodes raw bytes in Base58Check (`payload` + 4-byte double-SHA256 checksum). */
export function encodeBase58Check(payload: Uint8Array): string {
  const checksum = doubleSha256(payload);
  const full = new Uint8Array(payload.length + 4);
  full.set(payload);
  full.set(checksum.subarray(0, 4), payload.length);

  let n = 0n;
  for (const b of full) n = (n << 8n) | BigInt(b);

  let chars = "";
  while (n > 0n) {
    const rem = Number(n % 58n);
    n /= 58n;
    chars = (BASE58_ALPHABET[rem] ?? "") + chars;
  }
  let leading = "";
  for (const b of full) {
    if (b !== 0) break;
    leading += "1";
  }
  return leading + chars;
}

function bech32Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if (((top >>> i) & 1) !== 0) chk ^= BECH32_GEN[i] ?? 0;
    }
  }
  return chk >>> 0;
}

function expandHrp(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i++) out.push((hrp.codePointAt(i) ?? 0) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push((hrp.codePointAt(i) ?? 0) & 31);
  return out;
}

function toFiveBitGroups(bytes: Uint8Array): number[] {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

/** Encodes a SegWit address using BIP 173 (v0) or BIP 350 bech32m (v1..v16). */
export function encodeSegwitAddress(
  hrp: string,
  witnessVersion: number,
  program: Uint8Array,
): string | null {
  if (witnessVersion < 0 || witnessVersion > 16) return null;
  if (program.length < 2 || program.length > 40) return null;
  if (witnessVersion === 0 && program.length !== 20 && program.length !== 32) return null;
  const data = [witnessVersion, ...toFiveBitGroups(program)];
  const spec = witnessVersion === 0 ? BECH32_CONST : BECH32M_CONST;
  const mod = bech32Polymod([...expandHrp(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ spec;
  const checksum: number[] = [];
  for (let p = 0; p < 6; p++) checksum.push((mod >>> (5 * (5 - p))) & 31);
  return `${hrp}1${[...data, ...checksum].map((v) => BECH32_CHARSET[v] ?? "").join("")}`;
}

const BECH32_HRP: Record<AddressNetwork, string> = {
  mainnet: "bc",
  testnet: "tb",
  regtest: "bcrt",
};

/** Derives a display address from a scriptPubKey for the selected network, or null if none exists. */
export function scriptToAddress(script: Uint8Array, net: AddressNetwork): string | null {
  const n = script.length;
  // P2PKH: OP_DUP OP_HASH160 <20> OP_EQUALVERIFY OP_CHECKSIG
  if (
    n === 25 &&
    script[0] === 0x76 &&
    script[1] === 0xa9 &&
    script[2] === 20 &&
    script[23] === 0x88 &&
    script[24] === 0xac
  ) {
    const payload = new Uint8Array(21);
    payload[0] = net === "mainnet" ? 0x00 : 0x6f;
    payload.set(script.subarray(3, 23), 1);
    return encodeBase58Check(payload);
  }
  // P2SH: OP_HASH160 <20> OP_EQUAL
  if (n === 23 && script[0] === 0xa9 && script[1] === 20 && script[22] === 0x87) {
    const payload = new Uint8Array(21);
    payload[0] = net === "mainnet" ? 0x05 : 0xc4;
    payload.set(script.subarray(2, 22), 1);
    return encodeBase58Check(payload);
  }
  // SegWit v0..v16: <OP_0 | OP_1..OP_16> <2..40 byte push>
  if (n >= 4 && n <= 42) {
    const op = script[0] ?? -1;
    const version = op === 0 ? 0 : op >= 0x51 && op <= 0x60 ? op - 0x50 : -1;
    if (version >= 0 && script[1] === n - 2) {
      return encodeSegwitAddress(BECH32_HRP[net], version, script.subarray(2));
    }
  }
  return null;
}

const isPubkeyPush = (b: Uint8Array, i: number) =>
  (b[i] === 33 && (b[i + 1] === 2 || b[i + 1] === 3)) || (b[i] === 65 && b[i + 1] === 4);

/** Maps a scriptPubKey to Esplora's `scriptpubkey_type` names so `checkPrivacy` reads it cleanly. */
export function esploraScriptType(b: Uint8Array): ScriptType {
  const n = b.length;
  if (n === 25 && b[0] === 0x76 && b[1] === 0xa9 && b[2] === 20 && b[23] === 0x88 && b[24] === 0xac)
    return "p2pkh";
  if (n === 23 && b[0] === 0xa9 && b[1] === 20 && b[22] === 0x87) return "p2sh";
  if (n === 22 && b[0] === 0 && b[1] === 20) return "v0_p2wpkh";
  if (n === 34 && b[0] === 0 && b[1] === 32) return "v0_p2wsh";
  if (n === 34 && b[0] === 0x51 && b[1] === 32) return "v1_p2tr";
  if (n > 0 && b[0] === 0x6a) return "op_return";
  if ((n === 35 || n === 67) && b[0] === n - 2 && isPubkeyPush(b, 0) && b[n - 1] === 0xac)
    return "p2pk";
  if (parseBareMultisig(b) !== null) return "multisig";
  return "unknown";
}

// BIP 32 / SLIP-132 public extended key version prefixes for network inference.
const MAINNET_XPUB_VERSIONS = new Set([
  0x0488b21e, // xpub
  0x049d7cb2, // ypub
  0x04b24746, // zpub
  0x0295b43f, // Ypub
  0x02aa7ed3, // Zpub
]);
const TESTNET_XPUB_VERSIONS = new Set([
  0x043587cf, // tpub
  0x044a5262, // upub
  0x045f1cf6, // vpub
  0x024289ef, // Upub
  0x02575483, // Vpub
]);

/** Encodes a 78-byte BIP 32 extended public key to Base58Check and infers its network when known. */
export function decodeGlobalXpubKey(
  keyBytes: Uint8Array,
): { encoded: string; network: AddressNetwork | null } | null {
  // Layout: version(4) depth(1) parent fingerprint(4) child(4) chain code(32) key(33).
  if (keyBytes.length !== 78 || !isCompressedPubkey(keyBytes.subarray(45, 78))) return null;
  const view = new DataView(keyBytes.buffer, keyBytes.byteOffset, keyBytes.byteLength);
  const version = view.getUint32(0, false);
  const network: AddressNetwork | null = MAINNET_XPUB_VERSIONS.has(version)
    ? "mainnet"
    : TESTNET_XPUB_VERSIONS.has(version)
      ? "testnet"
      : null;
  return { encoded: encodeBase58Check(keyBytes), network };
}
