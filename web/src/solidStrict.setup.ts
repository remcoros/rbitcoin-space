// Every test that renders runs Solid's development build and fails on any diagnostic it reports
// (a strict untracked read, a primitive or onCleanup in a ref or effect callback, a leak), so a
// slip fails CI instead of passing with a warning in the log. Rules: docs/FRONTEND.md, rule 10.
import { DEV, OBSERVE } from "solid-js";
import { afterEach, aroundAll, expect } from "vitest";

if (DEV === undefined || OBSERVE === undefined) {
  throw new Error("Solid's production build was loaded: its strict checks would not run");
}

let found: string[] = [];
OBSERVE.diagnostics.subscribe((e) => {
  if (e.severity !== "info") found.push(`[${e.code}] ${e.message}${e.loc ? ` at ${e.loc}` : ""}`);
});

const check = (when: string) => {
  const seen = found;
  found = [];
  expect(seen.join("\n"), `Solid's diagnostics ${when}`).toBe("");
};
afterEach(() => check("while the test ran"));
// Around the whole file, so it runs after all of the file's own teardown (an afterAll, a
// beforeAll's returned cleanup, an inner aroundAll): what that disposes is held to the same rule.
aroundAll(async (runSuite) => {
  await runSuite();
  check("while the file tore down");
});
