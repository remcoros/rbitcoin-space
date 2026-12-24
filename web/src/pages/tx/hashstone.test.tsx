// Shrincsnet's spends read from recorded transactions (fixtures/hashstone): which keys signed, and
// what the cards and the inspector say of them.
import { createSignal, flush } from "solid-js";
import { describe, expect, it } from "vitest";
import { expectSameNodes, mount } from "../../components/test-utils";
import type { Transaction, Vin } from "../../lib/esplora";
import type { Network } from "../../lib/network";
import { Flow } from "./Flow";
import { leafOf, scriptName } from "./hashstone";
import { Inspector } from "./Inspector";

const [txs = []] = Object.values(
  import.meta.glob<Transaction[]>("../../../../fixtures/hashstone/shrincsnet.json", {
    eager: true,
    import: "default",
  }),
);
const tx = (start: string): Transaction => {
  const found = txs.find((t) => t.txid.startsWith(start));
  if (!found) throw new Error(`no transaction ${start}`);
  return found;
};
const input = (start: string, index = 0): Vin => {
  const vin = tx(start).vin?.[index];
  if (!vin) throw new Error(`no input ${index}`);
  return vin;
};
const S = "SHRINCS";
const P = "P-521";
const K = "secp256k1";

/** "SHRINCS 999, P-521 –" and how many have to sign, or null when no key is named. */
function read(vin: Vin, network: Network = "shrincsnet") {
  const leaf = leafOf(vin, network);
  if (!leaf || leaf.keys.length === 0) return null;
  return [leaf.keys.map((k) => `${k.kind} ${k.size > 0 ? k.size : "–"}`).join(", "), leaf.need];
}

const key = (bytes: number) => bytes.toString(16).padStart(2, "0") + "ab".repeat(bytes);
const P2MR = `5220${"cd".repeat(32)}`;
const P2TR = `5120${"cd".repeat(32)}`;
/** An input that spends `spent` through a leaf holding `script`, its signatures `sizes` long. */
const spend = (script: string, sizes: number[], control = "c3", spent = P2MR): Vin => ({
  ...input("7d996f92"),
  prevout: { scriptpubkey: spent, scriptpubkey_asm: "", scriptpubkey_type: "unknown", value: 1 },
  witness: [...sizes.map((n) => "11".repeat(n)), script, control],
});

