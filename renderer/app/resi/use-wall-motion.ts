// use-wall-motion.ts: the preview wall travels to its new shape when a picture is made
// large, another is, or all of them come back, at the pace of the Screens panel's slide.
//
// useSlideOnMove carries a card that only moves. Here a picture also changes size and the
// card's height with it, and a press part way through starts from where things are on
// screen. Only transforms and the wall's height change, on the same elements, so a preview
// that is playing plays on.

import { useLayoutEffect, useRef, type RefObject } from "react";

import { prefersReducedMotion } from "../../lib/reduced-motion";

interface Seen {
  height: number;
  at: Map<HTMLElement, DOMRect>;
}

/** What travels, each marked `data-wall`: "picture" is scaled, "caption" only moves. */
const parts = (wall: HTMLElement): HTMLElement[] => [...wall.querySelectorAll<HTMLElement>("[data-wall]")];

/** A motion token in milliseconds: the built CSS may write 260ms as .26s. */
function tokenMs(value: string): number {
  return parseFloat(value) * (value.trim().endsWith("ms") ? 1 : 1000);
}

/**
 * @param wall   the grid of tiles.
 * @param shape  changes when the tiles are laid out afresh.
 * @returns to be called just before `shape` changes. Without it the wall jumps, as it
 *          should when a device comes or goes.
 */
export function useWallMotion(wall: RefObject<HTMLElement | null>, shape: unknown): () => void {
  const seen = useRef<Seen | null>(null);
  const running = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    const el = wall.current;
    const from = seen.current;
    seen.current = null;
    // The new places are measured at rest.
    for (const a of running.current) a.cancel();
    running.current = [];
    if (!el || !from) return;
    const css = getComputedStyle(el);
    const timing = { duration: tokenMs(css.getPropertyValue("--motion-settled")), easing: css.getPropertyValue("--motion-ease").trim() };
    // Every place is read before anything moves.
    const height = el.getBoundingClientRect().height;
    const moves = parts(el).flatMap((part) => {
      const was = from.at.get(part);
      const now = part.getBoundingClientRect();
      return was && now.width ? [{ part, was, now }] : [];
    });
    running.current = moves.map(({ part, was, now }) => {
      const scale = part.dataset.wall === "picture" ? was.width / now.width : 1;
      // The one that grows passes over the others.
      const layer = scale < 1 ? { zIndex: 1 } : {};
      return part.animate(
        [
          { ...layer, transformOrigin: "0 0", transform: `translate(${was.left - now.left}px, ${was.top - now.top}px) scale(${scale})` },
          { ...layer, transformOrigin: "0 0", transform: "none" },
        ],
        timing,
      );
    });
    running.current.push(el.animate([{ height: `${from.height}px` }, { height: `${height}px` }], timing));
  }, [wall, shape]);

  return () => {
    const el = wall.current;
    if (!el || prefersReducedMotion()) return;
    seen.current = { height: el.getBoundingClientRect().height, at: new Map(parts(el).map((p) => [p, p.getBoundingClientRect()])) };
  };
}
