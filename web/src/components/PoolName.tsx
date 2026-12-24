import { Show } from "solid-js";
import { poolColourVar } from "../lib/pools";
import "./PoolName.css";

/** A miner's name after a chip in its pool's colour, as the share charts' keys draw it. */
export function PoolName(props: { name: string | undefined }) {
  return (
    <Show when={props.name}>
      {(name) => (
        <>
          <span
            class="pool-name__chip"
            aria-hidden="true"
            style={{ "--chip": poolColourVar(name()) }}
          />
          {name()}
        </>
      )}
    </Show>
  );
}