describe("leafOf", () => {
  it.each([
    ["all three kinds, all needed", "b4af713a", 0, [`${P} 132, ${K} 64, ${S} 999`, 3]],
    ["one P-521 key", "b4af713a", 1, [`${P} 132`, 1]],
    ["one SHRINCS key", "b4af713a", 2, [`${S} 1015`, 1]],
    ["one P-521 key in Taproot", "b4af713a", 3, [`${P} 132`, 1]],
    ["2 of 3, a key left out", "8ec22fab", 0, [`${P} 132, ${S} 725, ${K} –`, 2]],
    ["checks in a row, stateless SHRINCS", "bccae7e7", 0, [`${K} 64, ${P} 132, ${S} 5777`, 3]],
    ["a label dropped first", "7d996f92", 0, [`${K} 64`, 1]],
    ["a time lock first", "7f88f91a", 0, [`${S} 1447`, 1]],
    ["a hash lock first", "3f819a7b", 0, [`${K} 64, ${P} 132, ${S} –`, 2]],
    ["P2WPKH, which has none of this", "383edaa1", 0, null],
  ])("reads %s", (_, start, index, want) => {
    expect(read(input(start, index))).toStrictEqual(want);
  });

  it("says what each witness item is", () => {
    const items = (vin: Vin) =>
      vin.witness?.map((_, i) => leafOf(vin, "shrincsnet")?.items[i] ?? null);
    expect(items(input("3f819a7b"))).toStrictEqual([
      `${S}, no signature`,
      `${P} signature`,
      `${K} signature`,
      "preimage",
      "script",
      "control block",
    ]);
    const vin = spend(`${key(48)}ac`, [600]);
    vin.witness?.push(`50${"00".repeat(4)}`);
    expect(items(vin)).toStrictEqual([`${S} signature`, "script", "control block", "annex"]);
    // A script it cannot follow still has its place.
    expect(items(spend(`63${key(48)}ac68`, [600, 1]))).toStrictEqual([
      null,
      null,
      "script",
      "control block",
    ]);
  });

  it("applies to Shrincsnet alone, and there to leaf version 0xc2 alone", () => {
    for (const network of ["mainnet", "signet", "testnet4", "testnet5", "regtest"] as const) {
      expect(leafOf(input("b4af713a"), network)).toBeNull();
      expect(scriptName(P2MR, network)).toBe("Witness v2");
    }
    expect(scriptName(P2MR, "shrincsnet")).toBe("P2MR");
    expect(scriptName(`5210${"cd".repeat(16)}`, "shrincsnet")).toBe("Witness v2");
    const script = `${key(48)}ac`;
    const internal = "ef".repeat(32);
    expect(read(spend(script, [600], `c2${internal}`, P2TR))).toStrictEqual([`${S} 600`, 1]);
    expect(leafOf(spend(script, [600], `c0${internal}`, P2TR), "shrincsnet")).toBeNull();
    expect(leafOf(spend(script, [600], "c1"), "shrincsnet")).toBeNull();
    // Taproot takes either parity bit; P2MR wants it set.
    expect(read(spend(script, [600], `c3${internal}`, P2TR))).toStrictEqual([`${S} 600`, 1]);
    expect(leafOf(spend(script, [600], "c2"), "shrincsnet")).toBeNull();
    // A control block of the other type's length, and a Taproot key-path spend.
    expect(leafOf(spend(script, [600], "c3", P2TR), "shrincsnet")).toBeNull();
    expect(
      leafOf({ ...spend(script, [], "", P2TR), witness: ["11".repeat(64)] }, "shrincsnet"),
    ).toBeNull();
    expect(leafOf({ ...spend(script, [600]), prevout: null }, "shrincsnet")).toBeNull();
  });

  it.each([
    [
      "a threshold over some of the keys",
      `${key(32)}ad${key(48)}ac${key(66)}ba519c`,
      [0, 600, 64],
      null,
    ],
    ["a sum any one key makes true", `${key(48)}ac${key(66)}ba`, [132, 0], null],
    ["a sum that starts from zero", `00${key(48)}ba${key(66)}ba52a2`, [132, 600], 2],
  ])("does not overstate %s", (_, script, sizes, need) => {
    const leaf = leafOf(spend(script, sizes), "shrincsnet");
    expect(leaf?.keys.length).toBeGreaterThan(1);
    expect(leaf?.need).toBe(need);
  });

  it.each([
    ["a branch", `63${key(48)}ac67${key(66)}ac68`, [600, 1]],
    ["a dropped threshold", `${key(32)}ac${key(48)}ba529c7551`, [0, 0]],
    ["an inverted threshold", `${key(32)}ac${key(48)}ba52a2008851`, [600, 0]],
    ["a threshold of none", `${key(32)}ac${key(48)}ba009c`, [0, 0]],
    ["a threshold past its keys", `${key(32)}ac${key(48)}ba539c`, [0, 0]],
    ["a dropped outcome", `${key(48)}ac75${key(66)}ac`, [132, 600]],
    ["a key of no known kind", `${key(33)}ac`, [64]],
    ["a key from the witness", "ac", [600, 48]],
    ["a signature the script pushes", `${key(64)}${key(32)}ac`, []],
    ["too few items", `${key(48)}ad${key(66)}ac`, [132]],
    ["a push past the end", "30abab", [600]],
    ["no key at all", "51", []],
    ["not hex", "zz", [600]],
    [
      "a script past the bound",
      `${`${key(48)}ad`.repeat(300)}51`,
      Array.from({ length: 300 }, () => 1),
    ],
  ])("names no key in %s", (_, script, sizes) => {
    expect(read(spend(script, sizes))).toBeNull();
  });
});

