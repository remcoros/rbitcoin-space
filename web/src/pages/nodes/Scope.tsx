import { Show } from "solid-js";
import { Link } from "../../components/Link";
import { createRequest } from "../../lib/api";
import { loadConfig } from "../../lib/config";
import type { Network } from "../../lib/network";

/**
 * The way between the two node pages, the public network's count and this server's own node.
 * Offered only on a network that has both: with one, there is nowhere to switch to.
 */
export function Scope(props: { network: Network; current: "public" | "local" }) {
  const [config] = createRequest(() => true, loadConfig);
  const both = () =>
    config.latest?.crawl?.includes(props.network) === true &&
    config.latest.nodes.includes(props.network);
  // "true", not "page": the router takes "page" off a link whose query differs from the address.
  const mark = (scope: "public" | "local") => (props.current === scope ? "true" : "false");
  return (
    <Show when={both()}>
      <nav class="nodes__scope" aria-label="Whose nodes">
        <Link href="/nodes/public" aria-current={mark("public")}>
          Public network
        </Link>
        <Link href="/nodes" aria-current={mark("local")}>
          Local node
        </Link>
      </nav>
    </Show>
  );
}
