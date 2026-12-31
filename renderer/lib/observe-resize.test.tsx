// observeResize: what stands in for a ResizeObserver, and that all of it is cleaned up.

import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

import { installDom } from "../test-dom.js";
import { FakeResizeObserver } from "../test-fixtures/fake-resize-observer.js";

const teardown = installDom();
const { observeResize, contentBox } = await import("./use-element-size.js");

const g = globalThis as unknown as { document: Document; window: Window };
after(teardown);

describe("observeResize without a ResizeObserver", () => {
  test("answers once at once, again on each window resize, and not after it is stopped", (t) => {
    FakeResizeObserver.remove(t);
    const el = g.document.createElement("div");
    let calls = 0;
    const stop = observeResize(el, () => calls++);
    assert.equal(calls, 1, "no first measurement");
    g.window.dispatchEvent(new Event("resize"));
    assert.equal(calls, 2, "a window resize was not followed");
    stop();
    g.window.dispatchEvent(new Event("resize"));
    assert.equal(calls, 2, "the window listener outlived the stop");
  });
});

describe("observeResize with a ResizeObserver", () => {
  test("one observer, disconnected on stop, and the entry handed through", (t) => {
    const RO = FakeResizeObserver.install(t);
    const el = g.document.createElement("div");
    const seen: ResizeObserverEntry[] = [];
    const stop = observeResize(el, (entry) => void (entry && seen.push(entry)));
    assert.deepEqual([RO.instances.length, RO.live().length, RO.observations.length], [1, 1, 1], "one observer, watching the element");
    RO.fire({ width: 7, height: 9 });
    assert.equal(seen.length, 1);
    const box = contentBox(el, seen[0]);
    assert.deepEqual([box.width, box.height], [7, 9]);
    assert.equal(seen[0].target === el, true, "the entry is not for the element asked about");
    stop();
    assert.equal(RO.live().length, 0, "the observer was not disconnected");
    // And no window listener: an observer's own answer is the one signal.
    g.window.dispatchEvent(new Event("resize"));
    assert.equal(seen.length, 1);
  });
});
