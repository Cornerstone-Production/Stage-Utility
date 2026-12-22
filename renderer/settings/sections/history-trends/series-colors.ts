// series-colors.ts — one colour per service type, and it does not move.
//
// Assigned by service type id, first come, and persisted. The tile order
// re-sorts with the measure and the week, so a colour taken from it would change
// what it means between two glances (one type was blue on Attendance and green
// on Sound); a colour that moves is worse than none.

import { isRecord } from "@main/types/is-record";
import { readStored, storeFailure } from "../../../lib/safe-storage";

/** The palette, in the order it is handed out. Theme tokens only: a literal would
 *  not follow a theme override. */
export const TREND_COLORS = [
  // The mockup's order. Green leads because the weekend service leads and green is what attendance
  // is drawn in everywhere else in this tab.
  "var(--color-green-9)",
  "var(--color-accent)",
  "var(--color-warn-11)",
  // The neutral is the fourth type's; anything past that cycles.
  "var(--color-fg-muted)",
] as const;

/** Where the assignment lives, per browser. */
export const TREND_COLOR_KEY = "history:trendColors";

/** A service type id to its palette INDEX, not its colour: a palette that gains a
 *  token needs no migration, and a stored value validates as a number. */
export type ColorAssignment = Record<string, number>;

/**
 * `existing` plus an index for every id in `ids` that has none. Pure: the caller
 * decides whether it changed and whether to write it.
 *
 *  1. An id that already has an index KEEPS it, whatever the measure, sort or
 *     gap in recording.
 *  2. A new id takes the lowest palette index nothing holds, so two types get the
 *     two most distinct colours.
 *  3. Once every index is taken they cycle: two types sharing a colour is a
 *     legibility problem, a type drawn in `undefined` is a bug.
 */
export function assignColorIndexes(existing: ColorAssignment, ids: readonly string[]): ColorAssignment {
  const next: ColorAssignment = { ...existing };
  for (const id of ids) {
    if (typeof next[id] === "number") continue;
    const taken = new Set(Object.values(next));
    let index = TREND_COLORS.findIndex((_, i) => !taken.has(i));
    // Rule 3. `taken.size`, not the count of ids: an id assigned on an earlier
    // pass and no longer present still holds its index.
    if (index < 0) index = taken.size % TREND_COLORS.length;
    next[id] = index;
  }
  return next;
}

/** The colour for an assigned index. Out-of-range wraps, so a store hand-edited to
 *  `{"x": 99}` draws a line, not a crash. */
export function colorForIndex(index: number): string {
  const n = TREND_COLORS.length;
  return TREND_COLORS[((Math.trunc(index) % n) + n) % n];
}

/** The stored assignment, with anything that is not a number dropped. An
 *  unreadable store gives an empty map: the assignment is derived from the ids on
 *  screen, not operator data, so nothing is lost. */
export function readColorAssignment(): ColorAssignment {
  return readStored<ColorAssignment>(
    TREND_COLOR_KEY,
    (raw) => {
      if (!raw) return {};
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return {};
      const out: ColorAssignment = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "number" && Number.isFinite(v)) out[k] = Math.trunc(v);
      }
      return out;
    },
    {},
  );
}

/** Persist an assignment. Returns the failure so the caller can log it: colours
 *  that move every reload then have a `[history]` line saying why. */
export function writeColorAssignment(map: ColorAssignment): Error | null {
  return storeFailure(TREND_COLOR_KEY, JSON.stringify(map));
}
