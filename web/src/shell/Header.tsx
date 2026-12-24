import { useIsRouting, useLocation } from "@solidjs/router";
import { type Accessor, onSettled } from "solid-js";
import { Link } from "../components/Link";
import { SearchField } from "../components/SearchField";
import { type Network, networkFromPath, paths, stripNetwork } from "../lib/network";
import { NetworkScope } from "../lib/page";
import { SITE_NAME } from "../lib/site";
import { Logo } from "./Logo";
import { NetworkSwitch } from "./NetworkSwitch";
import { ThemeToggle } from "./ThemeToggle";
import "./Header.css";
import { dragScroll } from "../components/dragScroll";
import { PaletteKey } from "../palette/PaletteKey";

const NAV = [
  { href: "/blocks", label: "Blocks", match: (p: string) => /^\/blocks?(\/|$)/.test(p) },
  { href: "/mempool", label: "Mempool", match: (p: string) => /^\/(mempool|rbf)(\/|$)/.test(p) },
  { href: "/mining", label: "Mining", match: (p: string) => /^\/mining(\/|$)/.test(p) },
  // One of the two shows: the public network's count where the server keeps one, else its own node.
  { href: "/nodes/public", label: "Nodes", match: (p: string) => /^\/nodes(\/public)?$/.test(p) },
  { href: "/nodes", label: "Nodes", match: (p: string) => /^\/nodes(\/public)?$/.test(p) },
  { href: "/lightning", label: "Lightning", match: (p: string) => /^\/lightning(\/|$)/.test(p) },
  { href: "/ark", label: "Ark", match: (p: string) => /^\/ark(\/|$)/.test(p) },
  {
    href: paths.faucet(),
    label: "Faucet",
    match: (p: string) => p === paths.faucet() || p === `${paths.faucet()}/`,
  },
];

/**
 * The tabs a network offers: Lightning only where its operator switched it on, Ark only where it
 * has an implementation, Nodes where the server publishes its node's peers or counts the public
 * network, and Faucet on Testnet5 when configured.
 * Nodes opens the public network's count where there is one, and the local node's pages elsewhere.
 */
export function tabs(
  network: Network,
  lightning: readonly Network[] | undefined,
  ark: Partial<Record<Network, string[]>> | undefined,
  nodes?: readonly Network[],
  crawl?: readonly Network[],
  faucet = false,
) {
  const counted = crawl?.includes(network) === true;
  return NAV.filter(
    (item) =>
      (item.href !== "/nodes/public" || counted) &&
      (item.href !== "/nodes" || (!counted && nodes?.includes(network) === true)) &&
      (item.href !== "/lightning" || (lightning?.includes(network) ?? false)) &&
      (item.href !== "/ark" || (ark?.[network]?.length ?? 0) > 0) &&
      (item.href !== paths.faucet() || (faucet && network === "testnet5")),
  );
}

export function Header(props: {
  networks: Accessor<readonly Network[] | undefined>;
  /** The Ark implementations of each network, from the server; Ark shows only where there is one. */
  ark: Accessor<Partial<Record<Network, string[]>> | undefined>;
  /** The networks with Lightning switched on, from the server. */
  lightning: Accessor<readonly Network[] | undefined>;
  nodes: Accessor<readonly Network[] | undefined>;
  /** The networks whose public nodes the server counts. */
  crawl: Accessor<readonly Network[] | undefined>;
  faucet: Accessor<boolean | undefined>;
}) {
  const location = useLocation();
  const isRouting = useIsRouting();
  const page = () => stripNetwork(location.pathname);
  // Decoder has no network prefix. The dedicated faucet still serves only Testnet5.
  const network = () =>
    props.faucet() && page() === paths.decode() ? "testnet5" : networkFromPath(location.pathname);
  const nav = () =>
    tabs(network(), props.lightning(), props.ark(), props.nodes(), props.crawl(), props.faucet());
  // "true", the current section, not "page": the router marks and unmarks "page" on
  // links whose address is exactly the page's, and took the mark off when a query
  // or a child page differed. A value it did not write, it leaves alone.
  const tab = (item: (typeof NAV)[number]) => (
    // oxlint-disable-next-line unicorn/prefer-regexp-test -- `match` is our own function, not String#match
    <Link href={item.href} aria-current={item.match(page()) ? "true" : "false"}>
      {item.label}
    </Link>
  );
  let search: HTMLInputElement | undefined;
  /** The search's text while it has focus: the palette opened from it starts there. */
  const typed = () =>
    search !== undefined && document.activeElement === search ? search.value : "";
  let header: HTMLElement | undefined;

  // The header is sticky and its height follows the width and the reader's text size: the page
  // keeps that much clear above whatever focus or a link scrolls to (global.css), so nothing the
  // keyboard reaches is hidden under it.
  onSettled(() => {
    const el = header;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const root = document.documentElement;
    let frame = 0;
    // Written in the next frame, not in the observer: WebKit reported a style change made there as
    // a resize loop.
    const seen = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() =>
        root.style.setProperty("--header-h", `${el.offsetHeight}px`),
      );
    });
    seen.observe(el);
    // Firefox leaves an element that focus reaches from below partly under the header, whatever
    // the scroll padding: it is brought clear of it.
    const clear = (e: FocusEvent) => {
      const t = e.target;
      if (!(t instanceof Element) || el.contains(t) || !t.matches(":focus-visible")) return;
      if (getComputedStyle(el).position !== "sticky") return;
      if (t.getBoundingClientRect().top < el.getBoundingClientRect().bottom) {
        t.scrollIntoView({ block: "nearest" });
      }
    };
    document.addEventListener("focusin", clear);
    return () => {
      seen.disconnect();
      cancelAnimationFrame(frame);
      document.removeEventListener("focusin", clear);
      // A page without the header (the TV view) keeps nothing clear for it.
      root.style.removeProperty("--header-h");
    };
  });

  // "/" jumps to search from anywhere but a text field.
  onSettled(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (
        t instanceof HTMLElement &&
        (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
      )
        return;
      e.preventDefault();
      search?.focus();
      search?.select();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  return (
    <header class="site-header" ref={header}>
      <div class="site-header__inner">
        <Link class="brand tap" href="/">
          <Logo />
          <span class="brand__word">{SITE_NAME}</span>
        </Link>
        <NetworkSwitch networks={props.networks} />
        <div class="site-header__search">
          <SearchField ref={(el) => (search = el)} />
          <PaletteKey typed={typed} query={() => search?.value ?? ""} />
        </div>
        <nav class="nav" aria-label="Main" ref={dragScroll()}>
          {nav().map((item) =>
            item.href === paths.faucet() ? (
              <NetworkScope value="testnet5">{tab(item)}</NetworkScope>
            ) : (
              tab(item)
            ),
          )}
        </nav>
        <ThemeToggle />
      </div>
      <div
        class={["route-progress", { "route-progress--on": isRouting() }]}

        aria-hidden="true"
      />
    </header>
  );
}
