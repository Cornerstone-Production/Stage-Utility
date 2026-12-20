// The fit observer follows the strip when it unmounts and remounts.
//
// Customize swaps the strip for the bar editor and back, so a new <header> gets
// the ref. The resize observer used to attach once, at mount, to the first one;
// the live strip was re-fitted on resize only because it re-renders every second.
// This asserts the observer's target, and fires its callback with nothing
// re-rendering, so the once-a-second render cannot satisfy it.
//
// jsdom has no layout: `scrollWidth` is stubbed from the strip's own data-fit.
// That the real strip lands on the right rung is checked in a browser.

import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const React = await import("react");
const { render, cleanup, act } = await import("@testing-library/react");
const { useBarFit } = await import("./bar-fit.js");

after(() => {
  cleanup();
  teardown();
});

/** A strip that can be swapped out for something else, as Customize does. */
function Harness({ shown }: { shown: boolean }) {
  const { ref } = useBarFit<HTMLElement>();
  return shown ? <header ref={ref} data-testid="strip" /> : <div data-testid="editor" />;
}

describe("useBarFit across an unmount and remount of its element", () => {
  test("re-fits the new element when the observer fires, with no render in between", (t) => {
    const live = new Map<object, { target: Element; cb: () => void }>();
    const g = globalThis as unknown as { ResizeObserver: unknown };
    const RealRO = g.ResizeObserver;
    g.ResizeObserver = class {
      constructor(private cb: () => void) {}
      observe(target: Element) {
        live.set(this, { target, cb: this.cb });
      }
      unobserve() {}
      disconnect() {
        live.delete(this);
      }
    };
    // The box is 100 wide; the content is wider at every rung until `limit`.
    let limit = 0;
    const proto = window.HTMLElement.prototype;
    const realScroll = Object.getOwnPropertyDescriptor(proto, "scrollWidth");
    Object.defineProperty(proto, "scrollWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return Number(this.dataset.fit ?? 0) >= limit ? 100 : 500;
      },
    });
    Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 100 });
    t.after(() => {
      g.ResizeObserver = RealRO;
      if (realScroll) Object.defineProperty(proto, "scrollWidth", realScroll);
      else delete (proto as unknown as Record<string, unknown>).scrollWidth;
      delete (proto as unknown as Record<string, unknown>).clientWidth;
    });

    const view = render(<Harness shown />);
    view.rerender(<Harness shown={false} />);
    view.rerender(<Harness shown />);
    const strip = view.getByTestId("strip");

    const targets = [...live.values()].map((o) => o.target);
    assert.deepEqual(targets, [strip], "the observer is not on the strip that is in the page");

    limit = 2;
    act(() => {
      for (const o of live.values()) o.cb();
    });
    assert.equal(strip.dataset.fit, "2", "a resize did not re-fit the remounted strip");
  });
});
