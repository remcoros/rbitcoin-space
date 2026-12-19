import { describe, expect, it } from "vitest";
import { tabs } from "./Header";

const labels = (...args: Parameters<typeof tabs>) => tabs(...args).map((t) => t.label);

describe("tabs", () => {
  it("offers Nodes only on networks publishing peer observations", () => {
    expect(labels("signet", [], {}, ["signet"])).toContain("Nodes");
    expect(labels("mainnet", [], {}, ["signet"])).not.toContain("Nodes");
  });

  it("opens the public network's count where the server keeps one, and its own node elsewhere", () => {
    const nodes = (...args: Parameters<typeof tabs>) =>
      tabs(...args)
        .filter((t) => t.label === "Nodes")
        .map((t) => t.href);
    expect(nodes("signet", [], {}, ["signet"], ["signet"])).toStrictEqual(["/nodes/public"]);
    expect(nodes("signet", [], {}, [], ["signet"])).toStrictEqual(["/nodes/public"]);
    expect(nodes("signet", [], {}, ["signet"], ["mainnet"])).toStrictEqual(["/nodes"]);
    expect(nodes("mainnet", [], {}, ["signet"], ["signet"])).toStrictEqual([]);
  });

  it("marks Nodes on the local node's pages and on the public network's", () => {
    for (const tab of tabs("signet", [], {}, ["signet"], ["signet"]).filter(
      (t) => t.label === "Nodes",
    )) {
      expect(["/nodes", "/nodes/public", "/blocks"].map((p) => tab.match(p))).toStrictEqual([
        true,
        true,
        false,
      ]);
    }
  });

  it("offers Lightning only on the networks the server has it on", () => {
    expect(labels("testnet4", ["mainnet", "signet"], {})).toStrictEqual([
      "Blocks",
      "Mempool",
      "Mining",
    ]);
    expect(labels("signet", ["mainnet", "signet"], {})).toContain("Lightning");
  });

  it("offers neither Lightning nor Ark before the server answers", () => {
    expect(labels("mainnet", undefined, undefined)).toStrictEqual(["Blocks", "Mempool", "Mining"]);
  });

  it("offers Ark only where the network has an implementation", () => {
    expect(labels("signet", [], { signet: ["bark"] })).toStrictEqual([
      "Blocks",
      "Mempool",
      "Mining",
      "Ark",
    ]);
    expect(labels("signet", [], { signet: [], mainnet: ["bark"] })).not.toContain("Ark");
  });
});
