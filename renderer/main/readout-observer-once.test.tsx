// A readout creates its observers once, however often its value changes.
//
// The countdown readout re-renders every second, and the width-shrink effect used
// to create and tear down its ResizeObserver on every change of value: one
// allocation a second per widget, on a Raspberry Pi, for a box that had not moved.

import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup, act } = await import("@testing-library/react");
const { Readout } = await import("./readout.js");

const g = globalThis as unknown as { ResizeObserver?: unknown; HTMLElement: { prototype: object } };
const RealRO = g.ResizeObserver;

let made = 0;
after(() => {
  g.ResizeObserver = RealRO;
  cleanup();
  teardown();
});

describe("the readout's observers", () => {
  test("are created once across value changes, and the width fit still follows the value", (t) => {
    made = 0;
    g.ResizeObserver = class {
      constructor() {
        made++;
      }
      observe() {}
      disconnect() {}
    };
    // A box 100px wide whose text is 20px a character: a longer value must shrink.
    const proto = g.HTMLElement.prototype;
    const saved = ["clientWidth", "scrollWidth", "offsetHeight", "offsetWidth"].map(
      (n) => [n, Object.getOwnPropertyDescriptor(proto, n)] as const,
    );
    Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 100 });
    Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => 120 });
    Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => 100 });
    Object.defineProperty(proto, "scrollWidth", {
      configurable: true,
      get() {
        return ((this as HTMLElement).textContent ?? "").length * 20;
      },
    });
    t.after(() => {
      g.ResizeObserver = RealRO;
      for (const [n, d] of saved) {
        if (d) Object.defineProperty(proto, n, d);
        else delete (proto as Record<string, unknown>)[n];
      }
    });

    const px = (c: HTMLElement) => parseFloat(c.querySelector<HTMLElement>("span[style*='inline-block']")!.style.fontSize);
    const view = render(<Readout value="0:01" />);
    const first = made;
    assert.ok(first > 0, "the readout observed nothing");
    const wide = px(view.container);
    for (const v of ["0:02", "0:03", "0:04"]) act(() => view.rerender(<Readout value={v} />));
    assert.equal(made, first, "a changed value made a new observer");
    act(() => view.rerender(<Readout value="11:59:59 PM" />));
    assert.equal(made, first, "a changed value made a new observer");
    assert.ok(px(view.container) < wide, "a longer value did not shrink to fit: the width fit stopped following the value");
  });
});
