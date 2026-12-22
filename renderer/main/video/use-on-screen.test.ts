// renderer/main/video/use-on-screen.test.ts — which IntersectionObserver entry
// decides whether a Video widget is on screen. jsdom has no
// IntersectionObserver, so the test hands in one that only records its
// callback; what a real browser batches together is the browser's to decide.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, unmountAndTeardown } from "../../test-dom.js";

const teardown = installRenderDom();
const { renderHook, act, cleanup } = await import("@testing-library/react");
const { useOnScreen } = await import("./use-on-screen.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

type Callback = (entries: { isIntersecting: boolean; target: Element }[]) => void;

test("two entries batched in one callback: the latest decides, not the first", () => {
  let fire: Callback = () => {};
  const g = globalThis as { IntersectionObserver?: unknown };
  const real = g.IntersectionObserver;
  g.IntersectionObserver = class {
    constructor(cb: Callback) {
      fire = cb;
    }
    observe(): void {}
    disconnect(): void {}
  };
  try {
    const el = document.createElement("div");
    const ref = { current: el };
    const { result } = renderHook(() => useOnScreen(ref, 3000));
    // A quick scroll past and back: the browser reports both crossings at once, oldest first.
    act(() => fire([{ isIntersecting: false, target: el }, { isIntersecting: true, target: el }]));
    assert.equal(result.current, true, "read the older entry: an on-screen widget counts as gone and will be torn down");
  } finally {
    g.IntersectionObserver = real;
  }
});

test("with no IntersectionObserver the element counts as on screen, and mounting does not throw", () => {
  const g = globalThis as { IntersectionObserver?: unknown };
  const real = g.IntersectionObserver;
  delete g.IntersectionObserver;
  try {
    const ref = { current: document.createElement("div") };
    const { result } = renderHook(() => useOnScreen(ref, 3000));
    assert.equal(result.current, true, "a browser that cannot say must still play the video");
  } finally {
    g.IntersectionObserver = real;
  }
});
