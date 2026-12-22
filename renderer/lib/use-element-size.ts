import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * An element's own box, `clientWidth` by `clientHeight` (padding in, border and
 * scrollbar out), watched as it resizes: the room a widget has to lay itself
 * out in. An HTML element, or an outer <svg>, which has a CSS box of its own.
 *
 * `{ w: 0, h: 0 }` until the first measurement, which is taken before the first
 * paint, so the element must already be attached when the hook mounts. 0 is
 * also all a DOM with no layout (jsdom) ever reports, so a caller decides what
 * 0 means to it: "not measured, show the default", or "no room". With no
 * ResizeObserver it is measured on mount and again whenever the window resizes
 * (see `observeResize`).
 *
 * The box's own size, never its content's. A fit that reads the content back
 * (scrollWidth, offsetHeight) is fit-to-box.ts's job, and
 * fit-one-measurement.test.ts lists every place that does.
 */
export function useElementSize(ref: RefObject<Element | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const next = { w: el.clientWidth, h: el.clientHeight };
      // The same object when nothing changed, so a resize that leaves the box
      // as it was renders nothing.
      setSize((prev) => (prev.w === next.w && prev.h === next.h ? prev : next));
    };
    measure();
    return observeResize(el, measure);
  }, [ref]);
  return size;
}

/**
 * Call `onResize` whenever `el` resizes, and return the function that stops it.
 * THE place this renderer constructs a ResizeObserver: a browser without one (an
 * old WebKit, a kiosk's fallback engine) throws from `new ResizeObserver` the
 * moment a layout effect runs it, and that blanks the widget, or the layout,
 * that mounted it. fit-one-measurement.test.ts fails on a `new ResizeObserver`
 * anywhere else, and no-resize-observer.test.tsx mounts a layout without one.
 *
 * Without a ResizeObserver, `onResize` runs once now, standing in for the
 * observer's first answer, and again on every resize of the element's window
 * (the iframe's own, for an element inside one). That misses a box that changes
 * without the window doing so; on those browsers, that is the price of drawing
 * at all.
 *
 * `entry` is the observer's report when there is one. A caller that wants a
 * size from it reads `contentBox(el, entry)`, which answers either way.
 */
export function observeResize(el: Element, onResize: (entry?: ResizeObserverEntry) => void): () => void {
  if (typeof ResizeObserver === "undefined") {
    const win = el.ownerDocument.defaultView;
    const onWindowResize = () => onResize();
    onResize();
    win?.addEventListener("resize", onWindowResize);
    return () => win?.removeEventListener("resize", onWindowResize);
  }
  // `entries` is always a list in a browser; a test's stand-in may call with none.
  const ro = new ResizeObserver((entries?: ResizeObserverEntry[]) => onResize(entries?.[entries.length - 1]));
  ro.observe(el);
  return () => ro.disconnect();
}

/** An element's content box (padding and border out), from the observer's entry
 *  when there is one and from the element itself when there is not. */
export function contentBox(el: Element, entry?: ResizeObserverEntry): { width: number; height: number } {
  if (entry) return entry.contentRect;
  const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
  const px = (v: string | undefined) => parseFloat(v ?? "") || 0;
  return {
    width: el.clientWidth - px(cs?.paddingLeft) - px(cs?.paddingRight),
    height: el.clientHeight - px(cs?.paddingTop) - px(cs?.paddingBottom),
  };
}

/** The width a chart draws at, from `useElementSize(...).w`: the measured width, floored at 320 so a
 *  narrow card never squeezes the plot to nothing, and 640 while nothing is measured (jsdom, or the
 *  first frame). The one place those two numbers live. */
export function chartWidth(measured: number): number {
  return measured > 0 ? Math.max(320, measured) : 640;
}