describe("on the page", () => {
  function show(start: string, url: string, pasted = false) {
    const t = tx(start);
    const el = mount(
      () => (
        <div>
          <Flow tx={t} outspends={() => []} selected={null} onSelect={() => {}} pasted={pasted} />
          <Inspector
            tx={t}
            selected={{ side: "in", index: 0 }}
            outspends={() => []}
            onClose={() => {}}
            ref={() => {}}
            pasted={pasted}
          />
        </div>
      ),
      url,
    );
    flush();
    const all = (selector: string) =>
      [...el.querySelectorAll(selector)].map((e) => e.textContent.trim());
    return {
      chips: [...el.querySelectorAll("[id^=flow-in-]")].map((card) =>
        [...card.querySelectorAll(".tx-key")].map((e) => e.textContent),
      ),
      meta: all("[id^=flow-in-] .tx-flow__meta"),
      out: all("[id^=flow-out-] .tx-flow__meta"),
      caption: all(".tx-signers caption"),
      rows: all(".tx-signers tbody tr"),
      items: all(".tx-witness .tx-code__label"),
      labels: all(".tx-code__label"),
      text: el.textContent,
    };
  }

  it("Shrincsnet: a chip for each kind that signed, and the keys in the inspector", () => {
    const v = show("8ec22fab", "/shrincsnet/tx/x");
    expect(v.meta[0]).toContain("P2MR, 2 of 3");
    expect(v.chips).toStrictEqual([[P, S]]);
    expect(v.out[0]).toContain("P2MR");
    expect(v.caption).toStrictEqual(["Signatures, 2 of 3 needed"]);
    expect(v.rows).toStrictEqual([
      `${P}Elliptic curve, 521 bitsYes132`,
      `${S}Hash-based, post-quantumYes725`,
      `${K}Elliptic curve, Bitcoin's usual keysNot used–`,
    ]);
    expect(v.items).toStrictEqual([
      `Item 0, ${K}, no signature`,
      `Item 1, ${S} signature`,
      `Item 2, ${P} signature`,
      "Item 3, script",
      "Item 4, control block",
    ]);
    expect(v.labels).toContain("Tapscript, assembly");
    expect(v.text).toContain("Pay to Merkle root (witness v2)");
    expect(show("b4af713a", "/shrincsnet/tx/x").chips).toStrictEqual([[P, K, S], [P], [S], [P]]);
  });

  it("keeps the table's rows when an answer comes again the same, and follows one that changed", () => {
    const [t, setT] = createSignal(tx("8ec22fab"));
    const el = mount(
      () => (
        <Inspector
          tx={t()}
          selected={{ side: "in", index: 0 }}
          outspends={() => []}
          onClose={() => {}}
          ref={() => {}}
        />
      ),
      "/shrincsnet/tx/x",
    );
    flush();
    const rows = () => [...el.querySelectorAll(".tx-signers tbody tr")];
    const before = rows();
    expect(before).toHaveLength(3);
    setT(structuredClone(tx("8ec22fab")));
    flush();
    expectSameNodes(rows(), before);
    const changed = structuredClone(tx("8ec22fab"));
    const witness = changed.vin?.[0]?.witness ?? [];
    witness[1] = "11".repeat(600);
    setT(changed);
    flush();
    expect(rows()[1]?.textContent).toContain("Yes600");
  });

  it("a pasted transaction: its signatures are unchecked, so nobody is said to have signed", () => {
    const v = show("8ec22fab", "/shrincsnet/push", true);
    expect(v.meta[0]).toContain("P2MR");
    expect(v.chips).toStrictEqual([[]]);
    expect(v.caption).toStrictEqual([]);
    expect(v.text).not.toMatch(/signed|SHRINCS|2 of 3/);
  });

  it("anywhere else: the same bytes are only witness v2", () => {
    const v = show("8ec22fab", "/signet/tx/x");
    expect(v.meta[0]).toContain("Witness v2");
    expect(v.chips).toStrictEqual([[]]);
    expect(v.caption).toStrictEqual([]);
    expect(v.items).toStrictEqual([0, 1, 2, 3, 4].map((i) => `Item ${i}`));
    expect(v.text).not.toMatch(/P2MR|SHRINCS|P-521|Merkle/);
  });

  it("Shrincsnet's ordinary inputs look as they do elsewhere", () => {
    // Its third output pays P2MR: that name is all that differs.
    const [here, there] = ["/shrincsnet/tx/x", "/signet/tx/x"].map((url) => show("383edaa1", url));
    expect(here?.meta[0]).toContain("P2WPKH");
    expect(JSON.stringify(here)).toBe(JSON.stringify(there).replaceAll("Witness v2", "P2MR"));
  });
});
