// The Updates card warns when the next scheduled auto-update in the coming week
// falls inside a service window. "The coming week" of a weekly schedule set in the
// app zone is seven civil days, not 168 hours: across a fall-back change the
// schedule's next hour is 169 hours away, and for the hour after each scheduled
// time a 168-hour bound missed it, so the warning went blank until the next refresh.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { scheduledTimesThisWeek } from "./auto-apply-gate.js";

const CHICAGO = "America/Chicago";
// Sundays at 03:00 in Chicago. Clocks fall back at 02:00 on Sunday 1 November 2026.
const WEEKLY = { mode: "auto-full", dayOfWeek: 0, hour: 3 } as const;
const THIS_SUNDAY = Date.parse("2026-10-25T08:00:00Z"); // 03:00 CDT
const NEXT_SUNDAY = Date.parse("2026-11-01T09:00:00Z"); // 03:00 CST, 169 h later

describe("the coming week of a weekly auto-update", () => {
  it("still holds next week's hour in the hour after this week's, across a fall-back change", () => {
    assert.deepEqual(scheduledTimesThisWeek(WEEKLY, THIS_SUNDAY + 30 * 60_000, CHICAGO), [NEXT_SUNDAY]);
  });

  it("holds exactly one week's hour in an ordinary week", () => {
    const now = Date.parse("2026-10-18T08:30:00Z"); // 03:30 CDT, a week earlier
    assert.deepEqual(scheduledTimesThisWeek(WEEKLY, now, CHICAGO), [THIS_SUNDAY]);
  });

  it("ends at the same clock time seven days on: next week's hour is not in a week that starts on it", () => {
    assert.deepEqual(scheduledTimesThisWeek(WEEKLY, THIS_SUNDAY, CHICAGO), [THIS_SUNDAY]);
  });
});
