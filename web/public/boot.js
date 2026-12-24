// Runs before first paint (a blocking same-origin script, which the CSP allows where inline
// script is not). Applies a stored theme and the network so the page never flashes the wrong one.
{
  const root = document.documentElement;
  try {
    const theme = localStorage.getItem("theme");
    if (theme === "light" || theme === "dark") root.dataset["theme"] = theme;
  } catch {
    // Storage blocked: the OS setting applies.
  }
  // The network is the first segment under the base path the server names (lib/site.ts).
  const base = document.querySelector('meta[name="base-path"]')?.getAttribute("content") ?? "";
  const path =
    base !== "" && (location.pathname === base || location.pathname.startsWith(`${base}/`))
      ? location.pathname.slice(base.length)
      : location.pathname;
  const first = path.split("/")[1];
  root.dataset["network"] =
    first !== undefined &&
    ["signet", "testnet4", "testnet5", "shrincsnet", "regtest"].includes(first)
      ? first
      : "mainnet";
}
