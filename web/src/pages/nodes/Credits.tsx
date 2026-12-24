import { Show } from "solid-js";

/** Whose data a map of endpoints is drawn from: the IP database, with its edition, and the outlines. */
export function Credits(props: { edition: string | undefined }) {
  return (
    <div class="geo__line geo__credits">
      <span>
        <a rel="noopener noreferrer" href="https://db-ip.com/">
          IP Geolocation by DB-IP
        </a>
        <Show when={props.edition}> · {props.edition} edition</Show>
      </span>
      <a rel="noopener noreferrer" href="https://www.naturalearthdata.com/">
        Map by Natural Earth
      </a>
    </div>
  );
}
