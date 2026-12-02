import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  DEFAULT_HOUR_CYCLE,
  clockOptions,
  clockParts,
  displayHourCycle,
  formatClock,
  displayTimeZone,
  formatDate,
  formatDateTime,
  setDisplayHourCycle,
  setDisplayTimeZone,
  viewerZone,
} from "./clock-format.js";

// 20:45:30 — an evening instant, because that is where 12h and 24h diverge.
const EVENING = new Date(2026, 0, 1, 20, 45, 30).getTime();

// Assertions are on PROPERTIES, not on exact strings: the separator and the
// AM/PM marker come from whatever locale the machine running this is set to,
// and a test that hard-codes "8:45:30 PM" fails on a box set to de-DE for a
// reason that has nothing to do with the code.

afterEach(() => {
  // The module holds one value for the whole app; a test that leaves it set
  // would decide the result of the next one.
  setDisplayHourCycle(DEFAULT_HOUR_CYCLE);
  setDisplayTimeZone(null);
});

describe("the app's clock format", () => {
  test("defaults to 24-hour", () => {
    assert.equal(DEFAULT_HOUR_CYCLE, "24h");
    assert.equal(displayHourCycle(), "24h");
  });

  test("takes either cycle", () => {
    setDisplayHourCycle("12h");
    assert.equal(displayHourCycle(), "12h");
    setDisplayHourCycle("24h");
    assert.equal(displayHourCycle(), "24h");
  });

  test("junk from an older or newer build falls back rather than sticking", () => {
    // StageState is whatever the server sent. A downgrade, or a hand-edited
    // settings file, must not leave every clock in the app formatting on a
    // string nothing understands.
    setDisplayHourCycle("13h" as never);
    assert.equal(displayHourCycle(), "24h");
    setDisplayHourCycle(undefined);
    assert.equal(displayHourCycle(), "24h");
    setDisplayHourCycle(null);
    assert.equal(displayHourCycle(), "24h");
  });
});

describe("formatting a time of day", () => {
  test("24-hour shows the evening hour as 20 and no meridiem", () => {
    setDisplayHourCycle("24h");
    const out = formatClock(EVENING);
    assert.match(out, /20/, `expected a 24-hour reading, got ${out}`);
    assert.doesNotMatch(out, /[AP]\.?M\.?/i, `24-hour should carry no meridiem, got ${out}`);
  });

  test("12-hour shows the same instant as 8, with a meridiem", () => {
    setDisplayHourCycle("12h");
    const out = formatClock(EVENING);
    assert.match(out, /\b8\b/, `expected a 12-hour reading, got ${out}`);
    assert.match(out, /[AP]\.?M\.?/i, `12-hour should carry a meridiem, got ${out}`);
  });

  test("seconds are off unless asked for", () => {
    setDisplayHourCycle("24h");
    assert.doesNotMatch(formatClock(EVENING), /30/);
    assert.match(formatClock(EVENING, { seconds: true }), /30/);
  });

  test("an explicit cycle overrides the app setting", () => {
    // What the clock object in a custom layout relies on: a clock deliberately
    // set to 24h on a wall must not flip because the operator app changed.
    setDisplayHourCycle("12h");
    assert.match(formatClock(EVENING, { hourCycle: "24h" }), /20/);
  });

  test("a zone renders in that zone, not the viewer's", () => {
    setDisplayHourCycle("24h");
    const utc = formatClock(Date.UTC(2026, 0, 1, 3, 5, 0), { timeZone: "UTC" });
    assert.match(utc, /03/, `expected 03:05 UTC, got ${utc}`);
  });

  test("an unparseable time is blank, not 'Invalid Date'", () => {
    // These land in table cells and status lines, where blank reads as "not
    // known yet" — which is what it means.
    assert.equal(formatClock(null), "");
    assert.equal(formatClock(undefined), "");
    assert.equal(formatClock("not a date"), "");
    assert.equal(formatClock(Number.NaN), "");
  });

  test("a bad zone from a saved layout still prints a time", () => {
    // Intl THROWS on an unknown timeZone. A layout saved with a zone this
    // build's ICU does not carry would otherwise take down the whole panel.
    const out = formatClock(EVENING, { timeZone: "Mars/Olympus_Mons" });
    assert.notEqual(out, "", "a bad zone blanked the clock instead of falling back");
    assert.match(out, /20/);
  });
});

describe("the Intl options", () => {
  test("24-hour pads the hour so the width does not jump", () => {
    // 09:05 becoming 9:05 an hour later shifts everything beside it on a strip
    // that is meant to hold still.
    assert.equal(clockOptions({ hourCycle: "24h" }).hour, "2-digit");
    assert.equal(clockOptions({ hourCycle: "24h" }).hour12, false);
  });

  test("12-hour does not, because nobody writes 08:45 PM", () => {
    assert.equal(clockOptions({ hourCycle: "12h" }).hour, "numeric");
    assert.equal(clockOptions({ hourCycle: "12h" }).hour12, true);
  });

  test("a clock that names no zone gets the app's; one that names a zone keeps it", () => {
    setDisplayTimeZone({ timezone: "Pacific/Auckland" });
    assert.equal(clockOptions({}).timeZone, "Pacific/Auckland");
    assert.equal(clockOptions({ timeZone: null }).timeZone, "Pacific/Auckland");
    assert.equal(clockOptions({ timeZone: "UTC" }).timeZone, "UTC");
  });
});

