// Every page in each state worth sweeping, with what it needs stubbed: the list the rule sweeps
// (fonts, targets, a11y) walk. `src/sweeps.test.ts` holds it to the route table.
import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import {
  ARKADE_ADDRESS,
  ARKADE_ID,
  arkadeKnowsBarks,
  HEX,
  ID,
  withArkade,
  withArkadeAddress,
  withBark,
  withBarkHex,
  withBoth,
} from "./ark-answers";
import { withInvoice } from "./decode-answers";
import { FAUCET, withFaucet, visitor, RECEIPT } from "./faucet-answers";
import { chain, expect, stubRetargets } from "./fixtures";
import { KEPT, LARGE, stubLarge } from "./large-address";
import { ACINQ, mainnet, penalties, recorded, serve } from "./lightning-answers";
import { serveScore } from "./score-answers";

/** The keys of BIP352's first test vector as a test network silent payments address. */
export const SILENT_PAYMENT =
  "tsp1qqgste7k9hx0qftg6qmwlkqtwuy6cycyavzmzj85c6qdfhjdpdjtdgqjuexzk6murw56suy3e0rd2cgqvycxttddwsvgxe2usfpxumr70xc3wk4yh";

/** The recorded feed made 22 h 15 min to 23 h old, so its rows read their longest ("22 h 44 min ago"). */
function agedFeed(): unknown {
  const feed = recorded("feed") as { events: { time: number }[] };
  const shift =
    Math.floor(Date.now() / 1000) - 80_100 - Math.max(...feed.events.map((e) => e.time));
  for (const e of feed.events) e.time += shift;
  return feed;
}

/** Lightning on regtest from mainnet's recorded answers (as in lightning.e2e.ts). */
const lightning = (page: Page) =>
  serve(page, { ...mainnet(), feed: agedFeed(), penalties: penalties(3) });

/** No replacements recorded. */
async function noReplacements(page: Page) {
  await page.route(/\/regtest\/api\/v1\/(fullrbf\/)?replacements$/, (route) =>
    route.fulfill({ json: [] }),
  );
}

/** Mainnet's replacement stories (as rbf.e2e.ts draws them): regtest has none this long. */
async function replacements(page: Page) {
  const { all } = JSON.parse(
    readFileSync(new URL("../../fixtures/api-v1/replacements.json", import.meta.url), "utf8"),
  ) as { all: unknown };
  await page.route(/\/regtest\/api\/v1\/replacements$/, (route) => route.fulfill({ json: all }));
}

export async function stubAddressBook(page: Page) {
  const time = Math.floor(Date.now() / 900_000) * 900;
  const point = {
    time,
    ipv4: 10542,
    ipv6: 3200,
    connected: 16,
    versions: {
      software: { "Bitcoin Core 30.1": 15, "Bitcoin Knots 29.2": 6, Unknown: 2 },
      protocol: { "70016": 22, "70015": 1 },
    },
    coverage: {
      observers: 3,
      reporting: 2,
      known: 17400,
      matched: 21,
      reached_v4: 18,
      reached_v6: 5,
      shared: 3,
    },
  };
  await page.route("**/regtest/app/nodes?*", (route) =>
    route.fulfill({ status: 503, json: { error: "peer observations unavailable" } }),
  );
  await page.route("**/regtest/app/nodes/address-book?*", (route) =>
    route.fulfill({
      json: {
        from: time - 95 * 900,
        expected: 96,
        interval: 900,
        points: [{ ...point, time: time - 900, ipv4: 10540 }, point],
        day_ago: { ...point, time: time - 86400, ipv4: 10200 },
        week_ago: null,
      },
    }),
  );
}

