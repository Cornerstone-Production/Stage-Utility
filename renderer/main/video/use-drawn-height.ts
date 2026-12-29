// renderer/main/video/use-drawn-height.ts — how many device pixels tall an
// element is drawn: its box after every transform above it, times the display's
// pixel ratio. A layout is laid out at its own canvas size and scaled to the
// window, so the element's own height says nothing about what it covers. Null
// while it has no box.

import { useLayoutEffect, useState, type RefObject } from "react";

import { observeResize } from "../../lib/use-element-size";

/** A scale change moves no box, so no observer hears it; it follows a window
 *  resize, a render later. Long enough for that, and for a drag to settle. */
export const REMEASURE_MS = 250;

export function useDrawnHeight(ref: RefObject<Element | null>): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => setHeight(Math.round(el.getBoundingClientRect().height * window.devicePixelRatio) || null);
    measure();
    const stop = observeResize(el, measure);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(measure, REMEASURE_MS);
    };
    window.addEventListener("resize", later);
    return () => {
      stop();
      window.removeEventListener("resize", later);
      clearTimeout(timer);
    };
  }, [ref]);
  return height;
}
