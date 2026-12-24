// The TV view's reload after a deploy (docs/FRONTEND.md "The TV view's reload after a deploy"):
// the loop that asks, with what it touches handed in, so a test can drive it on a fake clock.
import {
  CALM_RETRY_MS,
  CHECK_MS,
  nextStep,
  type Release,
  releaseKey,
  retryDelay,
  settle,
} from "./kiosk";

/** How long one ask may take, its body included, before it counts as failed, in ms. */
export const ASK_TIMEOUT_MS = 10_000;

export interface ReleaseWatch {
  /**
   * This page's release, as known now: never waited on, so nothing but the ask itself (which has
   * its deadline) stands between the timer and the answer.
   */
  page: () => Release;
  /** The server's, or undefined when it cannot be had; it gives up once `signal` aborts. */
  ask: (signal: AbortSignal) => Promise<Release | undefined>;
  /** The releases this tab reloaded for (session storage); undefined where it cannot be kept. */
  tried: () => readonly string[] | undefined;
  /** Keeps the list; false when it could not, and then there is no reload. */
  keep: (tried: readonly string[]) => boolean;
  /** Whether someone is at the page or something is under way on it now. */
  busy: () => boolean;
  reload: () => void;
}

/**
 * Asks the server every few minutes which release it runs, and reloads once it runs another than
 * this page, at a calm moment: a busy moment asks again in a few seconds, so the reload follows
 * straight on an answer. A failed or late ask keeps the page and asks again sooner, backing off.
 * Returns what stops it, an ask in flight included.
 */
export function watchRelease(w: ReleaseWatch): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asking: AbortController | undefined;
  let alive = true;
  let failures = 0;
  let settled = false;
  const later = (ms: number) => {
    if (alive) timer = setTimeout(() => void check(), ms);
  };
  const ask = async (): Promise<Release | undefined> => {
    const ctl = new AbortController();
    asking = ctl;
    const deadline = setTimeout(() => ctl.abort(), ASK_TIMEOUT_MS);
    try {
      return await w.ask(ctl.signal);
    } catch {
      return undefined;
    } finally {
      clearTimeout(deadline);
      asking = undefined;
    }
  };
  const check = async () => {
    if (!alive) return;
    const page = w.page();
    // A reload that arrived ends what was tried before it, told once the page knows its release:
    // a page with no commit has none until its config answers.
    if (!settled && releaseKey(page) !== "") {
      const before = w.tried();
      if (before !== undefined && settle(before, page) !== before) w.keep([]);
      settled = true;
    }
    const served = await ask();
    if (!alive) return;
    if (served === undefined) {
      failures++;
      later(retryDelay(failures));
      return;
    }
    failures = 0;
    const tried = w.tried();
    const step = nextStep(page, served, tried, w.busy());
    if (step === "busy") later(CALM_RETRY_MS);
    else if (step === "reload" && tried !== undefined && w.keep([...tried, releaseKey(served)])) {
      w.reload();
    } else later(CHECK_MS);
  };
  later(CHECK_MS);
  return () => {
    alive = false;
    clearTimeout(timer);
    asking?.abort();
  };
}