export async function stubGeography(page: Page) {
  await page.route("**/regtest/app/nodes?*", (route) =>
    route.fulfill({ json: { summary: { observation: {} }, page: 1, pages: 1, peers: [] } }),
  );
  const time = Math.floor(Date.now() / 900_000) * 900;
  const at = { time, edition: "2026-12", observers: 3, reporting: 2 };
  const counts = {
    countries: { US: 12, DE: 6, GB: 4, CA: 3, SG: 3, IN: 2, FR: 1 },
    unknown_country: 1,
    networks: [{ asn: 64496, organization: "Example", count: 32 }],
    other_networks: 0,
    unknown_network: 0,
  };
  const values = { total: 32, top_five_countries: 28, top_five_networks: 32 };
  const point = { ...at, known: values, reached: values };
  await page.route("**/regtest/app/nodes/geography?*", (route) =>
    route.fulfill({
      json: {
        from: time - 95 * 900,
        as_of: time,
        expected: 96,
        interval: 900,
        latest: { ...at, known: counts, reached: counts },
        day_ago: null,
        week_ago: null,
        points: [{ ...point, time: time - 900 }, point],
      },
    }),
  );
}

/** A public network report of three rounds: IPv6 dialled in the first alone, the second cut off. */
export async function stubPublic(page: Page) {
  const interval = 21_600;
  const started = Math.floor(Date.now() / 1000) - 3600;
  const none = {
    unreachable: 0,
    connect_timeout: 0,
    closed: 0,
    silent: 0,
    wrong_network: 0,
    malformed: 0,
    local: 0,
  };
  const idle = { measured: false, tried: 0, reached: 0, unfinished: 0, failed: none };
  const round = { seconds: 2912, complete: true, reached: 8412, v2: 6124, onion: null };
  // Both node pages listed as on, so the switch between them is drawn and swept too.
  await page.route(/\/app\/config$/, async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as Record<string, unknown>;
    await route.fulfill({
      response,
      json: { ...config, nodes: ["regtest"], crawl: ["regtest"] },
    });
  });
  await page.route("**/regtest/app/nodes/public", (route) =>
    route.fulfill({
      json: {
        interval,
        latest: {
          ...round,
          started,
          truncated: false,
          families: {
            ipv4: {
              measured: true,
              known: 54_491,
              tried: 54_491,
              reached: 8412,
              unfinished: 0,
              failed: { ...none, connect_timeout: 42_302, unreachable: 3120, closed: 657 },
            },
            ipv6: { ...idle, known: 21_034 },
            onion: { ...idle, known: 14_192 },
          },
          versions: {
            software: {
              "Bitcoin Core 31.1.0": 5210,
              "Bitcoin Knots 29.2.0": 1616,
              "btcd 0.25.0": 159,
              "Remaining versions": 1427,
            },
            protocol: { "70016": 8412 },
          },
          geography: {
            edition: "2026-12",
            reached: {
              countries: { US: 2308, DE: 1620, FR: 548, FI: 512, CA: 410, GB: 380 },
              unknown_country: 2634,
              networks: [{ asn: 64496, organization: "Example", count: 8412 }],
              other_networks: 0,
              unknown_network: 0,
            },
          },
        },
        rounds: [
          { ...round, started: started - 2 * interval, reached: 10_150, ipv4: 8190, ipv6: 1960 },
          {
            ...round,
            started: started - interval,
            seconds: 7200,
            complete: false,
            reached: 5020,
            v2: 3650,
            ipv4: 5020,
            ipv6: null,
          },
          { ...round, started, ipv4: 8412, ipv6: null },
        ],
      },
    }),
  );
}

const table = (page: Page) => page.getByRole("table").first();
const outputs = (page: Page) => page.getByRole("list", { name: "Outputs" });
const balance = (page: Page) => page.getByRole("button", { name: /^Copy the exact balance/ });
const playExit = (page: Page) => page.getByRole("button", { name: "Play exit" });

/** The rule sweeps that walk `PAGES`; `walk` is the keyboard walk, which a phone's run leaves out. */
export type Sweep = "fonts" | "targets" | "a11y" | "walk" | "largeText";

export interface SweptPage {
  /** Unique: a fragment the page never reads tells two states of one path apart. */
  path: string;
  stub?: (page: Page) => Promise<void>;
  /** What the page shows once it has its data, where its heading comes first. */
  ready?: (page: Page) => Locator;
  /** Faults a sweep finds here and nobody has fixed yet: each in words, as a pattern of its report. */
  faults?: Partial<Record<Sweep, Readonly<Record<string, RegExp>>>>;
}

/**
 * Holds what a sweep found on a page to the faults its entry names: each is still found, so a
 * fixed one is taken out, and nothing else is.
 */
