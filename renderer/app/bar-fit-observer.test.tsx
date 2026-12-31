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
import { stubSizes } from "../test-fixtures/element-size.js";
import { FakeResizeObserver } from "../test-fixtures/fake-resize-observer.js";

const teardown = installDom();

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
    const RO = FakeResizeObserver.install(t);
    // The box is 100 wide; the content is wider at every rung until `limit`.
    let limit = 0;
    stubSizes({ clientWidth: 100, scrollWidth: (el) => (Number((el as HTMLElement).dataset.fit ?? 0) >= limit ? 100 : 500) }, t);

    const view = render(<Harness shown />);
    view.rerender(<Harness shown={false} />);
    view.rerender(<Harness shown />);
    const strip = view.getByTestId("strip");

    const targets = RO.live().flatMap((o) => o.observed);
    assert.ok(targets.length === 1 && targets[0] === strip, "the observer is not on the strip that is in the page");

    limit = 2;
    act(() => RO.fire());
    assert.equal(strip.dataset.fit, "2", "a resize did not re-fit the remounted strip");
  });
});
