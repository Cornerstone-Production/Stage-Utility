// usePanZoom's pointer and wheel handling, with the frame's layout stubbed (jsdom measures
// every element as 0 by 0, so the hook would do nothing). What a real browser adds on top,
// capture and the feel of a drag, is driven in a browser, not here.

import assert from "node:assert/strict";
import { after, afterEach, describe, test } from "node:test";
import type { PointerEvent as ReactPointerEvent, RefObject } from "react";

import { installRenderDom } from "../../test-dom.js";

const teardown = installRenderDom();
const { renderHook, act, cleanup } = await import("@testing-library/react");
const { usePanZoom } = await import("./use-pan-zoom.js");

afterEach(cleanup);
after(() => teardown());

const W = 1000;
const H = 600;

/** A frame 500 px wide, so one screen pixel is two plot units at the whole plot. */
function frame(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 500, height: 300, right: 500, bottom: 300, x: 0, y: 0, toJSON: () => ({}) });
  return svg;
}

function setup() {
  const svg = frame();
  const ref = { current: svg } as RefObject<SVGSVGElement | null>;
  const hook = renderHook(() => usePanZoom(ref, W, H));
  const ev = (pointerId: number, x: number, y: number, buttons = 1) =>
    ({ pointerId, clientX: x, clientY: y, buttons, currentTarget: { hasPointerCapture: () => true } }) as unknown as ReactPointerEvent<SVGSVGElement>;
  return { svg, hook, ev };
}

describe("pointers", () => {
  test("a pointer whose capture was lost does not turn the next drag into a pinch", () => {
    const { hook, ev } = setup();
    act(() => hook.result.current.zoomIn());
    const zoomed = hook.result.current.view;
    // Finger 1 goes down and its capture is lost: the browser never sends its pointerup.
    act(() => hook.result.current.handlers.onPointerDown(ev(1, 100, 100)));
    act(() => hook.result.current.handlers.onLostPointerCapture(ev(1, 100, 100)));
    act(() => hook.result.current.handlers.onPointerDown(ev(2, 200, 200)));
    act(() => hook.result.current.handlers.onPointerMove(ev(2, 220, 200)));
    const after = hook.result.current.view;
    assert.equal(after.w, zoomed.w, "the drag zoomed: it ran the pinch branch");
    assert.ok(after.x < zoomed.x, "the drag did not pan");
  });

  test("a pointer that moves with no button down is not pressed any more, and is dropped", () => {
    const { hook, ev } = setup();
    act(() => hook.result.current.zoomIn());
    const zoomed = hook.result.current.view;
    act(() => hook.result.current.handlers.onPointerDown(ev(1, 100, 100)));
    act(() => hook.result.current.handlers.onPointerMove(ev(1, 110, 100, 0)));
    act(() => hook.result.current.handlers.onPointerDown(ev(2, 200, 200)));
    act(() => hook.result.current.handlers.onPointerMove(ev(2, 220, 200)));
    assert.equal(hook.result.current.view.w, zoomed.w, "the drag zoomed: it ran the pinch branch");
  });
});

describe("the wheel", () => {
  test("a line-mode ctrl-wheel notch zooms by a usable amount", () => {
    const { svg, hook } = setup();
    act(() => {
      svg.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -3, deltaMode: 1, ctrlKey: true, clientX: 250, clientY: 150, cancelable: true }));
    });
    assert.ok(hook.result.current.zoom > 1.05, `zoom only reached ${hook.result.current.zoom}`);
  });

  test("a pixel-mode wheel is unchanged", () => {
    const { svg, hook } = setup();
    act(() => {
      svg.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -100, deltaMode: 0, ctrlKey: true, clientX: 250, clientY: 150, cancelable: true }));
    });
    assert.ok(Math.abs(hook.result.current.zoom - Math.exp(0.3)) < 1e-9);
  });
});
