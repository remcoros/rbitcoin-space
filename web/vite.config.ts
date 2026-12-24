import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vitest/config";
import { precompress } from "./scripts/precompress";

// The dev server proxies the Rust server, found where the server itself listens.
const server = `http://${process.env["LISTEN_ADDR"] ?? "127.0.0.1:8080"}`;

// Pure-logic `.test.ts` files run in Node without happy-dom; component `.test.tsx` files and
// these DOM-using `.test.ts` files run in happy-dom with full per-file isolation.
const domUnitTests = [
  "src/components/dragScroll.test.ts",
  "src/lib/api.test.ts",
  "src/lib/chime.test.ts",
  "src/lib/chunks.test.ts",
  "src/lib/live.test.ts",
  "src/lib/summary.test.ts",
  "src/components/strip/past.test.ts",
  "src/pages/faucet/faucet.test.ts",
  "src/pages/tx/flash.test.ts",
  "src/palette/match.test.ts",
  "src/shell/Header.test.ts",
];

export default defineConfig({
  plugins: [solid(), precompress()],
  // The timestamp page's tests read real proofs from fixtures/ots as bytes (`?inline`).
  assetsInclude: ["**/*.ots"],
  // The contrast test reads the tokens as text (src/styles/contrast.test.ts), and the palette's
  // test its stylesheet (src/palette/style.test.ts).
  test: {
    pool: "threads",
    css: { include: [/tokens\.css/, /palette\/Palette\.css/] },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          isolate: false,
          include: ["src/**/*.test.ts"],
          exclude: domUnitTests,
        },
      },
      {
        extends: true,
        test: {
          name: "dom",
          environment: "happy-dom",
          setupFiles: ["src/solidStrict.setup.ts"],
          include: ["src/**/*.test.tsx", ...domUnitTests],
        },
      },
    ],
  },
  // Under BASE_PATH the site moves at run time, after the build. A page's files from the root are
  // moved by the server (crates/server/src/pages.rs); scripts and stylesheets name the files
  // beside them relatively, so they load from wherever they were loaded from.
  experimental: {
    renderBuiltUrl: (file, { hostType }) => (hostType === "html" ? `/${file}` : { relative: true }),
  },
  // No data: URIs, so the strict CSP (default-src 'self') holds for every asset.
  build: {
    assetsInlineLimit: 0,
    rolldownOptions: {
      output: {
        // The shell (the entry module and everything it imports, Solid's runtime among it), the
        // live channel, the topics the home page reads, the small components most pages use and
        // the block strip (on the home, transaction and block pages) travel as one file, loaded
        // with the shell. Split by which pages share them, they were 14
        // more files on a cold page, and on a slow network each waits its turn for one of the
        // browser's six connections. With the entry module in it, all the shell's styles are one
        // stylesheet as well: the only one index.html links, and the one that sets the layer order.
        codeSplitting: {
          groups: [
            {
              name: "app",
              test: /\/src\/(index\.tsx|lib\/(live|blocks-topic|projected-topic|clock|pools|halving)\.ts|components\/(Amount|DataTable|FeeRate|Hash|Note|PoolName|SectionHeader|Strata|Time|qr\/QrButton)\.tsx|components\/strip\/[A-Za-z]+\.tsx?)$/,
            },
          ],
        },
      },
    },
  },
  server: {
    // The tokens and font live in design/, beside web/.
    fs: { allow: [".."] },
    proxy: {
      // Every network has its own API under its prefix.
      "^(/(signet|testnet4|testnet5|shrincsnet|regtest))?/(api|app)(/|$)": {
        target: server,
        ws: true,
      },
      "/healthz": server,
    },
  },
});
