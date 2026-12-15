// "Refresh now" drops every Planning Center cache, the Calendar client's too.
//
// refresh(true) cleared the /services/v2 client's cache and never the Calendar
// client's, which nothing else clears outside tests, so a renamed calendar or tag
// stayed stale for up to fifteen minutes after the operator asked for a clean
// re-pull. The unattended tick (refresh(false)) keeps the static metadata cached.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("refresh-calendar-cache-");

const { stageController } = await import("./stage-controller.js");
const { pcoCalendarService } = await import("./pco-calendar-service.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

const ctl = stageController as unknown as {
  state: Record<string, unknown>;
  refreshServiceWindows: () => Promise<void>;
};

let calendarClears = 0;
let servicesClears = 0;
const realCalendarClear = pcoCalendarService.clearCache.bind(pcoCalendarService);
const realServicesClear = pcoServicesApi.clearCache.bind(pcoServicesApi);
const realWindows = ctl.refreshServiceWindows;

beforeEach(() => {
  calendarClears = 0;
  servicesClears = 0;
  pcoCalendarService.clearCache = () => {
    calendarClears++;
    realCalendarClear();
  };
  pcoServicesApi.clearCache = () => {
    servicesClears++;
    realServicesClear();
  };
  ctl.refreshServiceWindows = async () => {};
  ctl.state = { ...ctl.state, planMode: "manual", planId: null, serviceTypeId: null };
});

afterEach(() => {
  pcoCalendarService.clearCache = realCalendarClear;
  pcoServicesApi.clearCache = realServicesClear;
  ctl.refreshServiceWindows = realWindows;
});

describe("stage controller refresh", () => {
  it("a manual Refresh now clears the Calendar client's cache as well as Services'", async (t) => {
    captureConsole(t, "log");
    await stageController.refresh(true);
    assert.equal(servicesClears, 1);
    assert.equal(calendarClears, 1);
  });

  it("the unattended tick leaves the Calendar cache alone", async (t) => {
    captureConsole(t, "log");
    await stageController.refresh(false);
    assert.equal(servicesClears, 0);
    assert.equal(calendarClears, 0);
  });
});
