// A readout creates its observers once, however often its value changes.
//
// The countdown readout re-renders every second, and the width-shrink effect used
// to create and tear down its ResizeObserver on every change of value: one
// allocation a second per widget, on a Raspberry Pi, for a box that had not moved.

import { strict as assert } from "node:assert";
import { after, describe, test, type TestContext } from "node:test";

import type { ReactElement } from "react";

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

/** A `w` by `h` box whose text is 0.6 of its font size a character, as the numerals are. */
function fakeBox(t: TestContext, { w, h }: { w: number; h: number }): void {
  const proto = g.HTMLElement.prototype;
  const props: Record<string, (this: HTMLElement) => number> = {
    clientWidth: () => w,
    offsetWidth: () => w,
    offsetHeight: () => h,
    scrollWidth() {
      return (this.textContent ?? "").length * 0.6 * parseFloat(this.style.fontSize);
    },
  };
  const saved = Object.keys(props).map((n) => [n, Object.getOwnPropertyDescriptor(proto, n)] as const);
  for (const [n, get] of Object.entries(props)) Object.defineProperty(proto, n, { configurable: true, get });
  t.after(() => {
    g.ResizeObserver = RealRO;
    for (const [n, d] of saved) {
      if (d) Object.defineProperty(proto, n, d);
      else delete (proto as Record<string, unknown>)[n];
    }
  });
}

const px = (c: HTMLElement) => parseFloat(c.querySelector<HTMLElement>("span[style*='inline-block']")!.style.fontSize);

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
    fakeBox(t, { w: 100, h: 120 });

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

describe("the width fit", () => {
  test("a tall narrow tile shrinks its value until it fits, not to a share of the height's size", (t) => {
    // The height gives 145px; five characters 140px wide are 46.7px, 0.32 of that.
    fakeBox(t, { w: 140, h: 252 });
    const { container } = render(<Readout value="08:45" />);
    assert.equal(px(container).toFixed(1), "46.7", "wider than its tile, so cut off");
  });

  test("and stops at 8px, below which nothing can be read", (t) => {
    fakeBox(t, { w: 20, h: 252 });
    const { container } = render(<Readout value="11:59:59 PM" />);
    assert.equal(px(container), 8);
  });

  test("a value already small still shrinks past 8px", (t) => {
    // The height gives 11.5px; fourteen characters 50px wide are 6px.
    fakeBox(t, { w: 50, h: 20 });
    const { container } = render(<Readout value="01234567890123" />);
    assert.equal(px(container).toFixed(1), "6.0", "wider than its tile, so cut off");
  });

  test("two lines of one size take 0.31 of the height each, and 0.30 beside Home's other tiles", (t) => {
    fakeBox(t, { w: 5000, h: 200 });
    const size = (el: ReactElement) => px(render(el).container);
    assert.equal(size(<Readout above="Sunday" value="Dec 27" />), 62);
    cleanup();
    assert.equal(size(<Readout above="Sunday" value="Dec 27" uniform />).toFixed(2), "60.00");
  });
});
