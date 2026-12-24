// The music's clock. A worker's timer keeps its pace in a hidden tab, where the page's own timers
// fall to once a second, and after five minutes to once a minute, whenever the tab is silent.

export const TICK_MS = 250;

setInterval(() => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker's postMessage has no target origin
  self.postMessage(0);
}, TICK_MS);
