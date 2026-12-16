import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addDays,
  addZonedDays,
  appTimeZone,
  hostTimeZone,
  isFollowingHostTimeZone,
  isValidTimeZone,
  setAppTimeZone,
  zonedDateKey,
  zonedMinuteOfDay,
  zonedParts,
  startOfZonedDay,
  clockWithDayOf,
  dayUnlessToday,
  zonedTimeNear,
  zonedWallTime,
} from "./app-timezone.js";

// 18:30 America/Chicago on Sunday 2 Aug 2026 — 23:30 UTC the same day.
const EVENING = Date.parse("2026-08-02T23:30:00Z");
// 19:00 America/Chicago — 00:00 UTC on MONDAY. The instant the outage began.
const UTC_ROLLOVER = Date.parse("2026-08-03T00:00:00Z");

describe("zonedParts", () => {
  it("reports the local day, not the UTC one, after midnight UTC", () => {
    const chi = zonedParts(UTC_ROLLOVER, "America/Chicago");
    assert.equal(chi.day, 2, "still Sunday the 2nd in Chicago");
    assert.equal(chi.weekday, 0, "Sunday");
    assert.equal(chi.hour, 19);
    const utc = zonedParts(UTC_ROLLOVER, "UTC");
    assert.equal(utc.day, 3, "already Monday the 3rd in UTC");
    assert.equal(utc.weekday, 1, "Monday");
    assert.equal(utc.hour, 0);
  });

  it("gives midnight hour 0, not 24", () => {
    // The default hour12 cycle formats midnight as "24", which silently breaks
    // every `hour === 0` schedule comparison.
    assert.equal(zonedParts(Date.parse("2026-08-03T05:00:00Z"), "America/Chicago").hour, 0);
  });

  it("falls back to the host zone rather than throwing on a bad zone", () => {
    const p = zonedParts(EVENING, "Not/AZone");
    assert.ok(Number.isFinite(p.year) && p.year > 2000, "must still return usable parts");
  });
});

describe("zonedDateKey", () => {
  it("keeps an evening service on one date across the UTC rollover", () => {
    assert.equal(zonedDateKey(EVENING, "America/Chicago"), "2026-08-02");
    assert.equal(zonedDateKey(UTC_ROLLOVER, "America/Chicago"), "2026-08-02");
    // …which a UTC host would have split in two, and did.
    assert.equal(zonedDateKey(UTC_ROLLOVER, "UTC"), "2026-08-03");
  });

  it("zero-pads to a sortable YYYY-MM-DD", () => {
    assert.equal(zonedDateKey(Date.parse("2026-01-05T18:00:00Z"), "UTC"), "2026-01-05");
  });
});

describe("zonedMinuteOfDay", () => {
  it("measures from local midnight", () => {
    assert.equal(zonedMinuteOfDay(EVENING, "America/Chicago"), 18 * 60 + 30);
    assert.equal(zonedMinuteOfDay(EVENING, "UTC"), 23 * 60 + 30);
  });
});

describe("configuration", () => {
  it("follows the host until told otherwise, and reports that it is", () => {
    setAppTimeZone(null);
    assert.equal(isFollowingHostTimeZone(), true);
    assert.equal(appTimeZone(), hostTimeZone());
  });

  it("uses a configured zone, and ignores an invalid one instead of throwing", () => {
    setAppTimeZone("America/Chicago");
    assert.equal(appTimeZone(), "America/Chicago");
    // A typo in settings must not take the server down — fall back, don't crash.
    setAppTimeZone("Mars/Olympus_Mons");
    assert.equal(appTimeZone(), hostTimeZone());
    setAppTimeZone(null);
  });

  it("validates zone names", () => {
    assert.equal(isValidTimeZone("America/Chicago"), true);
    assert.equal(isValidTimeZone("UTC"), true);
    assert.equal(isValidTimeZone(""), false);
    assert.equal(isValidTimeZone("Mars/Olympus_Mons"), false);
  });
});

