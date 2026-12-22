// renderer/main/video/use-on-screen.ts — true while the element is on screen and
// the page is visible. Going false waits `teardownMs`, so scrolling past or a
// brief tab switch does not tear a session down and rebuild it. A browser with
// no IntersectionObserver (a Ross Ultritouch panel's) cannot say, so the element
// counts as on screen: the video plays rather than the widget throwing on mount.

import { useEffect, useState, type RefObject } from "react";

export function useOnScreen(ref: RefObject<Element | null>, teardownMs: number): boolean {
  const observable = typeof IntersectionObserver !== "undefined";
  const [shown, setShown] = useState(!observable);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let intersecting = !observable;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      const now = intersecting && document.visibilityState === "visible";
      clearTimeout(timer);
      if (now) setShown(true);
      else timer = setTimeout(() => setShown(false), teardownMs);
    };
    // A batch is oldest first: the last entry is where the element is now.
    const io = observable ? new IntersectionObserver((entries) => { intersecting = entries[entries.length - 1]?.isIntersecting ?? false; update(); }) : null;
    io?.observe(el);
    document.addEventListener("visibilitychange", update);
    return () => { io?.disconnect(); document.removeEventListener("visibilitychange", update); clearTimeout(timer); };
  }, [ref, teardownMs, observable]);
  return shown;
}