export function expectFaults(found: readonly string[], { faults }: SweptPage, sweep: Sweep) {
  const known = Object.entries(faults?.[sweep] ?? {});
  expect
    .soft(
      found.filter((f) => !known.some(([, k]) => k.test(f))),
      `${sweep}: what it found`,
    )
    .toStrictEqual([]);
  expect
    .soft(
      known.filter(([, k]) => !found.some((f) => k.test(f))).map(([what]) => what),
      `${sweep}: faults in e2e/pages.ts it no longer finds, to take out`,
    )
    .toStrictEqual([]);
}

/** Every page, each with what it needs stubbed. */
export const PAGES: SweptPage[] = [
  {
    path: "/regtest/",
    ready: (p) => p.getByRole("list", { name: "Mined blocks, newest first" }).getByRole("link"),
  },
  // The wall screen: no header or footer, the strip fitted to the stage.
  {
    path: "/regtest/tv",
    ready: (p) => p.getByRole("region", { name: "Since the last block" }).getByText(/^Block /),
  },
  { path: "/regtest/blocks", ready: (p) => p.getByRole("cell") },
  {
    path: `/regtest/block/${chain.blocks[106]}`,
    ready: (p) => p.getByRole("img", { name: /Map of the block/ }),
  },
  {
    path: "/regtest/block/next",
    ready: (p) => p.getByRole("heading", { level: 1, name: "Next block" }),
  },
  { path: `/regtest/tx/${chain.txs.script_types}`, ready: outputs },
  { path: `/regtest/tx/${chain.txs.cpfp_child}`, ready: outputs },
  // Waiting for a transaction: the decoder hands one over in the history entry, never the URL.
  { path: "/regtest/tx/push" },
  {
    path: FAUCET,
    stub: (page) => withFaucet(page),
    ready: (p) => p.getByRole("button", { name: "Sign in with GitHub" }),
  },
  {
    path: `${FAUCET}#receipts`,
    stub: async (page) => {
      const account = visitor("github");
      account.status.repeat_days = 7;
      account.status.receipts = [RECEIPT];
      await withFaucet(page, account);
    },
    ready: (p) => p.getByLabel("Testnet5 receive address"),
  },
  // Two payments pending, one of them a CPFP child.
  { path: `/regtest/address/${chain.addresses.p2wpkh}`, ready: balance },
  // As of a block, with its band (docs/FRONTEND.md "An address as of a block"), in the longest form.
  { path: `/regtest/address/${chain.addresses.p2tr}?at=106`, ready: balance },
  // Above the node's cap, refused its totals (a stand-in 503), as the node does.
  {
    path: `/regtest/address/${LARGE}`,
    stub: (page) => stubLarge(page),
    ready: (p) => p.getByRole("table", { name: /^Unconfirmed transactions/ }).getByRole("link"),
  },
  // Kept by the server's ledger, and being added up (docs/API.md, "Very large addresses").
  {
    path: `/regtest/address/${LARGE}?ledger=kept`,
    stub: (page) => stubLarge(page, { ledger: () => KEPT }),
    ready: (p) =>
      p.getByRole("table", { name: /^Newest confirmed transactions/ }).getByRole("link"),
  },
  {
    path: `/regtest/address/${LARGE}?ledger=adding`,
    stub: (page) => stubLarge(page, { ledger: () => ({ state: "seeding", seconds: 95 }) }),
    ready: (p) => p.getByRole("region", { name: "Adding up this address for the first time" }),
  },
  // Read in the browser: nothing to stub.
  { path: `/regtest/address/${SILENT_PAYMENT}` },
  // Regtest never retargets, so its past adjustments are mainnet's.
  { path: "/regtest/mining", stub: stubRetargets, ready: table },
  { path: "/regtest/mining/pool/unknown", ready: table },
  { path: "/regtest/mempool", ready: (p) => p.getByRole("slider") },
  {
    path: "/regtest/nodes",
    stub: async (page) => {
      const time = Math.floor(Date.now() / 1000);
      await page.route("**/regtest/app/nodes?*", (route) =>
        route.fulfill({
          json: {
            page: 1,
            pages: 1,
            summary: {
              time,
              total: 1,
              v2: 1,
              ages: [0, 0, 0, 0, 0, 1],
              clients: { "Bitcoin Knots": 1 },
              versions: { "Bitcoin Knots 29.1.0": 1 },
              networks: { IPv6: 1 },
              history: [
                { time: time - 300, inbound: 1, outbound: 1 },
                { time, inbound: 0, outbound: 1 },
              ],
            },
            peers: [
              {
                network: "IPv6",
                client: "Bitcoin Knots",
                release: "29.1.0",
                inbound: false,
                transport: "v2",
                minutes: 2879,
              },
            ],
          },
        }),
      );
    },
    ready: (p) => p.getByRole("slider"),
  },
  {
    path: "/regtest/nodes?view=network",
    stub: async (page) => {
      const time = Math.floor(Date.now() / 1000);
      const day = 86_400;
      const today = time - (time % day);
      const observation = {
        first: time,
        hours: Array.from({ length: 24 }, (_, i) =>
          Number(i === Math.floor((time - today) / 3600)),
        ),
        recovery: true,
        ipv4: 12,
        ipv6: 4,
        clients: { "Bitcoin Core": 16 },
        days: [4, 3, 2].map((n) => ({ start: today - n * day, ipv4: 1250 + n, ipv6: 320 })),
        partial_days: [{ start: today - day, ipv4: 1182, ipv6: 287, minutes: 1439 }],
      };
      await page.route("**/regtest/app/nodes?*", (route) =>
        route.fulfill({ json: { summary: { time, observation }, page: 1, pages: 1, peers: [] } }),
      );
    },
    ready: (p) => p.getByRole("slider"),
  },
  {
    path: "/regtest/nodes?view=geography",
    stub: stubGeography,
    ready: (p) => p.getByRole("slider"),
  },
  {
    path: "/regtest/nodes?view=coverage",
    stub: stubAddressBook,
    ready: (p) => p.locator(".adoption").getByRole("slider"),
  },
  {
    path: "/regtest/nodes?view=address-book",
    stub: stubAddressBook,
    ready: (p) => p.getByRole("slider"),
  },
  // Regtest has no observer, so the public network's rounds are stubbed.
  { path: "/regtest/nodes/public", stub: stubPublic, ready: (p) => p.getByRole("slider") },
  {
    path: "/regtest/nodes/public?view=geography",
    stub: stubPublic,
    ready: (p) => p.getByRole("combobox", { name: "Country on map" }),
  },
  {
    path: "/regtest/nodes/public?view=versions",
    stub: stubPublic,
    ready: (p) => p.getByRole("group", { name: "Version type" }),
  },
  {
    path: "/regtest/nodes/public?view=transport",
    stub: stubPublic,
    ready: (p) => p.getByRole("slider"),
  },
  { path: "/regtest/nodes/public?view=coverage", stub: stubPublic, ready: table },
  // Regtest's own answer, then mainnet's recorded week: every level with its share and meter.
  { path: "/regtest/fees/score" },
  {
    path: "/regtest/fees/score?window=1w",
    stub: serveScore,
    ready: (p) => p.getByRole("heading", { level: 3, name: "No rush" }),
  },
  // Empty, whichever test replaced a transaction first: its "none yet" once lay over the next part.
  { path: "/regtest/rbf", stub: noReplacements },
  { path: "/regtest/rbf#mainnet", stub: replacements, ready: table },
  { path: "/regtest/lightning", stub: lightning, ready: (p) => p.getByRole("slider") },
  { path: "/regtest/lightning/rankings", stub: lightning, ready: table },
  {
    path: `/regtest/lightning/node/${ACINQ}`,
    stub: lightning,
    ready: (p) => p.getByRole("heading", { name: "At a glance" }),
  },
  {
    path: `/regtest/lightning/node/${ACINQ}?view=closed`,
    stub: lightning,
    ready: (p) => p.getByRole("heading", { name: "With whom" }),
  },
  { path: "/regtest/lightning/channel/811984x2037x0", stub: lightning, ready: table },
  {
    path: "/regtest/lightning/search?q=acinq",
    stub: lightning,
    ready: (p) => p.getByRole("link", { name: "ACINQ" }),
  },
  {
    path: "/regtest/lightning/penalties",
    stub: lightning,
    ready: (p) => p.getByRole("region", { name: "Revoked states swept" }).getByRole("link"),
  },
  {
    path: "/regtest/ark",
    stub: withBoth,
    ready: (p) => p.getByRole("textbox", { name: "VTXO or Ark address" }),
  },
  // The lookup with an outpoint both implementations know (which should not happen): its one state
  // with controls of its own, and one with no 404 from a stub, which the sweeps count as an error.
  {
    path: `/regtest/ark/vtxo/${ID}`,
    stub: async (page) => {
      await withBoth(page);
      await arkadeKnowsBarks(page);
    },
    ready: (p) => p.getByRole("link", { name: "Arkade", exact: true }),
  },
  { path: `/regtest/ark/bark/vtxo/${ID}`, stub: (page) => withBark(page, true), ready: playExit },
  { path: `/regtest/ark/bark/hex#${HEX}`, stub: withBarkHex, ready: playExit },
  // Signet's real VTXO as it is (swept), then as if today: unspent, not settled, a 128-VTXO tree.
  {
    path: `/regtest/ark/arkade/vtxo/${ARKADE_ID}`,
    stub: (page) => withArkade(page),
    ready: playExit,
  },
  {
    path: `/regtest/ark/arkade/vtxo/${ARKADE_ID}#live`,
    stub: (page) => withArkade(page, true),
    ready: playExit,
  },
  // Signet's address as recorded (all swept), then with three VTXOs as if today.
  {
    path: `/regtest/ark/arkade/address/${ARKADE_ADDRESS}`,
    stub: (page) => withArkadeAddress(page),
  },
  {
    path: `/regtest/ark/arkade/address/${ARKADE_ADDRESS}?page=11#live`,
    stub: (page) => withArkadeAddress(page, true),
    ready: (p) => p.getByRole("table", { name: /VTXOs, newest first/ }),
  },
  // Waiting for its files: a proof's verdicts are drawn in timestamp.e2e.ts.
  {
    path: "/regtest/timestamp",
    ready: (p) => p.getByRole("heading", { level: 2, name: "Proof" }),
  },
  // One page on every network: a named invoice with route hints.
  { path: "/decode#lnbc20m1example", stub: withInvoice },
  // The public docs: one template for every page of them, outside the app.
  {
    path: "/docs",
    faults: {
      fonts: {
        "a code block's text runs into its Copy button, from 320 to 1100 px":
          /^\d+ px, \w+: "[^"]*" \(code\) runs into "Copy" \(button\.code__copy\)$/,
      },
      targets: {
        "the brand is under 44 px wide": /^\d+ px: a\.brand "rbitcoin\.space" is \d+ × \d+ px/,
        "Copy page and its menu are under 44 px tall":
          /^\d+ px: button\.split__\w+ "[^"]*" is \d+ × \d+ px/,
        "each code block's Copy is under 44 px tall":
          /^\d+ px: button\.code__copy "Copy" is \d+ × \d+ px/,
        "the table's links lie under their cell": /^\d+ px: a "[^"]*" is (under td |.* by td )/,
      },
      a11y: {
        "a code block that scrolls cannot take focus":
          /^axe-core, light: scrollable-region-focusable at \.code-block/,
      },
      walk: {
        'the skip link reads "Skip to the page"': /^the first stop is a "Skip to the page"/,
      },
    },
  },
  {
    path: "/regtest/no/such/page",
    ready: (p) => p.getByRole("heading", { level: 1, name: "Page not found" }),
  },
];

/** Opens a page of `PAGES` and waits until its data is drawn and nothing is still loading. */
export async function open(page: Page, { path, stub, ready }: SweptPage) {
  await stub?.(page);
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  if (ready) await expect(ready(page).first()).toBeVisible({ timeout: 15_000 });
  const loading = page.locator("[aria-busy='true'], .state--loading, main .skel");
  // A part that loads once it is near the screen (an address's balance chart) is shown it.
  await expect(async () => {
    await loading.evaluateAll((all) => all[0]?.scrollIntoView({ block: "center" }));
    await expect(loading).toHaveCount(0, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await page.evaluate(() => window.scrollTo(0, 0));
}
