import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * The newest pair of lists a picker has sent, for a server that stores the pair
 * whole.
 *
 * Each picker sends BOTH lists with its own change in one of them, taken from the
 * props. Two ticks before the server's broadcast lands both read the same stale
 * props, so the second request replaces the list the first one just saved. The
 * caller reads this ref to build a request and writes `ref.current` with what it
 * sent, synchronously, so the next tick starts from that.
 *
 * The props win again when either changes, which is the broadcast arriving. A
 * render that changes neither leaves a pending send alone: a bare layout effect
 * on every render would put the stale props straight back.
 */
export function useSentPair<A, B>(a: A, b: B): RefObject<{ a: A; b: B }> {
  const ref = useRef({ a, b });
  useLayoutEffect(() => {
    ref.current = { a, b };
  }, [a, b]);
  return ref;
}