describe("splitting the seconds off, for the context bar's fit ladder", () => {
  // The bar hides the seconds at level 1 without reformatting the rest. It can
  // only do that if the split is exact — and "exact" has to mean both cycles,
  // because in 12h the day period comes AFTER the seconds, so the naive
  // implementation (cut the string at the last colon) leaves "8:45 PM" reading
  // "8:45:30" with " PM" orphaned onto the wrong side.
  const AT = Date.parse("2026-08-14T20:45:30.000Z");
  const ZONE = "UTC";

  for (const cycle of ["24h", "12h"] as const) {
    test(`THE GUARD: head + seconds + tail is exactly the full clock (${cycle})`, () => {
      const p = clockParts(AT, { hourCycle: cycle, timeZone: ZONE });
      assert.equal(
        p.head + p.seconds + p.tail,
        formatClock(AT, { seconds: true, hourCycle: cycle, timeZone: ZONE }),
        "the split does not reassemble into the clock it came from",
      );
    });

    test(`and head + tail is exactly the clock without seconds (${cycle})`, () => {
      // The other half, and the one that matters on screen: what is LEFT once
      // the seconds are hidden has to be a clock, not a clock with a dangling
      // colon or a lost " PM".
      const p = clockParts(AT, { hourCycle: cycle, timeZone: ZONE });
      assert.equal(
        p.head + p.tail,
        formatClock(AT, { seconds: false, hourCycle: cycle, timeZone: ZONE }),
        "hiding the seconds leaves something that is not the app's own clock",
      );
    });

    test(`the seconds carry their own separator (${cycle})`, () => {
      const p = clockParts(AT, { hourCycle: cycle, timeZone: ZONE });
      assert.match(p.seconds, /^\D?30$/, `seconds were ${JSON.stringify(p.seconds)}`);
      assert.doesNotMatch(p.head, /:\s*$/, "the separator was left behind on the head");
    });
  }

  test("12-hour keeps the day period on the tail, where it belongs", () => {
    const p = clockParts(AT, { hourCycle: "12h", timeZone: ZONE });
    assert.match(p.tail, /(AM|PM)/i, `tail was ${JSON.stringify(p.tail)}`);
  });

  test("nothing to format is three empty strings, not the word Invalid", () => {
    assert.deepEqual(clockParts(null), { head: "", seconds: "", tail: "" });
    assert.deepEqual(clockParts("not a time"), { head: "", seconds: "", tail: "" });
  });
});

// Two app zones on opposite sides of UTC, so no machine's own zone can satisfy
// both by luck: a test that passes only where the host happens to be in the zone
// it asserts is green on one runner and red on the next.
describe("the app's zone is where a clock is drawn when none is named", () => {
  const AT = Date.parse("2026-08-14T20:45:30.000Z");
  const west = { timezone: "America/Los_Angeles" } as const; // UTC-7 in August
  const east = { timezone: "Pacific/Auckland" } as const; // UTC+12 in August

  test("the set zone wins over the machine this runs on, in both directions", () => {
    setDisplayHourCycle("24h");
    setDisplayTimeZone(west);
    assert.equal(formatClock(AT), "13:45");
    setDisplayTimeZone(east);
    assert.equal(formatClock(AT), "08:45");
  });

  test("an unset zone follows the SERVER's host zone, not this browser's", () => {
    setDisplayHourCycle("24h");
    setDisplayTimeZone({ timezone: null, hostTimezone: "Pacific/Auckland" });
    assert.equal(formatClock(AT), "08:45");
    setDisplayTimeZone({ timezone: null, hostTimezone: "America/Los_Angeles" });
    assert.equal(formatClock(AT), "13:45");
  });

  test("before state arrives, or with neither zone known, it is the viewer's own", () => {
    assert.equal(displayTimeZone(), viewerZone());
    setDisplayTimeZone({ timezone: null });
    assert.equal(displayTimeZone(), viewerZone());
  });

  test("a zone this browser cannot resolve is ignored rather than thrown from every clock", () => {
    setDisplayTimeZone({ timezone: "Not/AZone" });
    assert.equal(displayTimeZone(), viewerZone());
    assert.notEqual(formatClock(AT), "");
  });

  test("a call that asks for the viewer's zone gets it", () => {
    setDisplayHourCycle("24h");
    setDisplayTimeZone(east);
    const machine = Intl.DateTimeFormat().resolvedOptions().timeZone;
    assert.equal(viewerZone(), machine);
    assert.equal(formatClock(AT, { timeZone: viewerZone() }), formatClock(AT, { timeZone: machine }));
    assert.equal(clockOptions({ timeZone: viewerZone() }).timeZone, viewerZone());
  });

  test("an invalid zone on one clock falls back to the APP's zone", () => {
    setDisplayHourCycle("24h");
    setDisplayTimeZone(west);
    assert.equal(formatClock(AT, { timeZone: "Not/AZone" }), "13:45");
  });

  test("the date beside a time comes from the same zone as the time", () => {
    setDisplayHourCycle("24h");
    // 08:45 on the 15th in Auckland, 13:45 on the 14th in Los Angeles.
    setDisplayTimeZone(east);
    assert.equal(formatDate(AT, { day: "numeric" }), "15");
    setDisplayTimeZone(west);
    assert.equal(formatDate(AT, { day: "numeric" }), "14");
    assert.equal(formatDate(AT, { day: "numeric" }, { timeZone: "Pacific/Auckland" }), "15");
  });

  test("a full stamp follows the app's hour cycle, not the browser's", () => {
    setDisplayTimeZone(west);
    setDisplayHourCycle("24h");
    assert.match(formatDateTime(AT), /13:45:30$/);
    setDisplayHourCycle("12h");
    assert.match(formatDateTime(AT), /1:45:30\s?PM$/i);
  });

  test("nothing to format is empty, not Invalid Date", () => {
    assert.equal(formatDate(null, { day: "numeric" }), "");
    assert.equal(formatDate("not a time", { day: "numeric" }), "");
    assert.equal(formatDateTime(undefined), "");
  });
});
