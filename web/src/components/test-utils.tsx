// Mounts components for tests, inside a router so links and network hooks work.
import { createRouter, memoryHistory } from "@solidjs/router";
import { type JSX, render } from "@solidjs/web";
import { attribution } from "solid-js/attribution";
import { afterAll, afterEach, beforeAll, expect, vi } from "vitest";

const mounted: (() => void)[] = [];
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose();
  document.body.replaceChildren();
});

/** Renders `ui` at `url` and returns its container. */
/**
 * The same elements, by identity: a list that rebuilt a row with identical markup fails, where
 * `toStrictEqual` would pass it (Vitest compares DOM nodes by `isEqualNode`).
 */
export function expectSameNodes(after: readonly Element[], before: readonly Element[]): void {
  expect(after).toHaveLength(before.length);
  after.forEach((node, i) => expect(node, `element ${i} was replaced`).toBe(before[i]));
}

export function mount(ui: () => JSX.Element, url = "/"): HTMLElement {
  const Router = createRouter({
    routes: [{ path: "*", component: ui }],
    history: memoryHistory(url),
  });
  const el = document.createElement("div");
  document.body.append(el);
  mounted.push(render(() => <Router>{(page) => page.children}</Router>, el));
  return el;
}

/**
 * Like `vi.waitFor`, but polls every 2 ms instead of 50 ms: unit-test mocks resolve in
 * microtasks, so the 50 ms default spends seconds per file sleeping between polls.
 */
export function waitFor<T>(
  fn: () => T | Promise<T>,
  options?: { timeout?: number; interval?: number },
): Promise<T> {
  return vi.waitFor(fn, { interval: 2, ...options });
}

/**
 * Turns on, for the calling file's tests, Solid's shape checks as `vite dev` runs them: a list
 * that rebuilds rows equal to the ones it had (UNSTABLE_LIST_IDENTITY), an effect relaying a
 * value a flush late (EFFECT_RELAY_TEAR). src/solidStrict.setup.ts fails a test on any finding.
 * The checks that time the machine stay off: a unit test never passes on how fast it runs.
 */
export function shapeChecks(): void {
  let release: (() => void) | undefined;

  beforeAll(() => {
    release = attribution.enable({
      log: false,
      hotRuns: false,
      hotTime: false,
      wastedRecompute: false,
      waterfalls: false,
      holds: false,
      abandonedFlights: false,
    });
  });

  afterAll(() => release?.());
}