describe("startOfZonedDay", () => {
  // Named rather than written inline twice. gitleaks' generic-api-key rule reads
  // a high-entropy string literal sitting inside a call to something ending
  // "Key(" as a credential, and failed the secret scan on this line. A constant
  // is clearer anyway, and beats loosening the scanner repo-wide for a zone name.
  const ZONE = "America/Chicago";

  it("is the inverse of zonedDateKey", () => {
    for (const key of ["2026-01-15", "2026-07-04", "2026-11-01"]) {
      assert.equal(zonedDateKey(startOfZonedDay(key, ZONE), ZONE), key, key);
    }
  });

  it("lands on local midnight, not UTC midnight", () => {
    // 06:00Z in CST. A host-clock implementation returns 00:00Z and puts the
    // whole day six hours early.
    assert.equal(new Date(startOfZonedDay("2026-01-15", "America/Chicago")).toISOString(), "2026-01-15T06:00:00.000Z");
    assert.equal(new Date(startOfZonedDay("2026-07-15", "America/Chicago")).toISOString(), "2026-07-15T05:00:00.000Z");
  });

  it("uses the offset in force ON that date, not the one in force now", () => {
    // A single-pass implementation reads the offset at UTC midnight, which for a
    // spring-forward date can be the wrong side of the change.
    assert.equal(new Date(startOfZonedDay("2026-03-08", "America/Chicago")).toISOString(), "2026-03-08T06:00:00.000Z");
    assert.equal(new Date(startOfZonedDay("2026-03-09", "America/Chicago")).toISOString(), "2026-03-09T05:00:00.000Z");
  });

  it("handles a zone that has no midnight on the day the clocks jump", () => {
    // Santiago springs forward AT midnight: 2026-09-06 begins at 01:00 local.
    // Returning an instant on the 5th would put a whole day one square early.
    const t = startOfZonedDay("2026-09-06", "America/Santiago");
    assert.equal(zonedDateKey(t, "America/Santiago"), "2026-09-06");
  });

  it("is the first 00:00 when the clocks fall back at midnight east of UTC", () => {
    // Gaza's clocks fell back at midnight into 2021-10-29, so the day begins at
    // 21:00Z, its first 00:00. Looking only at the offsets either side of the
    // guess found the second 00:00, at 22:00Z, an hour late.
    assert.equal(new Date(startOfZonedDay("2021-10-29", "Asia/Gaza")).toISOString(), "2021-10-28T21:00:00.000Z");
  });

  it("is the earliest instant whose wall date is the day, on every day of a year in zones that change", () => {
    // Brute force as the oracle: the earliest quarter hour (every offset and every
    // change here is a whole quarter hour) that reads as the date. A day starts
    // between 14h before and 12h after its own UTC midnight.
    const QUARTER = 15 * 60_000;
    for (const [zone, year] of [
      ["America/Chicago", 2026],
      ["Europe/London", 2026],
      ["Asia/Amman", 2021],
      ["Asia/Gaza", 2021],
      ["Australia/Lord_Howe", 2026],
      ["Pacific/Chatham", 2026],
    ] as const) {
      for (let day = 0; day < 365; day++) {
        const key = zonedDateKey(Date.UTC(year, 0, 1 + day, 12), "UTC");
        const utcMidnight = Date.UTC(year, 0, 1 + day);
        let earliest = Number.NaN;
        for (let t = utcMidnight - 15 * 3_600_000; t <= utcMidnight + 13 * 3_600_000; t += QUARTER) {
          if (zonedDateKey(t, zone) === key) {
            earliest = t;
            break;
          }
        }
        assert.equal(startOfZonedDay(key, zone), earliest, `${zone} ${key}`);
      }
    }
  });

  it("refuses an instant, which would be a whole offset out", () => {
    assert.throws(() => startOfZonedDay("2026-01-15T00:00:00Z", "UTC"), /YYYY-MM-DD/);
  });
});

describe("dayUnlessToday and clockWithDayOf: a time that is not today says which day", () => {
  // Friday 27 Nov 2026, 13:00 in Chicago (19:00 UTC).
  const FRIDAY = Date.parse("2026-11-27T19:00:00Z");
  const CHI = "America/Chicago";

  it("says nothing for later the same day, even past midnight UTC", () => {
    // 21:00 Chicago is 03:00 UTC on the Saturday: still Friday where the operator is.
    const tonight = Date.parse("2026-11-28T03:00:00Z");
    assert.equal(dayUnlessToday(tonight, FRIDAY, CHI), null);
    assert.equal(clockWithDayOf(tonight, FRIDAY, CHI), "21:00");
  });

  it("names the weekday within the coming week", () => {
    // Sunday 29 Nov, 13:15 Chicago.
    const sunday = Date.parse("2026-11-29T19:15:00Z");
    assert.equal(dayUnlessToday(sunday, FRIDAY, CHI), "Sunday");
    assert.equal(clockWithDayOf(sunday, FRIDAY, CHI), "13:15 Sunday");
  });

  it("adds the date a week or more out, and for a day already past, where a weekday alone names the wrong week", () => {
    assert.equal(clockWithDayOf(Date.parse("2026-12-06T19:15:00Z"), FRIDAY, CHI), "13:15 Sunday 6 Dec");
    assert.equal(clockWithDayOf(Date.parse("2026-11-26T19:15:00Z"), FRIDAY, CHI), "13:15 Thursday 26 Nov");
  });

  it("is the app's zone's day, not the host's: the same two instants are one day in Chicago and two in Kolkata", () => {
    // 12:00 UTC is Friday in both; 20:00 UTC is still Friday in Chicago and already Saturday in Kolkata.
    const morning = Date.parse("2026-11-27T12:00:00Z");
    const later = Date.parse("2026-11-27T20:00:00Z");
    assert.equal(clockWithDayOf(later, morning, CHI), "14:00");
    assert.equal(clockWithDayOf(later, morning, "Asia/Kolkata"), "01:30 Saturday");
  });
});

