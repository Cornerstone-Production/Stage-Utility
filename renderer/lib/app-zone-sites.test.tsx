// The places that print a time or a date of an INSTANT draw it in the app's zone.
//
// Each of these read the browser's zone, or the browser's hour cycle, while the
// rest of the page read the app's: a venue set to Chicago, a kiosk in UTC, and the
// History page, the screens list and the update card each telling a different
// evening. The app's clock lives in clock-format; these are its callers.
//
// Two app zones on opposite sides of UTC in every test, so no host zone can
// satisfy both by luck. The instant is 20:45:30 UTC, which is 13:45 on the 14th
// in Los Angeles and 08:45 on the 15th in Auckland: the date AND the time differ.
// Not unit-tested here, because jsdom cannot show them: where the strings sit and
// how they fit. Those are driven in a browser.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const { setDisplayHourCycle, setDisplayTimeZone } = await import("./clock-format.js");
const { fmtTime } = await import("../settings/sections/overview-data.js");
const { fmtDate } = await import("../main/use-baptism-state.js");
const { lastSeenText } = await import("../app/home/attention/sources/screen-offline.js");
const { savedOn } = await import("../app/mic-slots/saved-layouts.js");
const { recordedServiceLabel } = await import("../editor/inspector.js");
const { buildLabel } = await import("./build-label.js");
const { renderBarItem } = await import("../app/bar-strip.js");
const { cleanup, render } = await import("@testing-library/react");
const React = await import("react");

after(() => {
  cleanup();
  teardown();
});
afterEach(() => {
  setDisplayHourCycle(null);
  setDisplayTimeZone(null);
});

const AT_ISO = "2026-08-14T20:45:30.000Z";
const AT = Date.parse(AT_ISO);
const LA = { timezone: "America/Los_Angeles" } as const; // UTC-7 in August
const AKL = { timezone: "Pacific/Auckland" } as const; // UTC+12 in August

/** Run `read` under each zone; return what each said, for one assertion on both. */
function inBoth<T>(read: () => T): { la: T; akl: T } {
  setDisplayTimeZone(LA);
  const la = read();
  setDisplayTimeZone(AKL);
  return { la, akl: read() };
}

describe("History's service times", () => {
  test("fmtTime reads the app zone and the app's hour cycle", () => {
    setDisplayHourCycle("24h");
    assert.deepEqual(inBoth(() => fmtTime(AT_ISO)), { la: "13:45", akl: "08:45" });
  });
});

describe("a baptism session's start", () => {
  test("the date and the time come from the same zone", () => {
    setDisplayHourCycle("24h");
    const { la, akl } = inBoth(() => fmtDate(AT_ISO));
    assert.match(la, /14.* · 13:45$/, la);
    assert.match(akl, /15.* · 08:45$/, akl);
  });
});

describe("the screens list's last-seen text, once it is more than a day old", () => {
  test("names the weekday and time in the app's zone and hour cycle", () => {
    setDisplayHourCycle("24h");
    const now = AT + 3 * 24 * 3600_000;
    const { la, akl } = inBoth(() => lastSeenText(AT, now));
    assert.match(la, /^last seen Fri,? 13:45$/, la);
    assert.match(akl, /^last seen Sat,? 08:45$/, akl);
  });

  test("and follows a 12-hour setting instead of the browser's", () => {
    setDisplayHourCycle("12h");
    setDisplayTimeZone(LA);
    assert.match(lastSeenText(AT, AT + 3 * 24 * 3600_000), /^last seen Fri,? 1:45\s?PM$/i);
  });
});

describe("a saved Mic slots layout's date", () => {
  test("is the day it was saved on the app's calendar", () => {
    const { la, akl } = inBoth(() => savedOn(AT_ISO));
    assert.match(la, /14/, la);
    assert.match(akl, /15/, akl);
    assert.equal(savedOn("not a date"), "");
  });
});

describe("the people graph's recorded-service picker", () => {
  test("labels a service with its date and time in the app's zone", () => {
    setDisplayHourCycle("24h");
    const { la, akl } = inBoth(() => recordedServiceLabel({ startedAt: AT_ISO, serviceTypeName: "Sunday" }));
    assert.match(la, /14 13:45 — Sunday$|14.*13:45 — Sunday$/, la);
    assert.match(akl, /15.*08:45 — Sunday$/, akl);
    assert.doesNotMatch(recordedServiceLabel({ startedAt: AT_ISO, serviceTypeName: null }), /—/);
  });
});

describe("the sidebar's build label", () => {
  test("dates the build on the app's calendar", () => {
    const status = { version: "1.2.3", currentDate: AT_ISO } as never;
    const { la, akl } = inBoth(() => buildLabel(status));
    assert.match(la, /14/, la);
    assert.match(akl, /15/, akl);
    assert.equal(buildLabel({ version: "1.2.3", currentDate: "garbage" } as never), "v1.2.3");
  });
});

describe("the context bar's clock", () => {
  test("is drawn in the app's zone", () => {
    setDisplayHourCycle("24h");
    const draw = () => {
      cleanup();
      const ctx = { state: {}, bar: {}, now: AT } as never;
      const { container } = render(React.createElement("div", null, renderBarItem("clock", ctx)));
      return (container.textContent ?? "").trim();
    };
    assert.deepEqual(inBoth(draw), { la: "13:45:30", akl: "08:45:30" });
  });
});
