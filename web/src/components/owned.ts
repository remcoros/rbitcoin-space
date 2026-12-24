import { onCleanup } from "solid-js";

/**
 * A `ref` that runs `setup` on its element and the teardown `setup` returns, if any (an observer's
 * disconnect, a listener's removal), when the component goes or before `setup` runs on another
 * element. Solid runs a ref callback as an effect callback, which owns nothing: `onCleanup`, a
 * root, a memo or an effect there throws in development. So the cleanup is registered here, in the
 * factory, which runs in the component's owner (its body, or the JSX that calls it).
 */
export function owned<E extends Element>(
  setup: (el: E) => (() => void) | undefined,
): (el: E) => void {
  let teardown: (() => void) | undefined;
  onCleanup(() => teardown?.());
  return (el) => {
    teardown?.();
    teardown = setup(el);
  };
}
