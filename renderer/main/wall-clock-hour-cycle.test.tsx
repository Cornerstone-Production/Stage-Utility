// The wall clock on every display view follows the app's 12h/24h setting, in the
// app's time zone.
//
// Four views drew their own clock from `getHours()`: always 12-hour, in the
// viewer's zone, whatever the operator had chosen. A venue set to 24h read
// "02:05 PM" on the ServiceCue, Dashboard, Stage display and SPL rundown screens
// and "14:05" everywhere else.
//
// The zone is pinned to one a long way from any host's (Pacific/Kiritimati,
// UTC+14), so a view that still formats in the host's zone cannot pass by
// coincidence on a machine that happens to sit there. NOTHING BELOW PASSES A DOM
// NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test, type TestContext } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, settle } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { idleReads } from "../test-fixtures/idle-reads.js";
import { DEFAULT_STAGE_STATE } from "./test-render-ctx.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();

/** 14:05:09 UTC, which is 04:05:09 the next day in Kiritimati. */
const NOW = Date.parse("2026-08-14T14:05:09.000Z");
const ZONE = "Pacific/Kiritimati";

let hourCycle: "12h" | "24h" = "24h";
/** What the operator set; null is "follow the server's host clock", which the state carries as hostTimezone. */
let zoneSetting: string | null = ZONE;

const RUNDOWN: ServiceCueRundownDTO = {
  serviceTypeId: "st1",
  planId: "p1",
  planTitle: "Sunday",
  planSeriesTitle: null,
  planDates: null,
  items: [],
  noteCategories: [],
  serviceTimes: [],
  timeZone: null,
  isActivePlan: true,
  isDefaultPlan: true,
};

fakeNetwork({
  ...idleReads("GET /api/pco/live", "GET /api/pco/plan-items", "GET /api/prodcom/transcript", "GET /api/propresenter/status", "GET /api/spl/metrics"),
  "GET /api/spl/history/current": null,
  "GET /api/servicecue/layouts": [],
  "GET /api/servicecue/roles": [],
  "GET /api/servicecue/rundown?serviceTypeId": RUNDOWN,
  "GET /api/state": () => ({ ...DEFAULT_STAGE_STATE, hourCycle, timezone: zoneSetting, hostTimezone: ZONE, pcoConfigured: true, serviceTypeId: "st1", planId: "p1" }),
});
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, act } = await appProviders();
const React = (await import("react")).default;
const { ServiceCue } = await import("./servicecue-view.js");
const { DashboardView } = await import("./dashboard-view.js");
const { StageDisplayView } = await import("./stage-display-view.js");
const { SplRundownView } = await import("./spl-rundown-view.js");
const { __resetForTests: resetStageState } = await import("./use-stage-state.js");
const { __resetReplayCacheForTests: resetReplayCache } = await import("../lib/api.js");
const { setDisplayHourCycle, setDisplayTimeZone } = await import("../lib/clock-format.js");

/** A day period right after a digit; the views put the seconds and the period in separate spans, so there is no word boundary to match. */
const DAY_PERIOD = /\d\s?[AP]M/;

beforeEach((t) => {
  (t as TestContext).mock.timers.enable({ apis: ["Date"], now: NOW });
});
afterEach(async () => {
  resetStageState();
  resetReplayCache();
  setDisplayHourCycle(null);
  setDisplayTimeZone(null);
  zoneSetting = ZONE;
  await settle();
});
after(async () => {
  await settle();
  teardown();
});

const VIEWS = {
  "ServiceCue": () => React.createElement(ServiceCue, { showHeader: true }),
  "Dashboard": () => React.createElement(DashboardView, { interactive: true }),
  "Stage display": () => React.createElement(StageDisplayView, { interactive: true }),
  "SPL rundown": () => React.createElement(SplRundownView, { displayId: "d1" }),
} as const;

/** Mount the view and return what the page says once `expected` is on it: the
 *  clock draws a read behind the first paint, and how many turns that takes is
 *  the machine's business. */
async function textOf(make: () => React.ReactElement, expected: RegExp, why: string): Promise<string> {
  await act(async () => {
    render(make());
    await settle();
  });
  await eventually(() => assert.match(document.body.textContent ?? "", expected, why));
  return document.body.textContent ?? "";
}

describe("a display view's clock follows the 12h/24h setting, in the app's zone", () => {
  for (const [name, make] of Object.entries(VIEWS)) {
    test(`${name} in 24h`, async () => {
      hourCycle = "24h";
      const text = await textOf(make, /04:05/, `${name} did not draw the app zone's 24-hour time`);
      assert.doesNotMatch(text, DAY_PERIOD, `${name} drew a day period under a 24h setting`);
    });

    test(`${name} in 12h`, async () => {
      hourCycle = "12h";
      await textOf(make, /4:05/, `${name} did not draw the app zone's time`);
      await eventually(() => assert.match(document.body.textContent ?? "", DAY_PERIOD, `${name} drew no day period under a 12h setting`));
    });
  }
});

// The zone is "not set" on a server nobody configured, and every view has to
// answer that the same way: the SERVER's host zone, which is what the ServiceCue
// header, the History times and the recorders all use. The Dashboard, the Stage
// display and the SPL rundown used to read the BROWSER's zone there, so on one
// kiosk the Dashboard and the ServiceCue header disagreed by the offset between
// the box and the screen.
describe("with no zone set, every display view follows the server's host zone", () => {
  for (const [name, make] of Object.entries(VIEWS)) {
    test(`${name}`, async () => {
      hourCycle = "24h";
      zoneSetting = null;
      await textOf(make, /04:05/, `${name} did not draw the host zone's time under an unset zone`);
    });
  }
});
