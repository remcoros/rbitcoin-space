// The VTXO lookup asks each implementation the network has, here Bark, and says what it found.
import { createRouter, memoryHistory } from "@solidjs/router";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "../../components/test-utils";
import { clearApiCache } from "../../lib/api";
import LookupPage from "./LookupPage";

const TXID = "ab".repeat(32);
let asked: string[] = [];
/** The address of the page `open` made last, to move it to another VTXO. */
let history: ReturnType<typeof memoryHistory>;
const disposers: (() => void)[] = [];

/** The page at `path`, under its own route, so it reads the id from the address. */
function open(path: string): HTMLElement {
  history = memoryHistory(path);
  const Router = createRouter({
    routes: [{ path: "/ark/vtxo/:id", component: LookupPage }],
    history,
  });
  const el = document.createElement("div");
  document.body.append(el);
  disposers.push(render(() => <Router>{(page) => page.children}</Router>, el));
  return el;
}

beforeEach(() => {
  clearApiCache();
  asked = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/app/config")) {
      return Response.json({ networks: ["mainnet"], version: "0", ark: { mainnet: ["bark"] } });
    }
    asked.push(url);
    return Response.json({ error: "not found" }, { status: 404 });
  });
});
afterEach(() => {
  for (const d of disposers.splice(0)) d();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("the VTXO lookup", () => {
  it("asks Bark for the VTXO and says when it does not know it", async () => {
    const el = open(`/ark/vtxo/${TXID}:1`);
    await waitFor(() => expect(asked).toStrictEqual([`/app/ark/bark/vtxo/${TXID}:1`]));
    await waitFor(() => expect(el.textContent).toContain("Not found on Bark"));
    expect(el.querySelector(".ark-lookup__id")?.textContent).toBe(`${TXID}:1`);
  });

  it("never shows the last VTXO's answer under the next one's ID while it is asked about", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/app/config")) {
        return Response.json({ networks: ["mainnet"], version: "0", ark: { mainnet: ["bark"] } });
      }
      asked.push(url);
      if (url.endsWith(`${TXID}:2`)) await held;
      return Response.json({ error: "not found" }, { status: 404 });
    });
    const el = open(`/ark/vtxo/${TXID}:1`);
    await waitFor(() => expect(el.textContent).toContain("Not found on Bark"));
    history.set({ value: `/ark/vtxo/${TXID}:2` });
    await waitFor(() => expect(asked).toContain(`/app/ark/bark/vtxo/${TXID}:2`));
    // The ID is the new one, and the old answer is gone: the page is asking.
    expect(el.querySelector(".ark-lookup__id")?.textContent).toBe(`${TXID}:2`);
    expect(el.textContent).not.toContain("Not found on Bark");
    expect(el.textContent).toContain("Asking Bark");
    release();
    await waitFor(() => expect(el.textContent).toContain("Not found on Bark"));
  });
});
