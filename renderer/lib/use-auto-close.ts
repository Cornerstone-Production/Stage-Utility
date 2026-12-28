// use-auto-close.ts: a panel that closes itself after `seconds`, unless somebody is on it.
//
// Somebody is on it while keyboard focus is inside the element, or once the pointer has
// MOVED on it, until the pointer leaves. A finger leaves with every tap, so on touch a tap
// inside holds it until a tap outside. A report opens under the pointer that pressed the
// button that made it, and that must not hold it; nor may a pointermove whose coordinates
// did not change, which a browser sends when the page moves under a still pointer. A press
// inside counts as moving on it. A hold keeps the time left; it never restarts the count.
//
// The interval runs only while the panel is mounted with a number of seconds, so a closed
// panel costs nothing. `null` never closes. Time is counted in steps, not read off a clock:
// a hidden tab that throttles the interval then holds the panel, which is what is wanted,
// and a step of the host clock cannot close it early.

import { useEffect, useRef, useState } from "react";

import { useLatestRef } from "./use-latest-ref";

const STEP_MS = 250;

export function useAutoClose({ seconds, onClose }: { seconds: number | null; onClose: () => void }): {
  ref: React.RefObject<HTMLElement | null>;
  /** Whole seconds left, rounded up. */
  secondsLeft: number;
  /** The share of the time left, from 1 to 0, for a progress line. */
  fractionLeft: number;
  held: boolean;
} {
  const ref = useRef<HTMLElement | null>(null);
  const closeRef = useLatestRef(onClose);
  const [leftMs, setLeftMs] = useState((seconds ?? 0) * 1000);
  const [held, setHeld] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (seconds === null || !el) return;
    let left = seconds * 1000;
    let over = false;
    let at: string | null = null;

    const onPointer = (e: PointerEvent): void => {
      const here = `${e.clientX},${e.clientY}`;
      // The first position seen is not a move: there is nothing to compare it with.
      if (at !== null && here !== at) over = true;
      at = here;
    };
    const onPress = (e: PointerEvent): void => {
      over = e.target instanceof Node && el.contains(e.target);
    };
    const onLeave = (e: PointerEvent): void => {
      // Forgotten: the page may next bring the panel under a pointer resting elsewhere.
      at = null;
      if (e.pointerType !== "touch") over = false;
    };
    el.addEventListener("pointermove", onPointer);
    document.addEventListener("pointerdown", onPress);
    el.addEventListener("pointerleave", onLeave);

    setLeftMs(left);
    const timer = setInterval(() => {
      const on = over || el.contains(document.activeElement);
      if (!on) left -= STEP_MS;
      if (left <= 0) {
        clearInterval(timer);
        closeRef.current();
        return;
      }
      setLeftMs(left);
      setHeld(on);
    }, STEP_MS);

    return () => {
      clearInterval(timer);
      el.removeEventListener("pointermove", onPointer);
      document.removeEventListener("pointerdown", onPress);
      el.removeEventListener("pointerleave", onLeave);
      setHeld(false);
    };
  }, [seconds, closeRef]);

  return {
    ref,
    secondsLeft: Math.ceil(leftMs / 1000),
    fractionLeft: seconds ? leftMs / (seconds * 1000) : 1,
    held,
  };
}