describe("zonedWallTime", () => {
  const iso = (ms: number) => new Date(ms).toISOString();

  it("reads a wall time on a date in the zone, to the second", () => {
    assert.equal(iso(zonedWallTime("2026-11-22", 18, 15, 33, "America/Chicago")), "2026-11-23T00:15:33.000Z");
    assert.equal(iso(zonedWallTime("2026-07-15", 9, 0, 0, "America/Chicago")), "2026-07-15T14:00:00.000Z");
  });

  it("takes the first of the two readings on a fall-back date", () => {
    // 1 Nov 2026: 01:30 happens at 06:30Z (CDT) and again at 07:30Z (CST).
    assert.equal(iso(zonedWallTime("2026-11-01", 1, 30, 0, "America/Chicago")), "2026-11-01T06:30:00.000Z");
    // East of UTC too, where both naive guesses land after the change: 02:30
    // happens at 00:30Z (CEST) and again at 01:30Z (CET) on 25 Oct 2026.
    assert.equal(iso(zonedWallTime("2026-10-25", 2, 30, 0, "Europe/Berlin")), "2026-10-25T00:30:00.000Z");
  });

  it("moves a reading in the skipped hour past the gap on a spring-forward date", () => {
    // 8 Mar 2026: 02:30 never happens in Chicago; the clocks go 01:59 -> 03:00.
    // 03:30 CDT, an hour of elapsed time after 01:30 CST.
    assert.equal(iso(zonedWallTime("2026-03-08", 2, 30, 0, "America/Chicago")), "2026-03-08T08:30:00.000Z");
  });
});

describe("zonedTimeNear", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  // 23:50 Chicago on Sat 21 Nov 2026.
  const LATE = Date.parse("2026-11-22T05:50:00Z");

  it("puts a time past midnight on the next day when that is nearer", () => {
    assert.equal(iso(zonedTimeNear(LATE, 0, 10, 0, "America/Chicago")), "2026-11-22T06:10:00.000Z");
  });

  it("keeps a time before midnight on the anchor's own day", () => {
    assert.equal(iso(zonedTimeNear(LATE, 23, 40, 0, "America/Chicago")), "2026-11-22T05:40:00.000Z");
  });

  it("goes back a day when that is nearer", () => {
    // 00:10 Chicago on the 22nd, corrected to 23:55: the evening before.
    const justAfter = Date.parse("2026-11-22T06:10:00Z");
    assert.equal(iso(zonedTimeNear(justAfter, 23, 55, 0, "America/Chicago")), "2026-11-22T05:55:00.000Z");
  });

  it("answers in the zone it is given, not the one it runs in", () => {
    // The same anchor and reading in two zones: 19:00 in Chicago is 01:00Z
    // nearest the anchor; 19:00 in UTC is the previous evening's.
    assert.equal(iso(zonedTimeNear(LATE, 19, 0, 0, "America/Chicago")), "2026-11-22T01:00:00.000Z");
    assert.equal(iso(zonedTimeNear(LATE, 19, 0, 0, "UTC")), "2026-11-21T19:00:00.000Z");
  });
});

describe("addDays: civil date arithmetic", () => {
  it("steps across month, year and leap-day boundaries", () => {
    assert.equal(addDays("2026-03-01", -1), "2026-02-28");
    assert.equal(addDays("2028-03-01", -1), "2028-02-29");
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(addDays("2026-09-08", 0), "2026-09-08");
    assert.equal(addDays("2026-09-08", 7 * 52), "2027-09-07");
  });

  it("is not moved by a clock change: the day after the 7th is the 8th", () => {
    // Chicago springs forward on 8 Mar 2026, so the 8th is 23 hours long.
    assert.equal(addDays("2026-03-07", 1), "2026-03-08");
    assert.equal(addDays("2026-03-08", 1), "2026-03-09");
    assert.equal(addDays("2026-11-01", -1), "2026-10-31");
  });

  it("refuses anything but a bare YYYY-MM-DD", () => {
    assert.throws(() => addDays("2026-03-07T00:00:00Z", 1), /YYYY-MM-DD/);
    assert.throws(() => addDays("", 1), /YYYY-MM-DD/);
  });
});

describe("addZonedDays", () => {
  it("is the same clock time n civil days on, across a clock change", () => {
    // 03:30:12.5 CDT on 25 Oct; a week on is 03:30:12.5 CST, 169 hours later.
    const now = Date.parse("2026-10-25T08:30:12.500Z");
    assert.equal(addZonedDays(now, 7, "America/Chicago"), Date.parse("2026-11-01T09:30:12.500Z"));
    // And 167 hours across spring-forward.
    assert.equal(addZonedDays(Date.parse("2026-03-01T09:00:00Z"), 7, "America/Chicago"), Date.parse("2026-03-08T08:00:00Z"));
  });

  it("is n times 24 hours in a week with no change", () => {
    assert.equal(addZonedDays(EVENING, 7, "America/Chicago"), EVENING + 7 * 86_400_000);
    assert.equal(addZonedDays(EVENING, -1, "America/Chicago"), EVENING - 86_400_000);
  });
});
