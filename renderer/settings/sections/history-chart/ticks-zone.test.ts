// The History chart's axis and the Trends milestones are placed in the app's zone.
//
// Ticks stepped from the BROWSER's midnight, and milestones placed at it, sat
// five or six hours off the services they were drawn under on a kiosk in UTC, and
// stepped by 7 * 24h so they drifted an hour across a clock change. Two app zones
// on opposite sides of UTC, so no host zone satisfies both by luck.

import { strict as assert } from "node:assert";
import { afterEach, describe, test } from "node:test";

import { zonedDateKey, zonedMinuteOfDay } from "@main/services/app-timezone";
import { setDisplayTimeZone } from "../../../lib/clock-format.js";
import { dayStartMs } from "../history-trends/trends.js";
import { dateTicks } from "./geometry.js";

afterEach(() => setDisplayTimeZone(null));

const LA = { timezone: "America/Los_Angeles" } as const; // UTC-7 in August
const AKL = { timezone: "Pacific/Auckland" } as const; // UTC+12 in August

function inBoth<T>(read: () => T): { la: T; akl: T } {
  setDisplayTimeZone(LA);
  const la = read();
  setDisplayTimeZone(AKL);
  return { la, akl: read() };
}

describe("Trends: a milestone's day starts where the church is", () => {
  test("dayStartMs is that zone's midnight, whatever zone the browser is in", () => {
    const { la, akl } = inBoth(() => dayStartMs("2026-08-14"));
    assert.equal(new Date(la).toISOString(), "2026-08-14T07:00:00.000Z");
    assert.equal(new Date(akl).toISOString(), "2026-08-13T12:00:00.000Z");
    assert.ok(Number.isNaN(dayStartMs("2026-02-31")));
  });

  test("a day across a clock change is still midnight (Chicago, the day after fall-back)", () => {
    assert.equal(new Date(dayStartMs("2026-11-02", "America/Chicago")).toISOString(), "2026-11-02T06:00:00.000Z");
  });
});

describe("the history chart's date ticks", () => {
  // Mon 7 Sep 2026 12:00Z across to 12 weeks later, which takes in both the
  // fall-back change in Chicago (1 Nov) and the spring-forward in Auckland (27 Sep).
  const start = Date.parse("2026-09-07T12:00:00Z");
  const end = start + 12 * 7 * 24 * 3600_000;

  for (const zone of ["America/Chicago", "Pacific/Auckland", "Asia/Kolkata"]) {
    test(`every tick is a midnight in ${zone}, weekly, the first at or after the start`, () => {
      const ticks = dateTicks(start, end, zone);
      assert.ok(ticks.length >= 10, `too few ticks: ${ticks.length}`);
      assert.ok(ticks[0]! >= start);
      for (const t of ticks) assert.equal(zonedMinuteOfDay(t, zone), 0, `${new Date(t).toISOString()} is not a midnight in ${zone}`);
      for (let i = 1; i < ticks.length; i++) {
        const days = (Date.parse(zonedDateKey(ticks[i]!, zone)) - Date.parse(zonedDateKey(ticks[i - 1]!, zone))) / 86_400_000;
        assert.equal(days, 7, `ticks ${i - 1} and ${i} are ${days} civil days apart`);
      }
    });
  }

  test("with no zone passed it uses the app's", () => {
    setDisplayTimeZone(AKL);
    assert.deepEqual(dateTicks(start, end), dateTicks(start, end, "Pacific/Auckland"));
    setDisplayTimeZone(LA);
    assert.deepEqual(dateTicks(start, end), dateTicks(start, end, "America/Los_Angeles"));
  });
});
