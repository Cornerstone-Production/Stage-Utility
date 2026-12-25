// servicecue-zone.test.tsx — which zone the ServiceCue pages print a time in.
//
// With no app time zone set the server reasons in its own clock's zone, so the
// page's plan list and its header clock both read that zone, and the page reads
// one zone throughout. The plan list prefers the rundown's own Planning Center
// zone when there is one. Driven through the real components with a stubbed
// fetch; the server's zone is picked a day apart from whatever zone runs this.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND: node:assert inspects
// `actual` to build its message, and a live jsdom element does not finish.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, settle, unmountAndTeardown, resetClientCaches } from "../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "./test-render-ctx.js";
import { serverZoneApartFromBrowser } from "../test-fixtures/zones.js";

const teardown = installRenderDom();

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { ServiceCuePlan } = await import("./servicecue-plan-view.js");
const { ServiceCue } = await import("./servicecue-view.js");
const { planWhen } = await import("./servicecue-plan-choice.js");
const { clockParts } = await import("../lib/clock-format.js");
const { TooltipProvider } = await import("../components/ui/index.js");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

after(() => unmountAndTeardown(cleanup, teardown));
let queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
afterEach(async () => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  cleanup();
  await resetClientCaches();
});

const SORT_DATE = "2026-09-13T14:00:00Z";
const PLAN = { serviceTypeId: "st1", serviceTypeName: "Weekend", planId: "p1", title: "Sunday", sortDate: SORT_DATE, dates: "September 13, 2026", isCurrent: true };

/** `page`: the standalone page, which also lists the service types and the plans; the view reads neither. */
function stub(t: TestContext, state: Record<string, unknown>, rundownZone: string | null, page = true) {
  const rundown = {
    serviceTypeId: "st1", planId: "p1", planTitle: "Sunday", planSeriesTitle: null, planDates: null,
    items: [], noteCategories: [], serviceTimes: [], timeZone: rundownZone, isActivePlan: true, isDefaultPlan: true,
  };
  return fakeNetwork(
    {
      "GET /api/servicecue/layouts": [{ id: "svl1", name: "Audio", order: 0, columnRoles: [] }],
      "GET /api/servicecue/roles": [],
      "GET /api/servicecue/rundown?serviceTypeId": rundown,
      "GET /api/pco/live": null,
      "GET /api/state": { ...DEFAULT_STAGE_STATE, pcoConfigured: true, serviceTypeId: "st1", planId: "p1", ...state },
      "GET /api/spl/history/current": null,
      ...(page ? { "GET /api/service-types": [{ id: "st1", name: "Weekend" }], "GET /api/plans/upcoming?days": { plans: [PLAN], cacheAgeMs: 0 } } : {}),
    },
    t,
  );
}

async function mountPlanPage(): Promise<void> {
  render(
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(TooltipProvider, null, React.createElement(ServiceCuePlan, { serviceTypeParam: "weekend", layoutParam: "audio" })),
    ),
  );
  for (let i = 0; i < 4; i++) await settle();
}

/** The plan button's words, for the plan in `zone`. */
function planButton(zone: string): string {
  const when = planWhen(SORT_DATE, zone);
  return `Sunday · ${when.date}, ${when.time}`;
}

/** The header clock's hours and minutes as drawn, and as `zone` reads now. */
const drawnClock = (): string => {
  const label = screen.getAllByText("Clock").find((el) => el.tagName === "SPAN");
  return label?.nextElementSibling?.textContent ?? "";
};
const clockIn = (zone: string): string => clockParts(Date.now(), { timeZone: zone }).head;

/** True when the drawn clock reads `zone`, allowing for a minute turning over
 *  between the reading taken before and the one taken after. */
async function clockReads(zone: string): Promise<void> {
  const before = clockIn(zone);
  await eventually(() => {
    const drawn = drawnClock();
    const ok = drawn.startsWith(before) || drawn.startsWith(clockIn(zone));
    assert.ok(ok, `the header clock read "${drawn}", not ${zone}'s "${clockIn(zone)}"`);
  });
}

test("the plan list reads the rundown's own Planning Center zone first", async (t) => {
  const host = serverZoneApartFromBrowser(SORT_DATE);
  const pco = host === "Pacific/Kiritimati" ? "Pacific/Pago_Pago" : "Pacific/Kiritimati";
  stub(t, { timezone: null, hostTimezone: host }, pco);
  await mountPlanPage();
  await eventually(() => assert.equal(screen.getByRole("button", { name: "Choose a plan" }).textContent, planButton(pco)));
});

test("with no rundown zone and no app zone set, the plan list reads the server's clock", async (t) => {
  const host = serverZoneApartFromBrowser(SORT_DATE);
  stub(t, { timezone: null, hostTimezone: host }, null);
  await mountPlanPage();
  await eventually(() =>
    assert.equal(screen.getByRole("button", { name: "Choose a plan" }).textContent, planButton(host), "the plan was dated by the browser's clock, not the server's"),
  );
});

test("the page's header clock reads the server's clock beside it", async (t) => {
  const host = serverZoneApartFromBrowser(Date.now());
  stub(t, { timezone: null, hostTimezone: host }, null);
  await mountPlanPage();
  await clockReads(host);
});

test("the ServiceCue view's header clock reads the server's clock too", async (t) => {
  const host = serverZoneApartFromBrowser(Date.now());
  stub(t, { timezone: null, hostTimezone: host }, null, false);
  render(React.createElement(TooltipProvider, null, React.createElement(ServiceCue, { serviceCueLayoutId: "svl1" })));
  for (let i = 0; i < 4; i++) await settle();
  await clockReads(host);
});
