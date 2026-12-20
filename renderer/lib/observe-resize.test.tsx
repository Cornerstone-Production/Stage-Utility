// observeResize: what stands in for a ResizeObserver, and that all of it is cleaned up.

import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();
const { observeResize, contentBox } = await import("./use-element-size.js");

const g = globalThis as unknown as { ResizeObserver?: unknown; document: Document; window: Window };
const RealRO = g.ResizeObserver;
after(() => {
  g.ResizeObserver = RealRO;
  teardown();
});

describe("observeResize without a ResizeObserver", () => {
  test("answers once at once, again on each window resize, and not after it is stopped", (t) => {
    delete g.ResizeObserver;
    t.after(() => {
      g.ResizeObserver = RealRO;
    });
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
    let made = 0;
    let disconnected = 0;
    let fire: (e: unknown[]) => void = () => {};
    g.ResizeObserver = class {
      constructor(cb: (e: unknown[]) => void) {
        made++;
        fire = cb;
      }
      observe() {}
      disconnect() {
        disconnected++;
      }
    };
    t.after(() => {
      g.ResizeObserver = RealRO;
    });
    const el = g.document.createElement("div");
    const seen: unknown[] = [];
    const stop = observeResize(el, (entry) => seen.push(entry));
    const entry = { contentRect: { width: 7, height: 9 } };
    fire([entry]);
    assert.equal(made, 1);
    assert.deepEqual(seen, [entry]);
    assert.deepEqual(contentBox(el, entry as never), { width: 7, height: 9 });
    stop();
    assert.equal(disconnected, 1);
    // And no window listener: an observer's own answer is the one signal.
    g.window.dispatchEvent(new Event("resize"));
    assert.equal(seen.length, 1);
  });
});
