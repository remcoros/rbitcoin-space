// A page's body hands the strip its mark by accessor: the strip reads it where it is worked out,
// in the same flush, never a copy an effect relays a flush late (EFFECT_RELAY_TEAR).
import { type Accessor, createMemo, createSignal, flush, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { describe, expect, it } from "vitest";
import { mount, shapeChecks } from "../test-utils";
import { createMarkSlot, type OfferMark, type StripMark } from "./mark";

shapeChecks();

function Body(props: { height: Accessor<number>; onMark: OfferMark }): JSX.Element {
  const mark = createMemo((): StripMark => ({
    subject: `block-${props.height()}`,
    at: { height: props.height(), hash: "00".repeat(32) },
    title: "This block",
  }));
  onSettled(() => props.onMark(mark));
  return <span class="height">{props.height()}</span>;
}

describe("a page's mark on the strip", () => {
  it("follows the body in the same flush, and goes with it", () => {
    const [height, setHeight] = createSignal(10);
    const [shown, setShown] = createSignal(true);
    let read: Accessor<StripMark | undefined> = () => undefined;
    const el = mount(() => {
      const [mark, offer] = createMarkSlot();
      read = mark;
      return (
        <>
          <span class="strip">{mark()?.subject ?? "none"}</span>
          <Show when={shown()}>
            <Body height={height} onMark={offer} />
          </Show>
        </>
      );
    });
    flush();
    expect(el.querySelector(".strip")?.textContent).toBe("block-10");
    for (const h of [11, 12, 13, 14]) {
      setHeight(h);
      flush();
      expect(el.querySelector(".strip")?.textContent).toBe(`block-${h}`);
      expect(el.querySelector(".height")?.textContent).toBe(String(h));
    }
    setShown(false);
    flush();
    expect(read()).toBeUndefined();
    expect(el.querySelector(".strip")?.textContent).toBe("none");
  });
});
