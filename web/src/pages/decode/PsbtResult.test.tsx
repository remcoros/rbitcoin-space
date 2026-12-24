import { useLocation } from "@solidjs/router";
import { createEffect, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "../../components/test-utils";
import { clearApiCache } from "../../lib/api";
import { fromHex, reversed, toHex } from "../timestamp/hashes";
import DecodePage from "./DecodePage";

let sent: { url: string; method: string | undefined; body: unknown }[];
let services: Record<string, (init?: RequestInit) => Response | Promise<Response>>;

beforeEach(() => {
  clearApiCache();
  sent = [];
  services = {};
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    sent.push({ url, method: init?.method, body: init?.body });
    const handler = services[url];
    return handler ? handler(init) : Response.json({ error: "unexpected" }, { status: 500 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const hex = (s: string): Uint8Array => {
  const b = fromHex(s);
  if (!b) throw new Error(`bad hex: ${s}`);
  return b;
};

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const cs = (n: number): Uint8Array => {
  if (n < 0xfd) return new Uint8Array([n]);
  const b = new Uint8Array(3);
  b[0] = 0xfd;
  new DataView(b.buffer).setUint16(1, n, true);
  return b;
};
const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
};
const u64 = (n: number): Uint8Array => {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, Number(BigInt(n) & 0xffff_ffffn), true);
  dv.setUint32(4, Number((BigInt(n) >> 32n) & 0xffff_ffffn), true);
  return b;
};
const kv = (type: number, keyData: Uint8Array, value: Uint8Array): Uint8Array => {
  const key = cat(cs(type), keyData);
  return cat(cs(key.length), key, cs(value.length), value);
};
const map = (...entries: Uint8Array[]): Uint8Array => cat(...entries, new Uint8Array([0x00]));
const toBase64 = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCodePoint(b);
  return btoa(s);
};

const P2WPKH_1 = hex("0014751e76e8199196d454941c45d1b3a323f1433bd6");
const P2WPKH_2 = hex("0014aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const P2TR = hex("512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
const PREV_TXID = "11".repeat(32);

function makeSamplePsbt(
  opts: { withUtxo?: boolean; finalized?: boolean; inputs?: number } = {},
): Uint8Array {
  const count = opts.inputs ?? 1;
  const vinParts: Uint8Array[] = [];
  const inMaps: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const txidBytes = new Uint8Array(32).fill(0x11);
    txidBytes[0] = i & 0xff;
    txidBytes[1] = (i >> 8) & 0xff;
    vinParts.push(
      count === 1 ? reversed(hex(PREV_TXID)) : txidBytes,
      u32(i),
      cs(0),
      u32(0xffff_fffd),
    );
    const entries: Uint8Array[] = [];
    if (opts.withUtxo !== false) {
      const utxo = cat(u64(100_000), cs(P2TR.length), P2TR);
      entries.push(kv(0x01, new Uint8Array(0), utxo));
    }
    if (opts.finalized) {
      const sig = new Uint8Array(64).fill(0xcd);
      entries.push(kv(0x08, new Uint8Array(0), cat(cs(1), cs(sig.length), sig)));
    }
    inMaps.push(map(...entries));
  }
  const unsigned = cat(
    u32(2),
    cs(count),
    ...vinParts,
    cs(2),
    u64(80_000),
    cs(P2WPKH_1.length),
    P2WPKH_1,
    u64(19_500),
    cs(P2WPKH_2.length),
    P2WPKH_2,
    u32(0),
  );
  return cat(
    hex("70736274ff"),
    map(kv(0x00, new Uint8Array(0), unsigned)),
    ...inMaps,
    map(),
    map(),
  );
}

/** `vi.waitFor` polling every 5 ms, not 50: a decode lands in a few ms, and each wait is a cost. */
const waitFor = <T,>(check: () => T) => vi.waitFor(check, { interval: 5 });

const text = (el: HTMLElement) => (el.textContent ?? "").replaceAll("\u202F", " ");

function submitBox(el: HTMLElement, value: string) {
  const ta = el.querySelector<HTMLTextAreaElement>("textarea");
  const btn = el.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!ta || !btn) throw new Error("missing form");
  ta.value = value;
  ta.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  btn.click();
  flush();
}

/** Mounts the decoder and keeps the router's own location (memory history, not the window's). */
function mountTracked(url = "/decode") {
  const seen = { pathname: "", hash: "", state: undefined as unknown };
  const Tracked = () => {
    const loc = useLocation();
    createEffect(
      () => ({ pathname: loc.pathname, hash: loc.hash, state: loc.state }),
      (now) => {
        Object.assign(seen, now);
      },
    );
    return <DecodePage />;
  };
  const el = mount(() => <Tracked />, url);
  return { el, seen };
}

/** Lets every pending fetch, JSON read and handler run to its end: several task turns. */
async function settle() {
  for (let i = 0; i < 10; i++)
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  flush();
}

/** Picks the chain in the result's network select. */
function pickChain(el: HTMLElement, chain: string) {
  const select = el.querySelector<HTMLSelectElement>(".psbt__net-select");
  if (!select) throw new Error("missing network select");
  select.value = chain;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
}

describe("PSBT decoding on /decode", () => {
  it("decodes Base64 and Hex PSBTs locally with zero network requests, no URL hash, re-encoding addresses for the picked chain", async () => {
    const raw = makeSamplePsbt({ withUtxo: true });
    for (const encoded of [toBase64(raw), toHex(raw)]) {
      sent = [];
      const { el, seen } = mountTracked();
      submitBox(el, encoded);
      await waitFor(() => expect(text(el)).toContain("PSBT v0"));
      expect(sent).toStrictEqual([]);
      expect(seen.hash).toBe("");
      expect(text(el)).toContain("Decoded locally in your browser");
      expect(text(el)).toContain("500 sats");
      expect(text(el)).toContain("bc1qw508d6qe");
      expect(el.querySelector<HTMLSelectElement>(".psbt__net-select")?.value).toBe("mainnet");

      // Picking Regtest re-encodes the addresses locally, still with no requests.
      pickChain(el, "regtest");
      expect(text(el)).toContain("bcrt1qw508d6qe");
      expect(sent).toStrictEqual([]);
    }
  });

  it("never sends damaged or wrapped PSBTs to /app/decode or /app/tx/check (S-2, F-1, F-6, F-15)", async () => {
    const validB64 = toBase64(makeSamplePsbt({ withUtxo: true }));
    const validHex = toHex(makeSamplePsbt({ withUtxo: true }));
    const cases = [
      `"${validB64}"`,
      `${validB64},`,
      `{"psbt": "${validB64}"}`,
      `{"result": "${validB64}", "error": null, "id": 1}`,
      `PSBT ${validB64}`,
      `psbt:${validB64}`,
      `psbt=${validB64}`,
      `bitcoin:?psbt=${validB64}`,
      `<${validB64}>`,
      `\u200B${validB64}`,
      `cHN\u200BidP8BAAoCAAAAAAAAAAAAAA==`,
      `0x${validHex}`,
      `base64:${validB64}`,
      `{"hex":"${validHex}"}`,
      encodeURIComponent(validB64),
      encodeURIComponent(`{"psbt":"${validB64}"}`),
      "70736274ff0",
      "70736274ffZZ",
      "cHNidP8%2BAAA=",
      "cHNidP8=foo",
    ];
    for (const sample of cases) {
      sent = [];
      const el = mount(() => <DecodePage />, "/decode");
      submitBox(el, sample);
      await waitFor(() =>
        expect(
          el.querySelector(".psbt") !== null || el.querySelector(".state--empty") !== null,
        ).toBe(true),
      );
      expect(sent).toStrictEqual([]);
    }
  });

  it("offers opt-in prevout lookup when input UTXO amounts are missing, never fetching automatically", async () => {
    const raw = makeSamplePsbt({ withUtxo: false });
    services["/app/config"] = () =>
      Response.json({ networks: ["mainnet"], version: "0.7.0", broadcast: true });
    services["/api/v1/prevouts"] = () =>
      Response.json([
        {
          prevout: {
            scriptpubkey: toHex(P2TR),
            scriptpubkey_asm: "",
            scriptpubkey_type: "v1_p2tr",
            value: 100_500,
          },
          unconfirmed: false,
        },
      ]);

    const el = mount(() => <DecodePage />, "/decode");
    submitBox(el, toBase64(raw));
    await waitFor(() => expect(text(el)).toContain("Look up missing inputs"));
    expect(sent).toStrictEqual([]);
    expect(text(el)).toContain("Missing input amounts");

    const btn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
      b.textContent?.includes("Look up missing inputs"),
    );
    if (!btn) throw new Error("missing lookup button");
    btn.click();

    await waitFor(() => expect(text(el)).toContain("1 000 sats"));
    const prevoutReq = sent.find((r) => r.url === "/api/v1/prevouts");
    expect(prevoutReq?.method).toBe("POST");
    expect(prevoutReq?.body).toBe(JSON.stringify([{ txid: PREV_TXID, vout: 0 }]));
  });

  it("hands a finalized PSBT to Broadcast on the picked chain only, never another chain (S-4, F-7)", async () => {
    const raw = makeSamplePsbt({ withUtxo: true, finalized: true });
    services["/app/config"] = () =>
      Response.json({
        networks: ["mainnet", "signet", "testnet4"],
        version: "0.7.0",
        broadcast: true,
      });

    const broadcast = (el: HTMLElement) =>
      [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")]
        .find((b) => b.textContent?.includes("Open in Broadcast"))
        ?.click();

    const { el, seen } = mountTracked();
    submitBox(el, toBase64(raw));
    await waitFor(() => expect(text(el)).toContain("Open in Broadcast"));

    // Regtest is not served: refuse, and never fall back to mainnet.
    pickChain(el, "regtest");
    broadcast(el);
    await waitFor(() => expect(text(el)).toContain("This server does not broadcast on Regtest"));
    expect(seen.pathname).toBe("/decode");

    pickChain(el, "signet");
    broadcast(el);
    await waitFor(() => expect(seen.pathname).toBe("/signet/tx/push"));
  });

  it("advances past 100 missing inputs and rotates retry batches past persistent misses (S-10)", async () => {
    const raw = makeSamplePsbt({ withUtxo: false, inputs: 205 });
    const batches: { txid: string; vout: number }[][] = [];
    services["/app/config"] = () =>
      Response.json({ networks: ["mainnet"], version: "0.7.0", broadcast: false });
    services["/api/v1/prevouts"] = (init) => {
      const rawBody = typeof init?.body === "string" ? init.body : "[]";
      const req = JSON.parse(rawBody) as { txid: string; vout: number }[];
      batches.push(req);
      return Response.json(Array.from({ length: req.length }, () => null));
    };

    const el = mount(() => <DecodePage />, "/decode");
    submitBox(el, toBase64(raw));
    await waitFor(() => expect(text(el)).toContain("Look up missing inputs"));

    const lookupBtn = () =>
      [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
        b.textContent?.includes("Look up"),
      );
    const retryBtn = () =>
      [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
        b.textContent?.includes("Retry"),
      );

    // Initial lookup advances through 100 / 100 / 5
    lookupBtn()?.click();
    await waitFor(() => expect(text(el)).toContain("Look up next 100 inputs"));
    lookupBtn()?.click();
    await waitFor(() => expect(text(el)).toContain("Look up next 5 inputs"));
    lookupBtn()?.click();
    await waitFor(() => expect(text(el)).toContain("Found 0 inputs of 5 on Mainnet"));
    expect(batches.map((b) => b.length)).toStrictEqual([100, 100, 5]);

    // Retry clicks rotate through 0..99, then 100..199, then 200..204
    const clickRetry = async (expectedCount: number, expectedNote: string) => {
      const btn = retryBtn();
      if (!btn) throw new Error("missing retry button");
      btn.click();
      flush();
      await waitFor(() => {
        expect(batches).toHaveLength(expectedCount);
        expect(text(el)).toContain(expectedNote);
        expect(retryBtn()?.disabled).toBe(false);
      });
    };

    await clickRetry(4, "Found 0 inputs of 100 on Mainnet");
    expect(batches[3]?.[0]?.vout).toBe(0);
    await clickRetry(5, "Found 0 inputs of 100 on Mainnet");
    expect(batches[4]?.[0]?.vout).toBe(100);
    await clickRetry(6, "Found 0 inputs of 5 on Mainnet");
    expect(batches[5]?.[0]?.vout).toBe(200);
  });

  it("hides the Finalized panel and marks Invalid final data when a fetched prevout contradicts a finalized witness (F-19)", async () => {
    // Finalized with a 64-byte Taproot key-path sig, missing UTXO at parse time
    const raw = makeSamplePsbt({ withUtxo: false, finalized: true });
    services["/app/config"] = () =>
      Response.json({ networks: ["mainnet"], version: "0.7.0", broadcast: true });
    // Node returns P2WPKH prevout -> 1-item witness is INVALID for P2WPKH!
    services["/api/v1/prevouts"] = () =>
      Response.json([
        {
          prevout: {
            scriptpubkey: toHex(P2WPKH_1),
            scriptpubkey_asm: "",
            scriptpubkey_type: "v0_p2wpkh",
            value: 100_000,
          },
          unconfirmed: false,
        },
      ]);

    const el = mount(() => <DecodePage />, "/decode");
    submitBox(el, toBase64(raw));
    await waitFor(() => expect(text(el)).toContain("Finalized transaction"));

    const lookupBtn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
      b.textContent?.includes("Look up missing inputs"),
    );
    lookupBtn?.click();
    await waitFor(() => expect(text(el)).toContain("Invalid final data"));
    expect(text(el)).not.toContain("Open in Broadcast");
  });

  it("holds Broadcast while a prevout lookup is in flight and drops a handoff the lookup overtakes (F-19 race)", async () => {
    const raw = makeSamplePsbt({ withUtxo: false, finalized: true });
    let configCalls = 0;
    let resolveBroadcastConfig!: (res: Response) => void;
    let resolvePrevouts!: (res: Response) => void;
    services["/app/config"] = () => {
      configCalls++;
      return new Promise<Response>((resolve) => {
        resolveBroadcastConfig = resolve;
      });
    };
    services["/api/v1/prevouts"] = () =>
      new Promise<Response>((resolve) => {
        resolvePrevouts = resolve;
      });

    const { el, seen } = mountTracked();
    submitBox(el, toBase64(raw));
    await waitFor(() => expect(text(el)).toContain("Finalized transaction"));

    const button = (label: string) =>
      [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
        b.textContent?.includes(label),
      );

    // Broadcast starts first and waits on the config; the lookup starts while it waits.
    button("Open in Broadcast")?.click();
    await waitFor(() => expect(configCalls).toBe(1));
    button("Look up missing inputs")?.click();
    await waitFor(() => expect(sent.some((r) => r.url === "/api/v1/prevouts")).toBe(true));

    // The config lands while the lookup is still out: the handoff must not go ahead.
    resolveBroadcastConfig(
      Response.json({ networks: ["mainnet"], version: "0.7.0", broadcast: true }),
    );
    await settle();
    expect(seen.pathname).toBe("/decode");

    // A second press while the lookup is out is held, without asking the server.
    button("Open in Broadcast")?.click();
    flush();
    expect(text(el)).toContain("Wait for the input lookup to finish");
    expect(configCalls).toBe(1);

    // The lookup shows the witness spends something else.
    resolvePrevouts(
      Response.json([
        {
          prevout: {
            scriptpubkey: toHex(P2WPKH_1),
            scriptpubkey_asm: "",
            scriptpubkey_type: "v0_p2wpkh",
            value: 100_000,
          },
          unconfirmed: false,
        },
      ]),
    );
    await waitFor(() => expect(text(el)).toContain("Invalid final data"));
    expect(seen.pathname).toBe("/decode");
  });

  it("drops a Broadcast handoff when the lookup invalidates the witness before the config returns", async () => {
    const raw = makeSamplePsbt({ withUtxo: false, finalized: true });
    let resolveConfig!: (res: Response) => void;
    let resolvePrevouts!: (res: Response) => void;
    services["/app/config"] = () =>
      new Promise<Response>((resolve) => {
        resolveConfig = resolve;
      });
    services["/api/v1/prevouts"] = () =>
      new Promise<Response>((resolve) => {
        resolvePrevouts = resolve;
      });
    const { el, seen } = mountTracked();
    submitBox(el, toBase64(raw));
    await waitFor(() => expect(text(el)).toContain("Finalized transaction"));
    const button = (label: string) =>
      [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
        b.textContent?.includes(label),
      );

    button("Open in Broadcast")?.click();
    button("Look up missing inputs")?.click();
    await waitFor(() => expect(sent.some((r) => r.url === "/api/v1/prevouts")).toBe(true));

    // The lookup lands first and shows the witness spends something else.
    resolvePrevouts(
      Response.json([
        {
          prevout: {
            scriptpubkey: toHex(P2WPKH_1),
            scriptpubkey_asm: "",
            scriptpubkey_type: "v0_p2wpkh",
            value: 100_000,
          },
          unconfirmed: false,
        },
      ]),
    );
    await waitFor(() => expect(text(el)).toContain("Invalid final data"));

    // Only then does the config return: the handoff must not go ahead.
    resolveConfig(Response.json({ networks: ["mainnet"], version: "0.7.0", broadcast: true }));
    await settle();
    expect(seen.pathname).toBe("/decode");
  });

  it("decodes a PSBT paste too big for history state in place, never putting it in the state", async () => {
    const { el, seen } = mountTracked();
    const huge = `cHNidP8${"A".repeat(300_000)}`;
    submitBox(el, huge);
    await waitFor(() =>
      expect(el.querySelector(".psbt") ?? el.querySelector(".state--empty")).not.toBeNull(),
    );
    expect(JSON.stringify(seen.state ?? null)).not.toContain("cHNidP");
    expect(seen.hash).toBe("");
    expect(sent).toStrictEqual([]);
  });

  it("follows a privacy finding's link to its input card", async () => {
    const { el } = mountTracked();
    submitBox(el, toBase64(makeSamplePsbt({ withUtxo: true, inputs: 3 })));
    await waitFor(() => expect(el.querySelector(".pv-ref")).not.toBeNull());
    const link = [...el.querySelectorAll<HTMLAnchorElement>(".pv-ref")].find(
      (a) => a.getAttribute("href") === "#flow-in-2",
    );
    if (!link) throw new Error("missing link to input 2");
    link.click();
    await waitFor(() => expect(document.activeElement?.id).toBe("flow-in-2"));
  });

  it("extracts a finalized PSBT locally and checks broadcast config only on click", async () => {
    const raw = makeSamplePsbt({ withUtxo: true, finalized: true });
    services["/app/config"] = () =>
      Response.json({ networks: ["mainnet"], version: "0.7.0", broadcast: false });

    const el = mount(() => <DecodePage />, "/decode");
    submitBox(el, toBase64(raw));
    await waitFor(() => expect(text(el)).toContain("Finalized transaction"));
    expect(sent).toStrictEqual([]);
    expect(text(el)).toContain("Open in Broadcast");

    const btn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
      b.textContent?.includes("Open in Broadcast"),
    );
    if (!btn) throw new Error("missing broadcast button");
    btn.click();
    await waitFor(() => expect(text(el)).toContain("broadcasting disabled"));
  });

  it("loads a binary .psbt file locally without sending any requests", async () => {
    const raw = makeSamplePsbt({ withUtxo: true });
    const el = mount(() => <DecodePage />, "/decode");
    flush();
    const input = el.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("missing file input");
    const file = new File([new Uint8Array(raw)], "spend.psbt", {
      type: "application/octet-stream",
    });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));

    await waitFor(() => expect(text(el)).toContain("spend.psbt"));
    expect(text(el)).toContain("PSBT v0");
    expect(sent).toStrictEqual([]);
  });
});
