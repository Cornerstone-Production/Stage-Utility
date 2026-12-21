// use-now.ts — a clock a component re-reads on an interval, so text measured against "now"
// ("checked 4 s ago", which plans are still upcoming) moves on without a change of its own.

import { useEffect, useState } from "react";

/** How far past a boundary a tick is aimed, so it lands after the boundary and never a hair before
 *  it (a timer can fire a millisecond early) where the clock would still read the old second. */
export const TICK_MARGIN_MS = 10;

/**
 * Call `fn` just after every multiple of `everyMs` on `clock`, and return the cancel.
 *
 * `setInterval` counts from whenever the page mounted, so a perfectly corrected clock changed its
 * second up to a second late, by a different amount on every load. A chain of timeouts is aimed at
 * the boundary and re-aimed after each tick, so it neither starts out of phase nor creeps.
 */
export function tickOnBoundary(clock: () => number, everyMs: number, fn: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => {
    timer = setTimeout(() => {
      fn();
      arm();
    }, everyMs - (clock() % everyMs) + TICK_MARGIN_MS);
  };
  arm();
  return () => clearTimeout(timer);
}

/**
 * `clock()` now, and again every `everyMs`. The caller names its clock, because the default once
 * picked the wrong one: `Date.now` for a date the server decides (use `useServerNow`), or
 * `() => performance.now()` for an elapsed time, which a step of the host clock must not move
 * (performance.now passed bare is called unbound and throws). Always ticking, so it is never more
 * than one interval stale when something first reads it.
 */
export function useNow(everyMs: number, clock: () => number): number {
  const [now, setNow] = useState(clock);
  useEffect(() => {
    return tickOnBoundary(clock, everyMs, () => setNow(clock()));
  }, [everyMs, clock]);
  return now;
}
