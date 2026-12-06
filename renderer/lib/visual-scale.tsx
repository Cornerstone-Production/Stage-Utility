// visual-scale.tsx — the `transform: scale()` a subtree is drawn at.
//
// A transform changes what is drawn and never a box's layout size, so a
// ResizeObserver cannot see it. Anything that sizes itself from what is on screen
// (a slot photo asking the proxy for pixels) reads this to know the scale changed.
// Each scaled container wraps what it scales in <VisualScale>.

import { createContext, useContext, type ReactNode } from "react";

const VisualScaleContext = createContext(1);

/** The product of every scale() above this point. 1 outside any scaled container. */
export function useVisualScale(): number {
  return useContext(VisualScaleContext);
}

/** Provide `scale` to everything inside, multiplied into any scale already above. */
export function VisualScale({ scale, children }: { scale: number; children: ReactNode }) {
  const outer = useVisualScale();
  return <VisualScaleContext.Provider value={outer * scale}>{children}</VisualScaleContext.Provider>;
}

/** Event an owner dispatches on a same-origin iframe's window after scaling the frame. */
export const FRAME_SCALE_EVENT = "su-frame-scale";
