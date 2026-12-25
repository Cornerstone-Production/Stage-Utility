// servicecue-view-reads.test.tsx — the Script display (a View on a stage monitor),
// when its layouts or roles cannot be read.
//
// Both reads happen at mount and again when the server says the lists were saved (see
// servicecue-view-live-lists.test.tsx); a failed one is retried on a timer and "keeps the last
// good list". Before the first success there is no good list: the layouts
// start empty, an empty list resolves to ALL columns, and a monitor set to one
// department's columns showed every department's notes with nothing on screen
// to say so. A failure now says so while there is nothing to keep, and only
// then — once a list has loaded, a failed retry changes nothing on screen.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, readLedger, settle, unmountAndTeardown } from "../test-dom.js";
import { alerts } from "../test-fixtures/fetch-log.js";
import { fakeNetwork, ok } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "./test-render-ctx.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { ServiceCue } = await import("./servicecue-view.js");
const { TooltipProvider } = await import("../components/ui/index.js");
const { __resetForTests: resetStageState } = await import("./use-stage-state.js");
const { __resetReplayCacheForTests: resetReplayCache } = await import("../lib/api.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => {
  cleanup();
  resetStageState();
  resetReplayCache();
});

const RUNDOWN = {
  serviceTypeId: "st1",
  planId: "p1",
  planTitle: "Sunday",
  planSeriesTitle: null,
  planDates: null,
  items: [],
  noteCategories: [],
  serviceTimes: [],
  timeZone: null,
  isActivePlan: false,
  isDefaultPlan: true,
};

type Read = "layouts" | "roles" | "rundown";

const CONNECTED = { ...DEFAULT_STAGE_STATE, serviceTypeId: "st1", planId: "p1", pcoConfigured: true };

/** A test that flips what fails must first let the reads already on their way
 *  land: a good answer arriving after a failure ends its streak, so the next
 *  failure would be logged as a new one. */
const reads = readLedger();

/** `failing` is read at call time, so a test can change it between ticks. */
function stubFetch(t: TestContext, failing: Read[], state: Omit<typeof CONNECTED, "serviceTypeId" | "planId"> & { serviceTypeId: string | null; planId: string | null } = CONNECTED) {
  reads.reset();
  /** Every answer goes through the ledger, so the test can wait for the reads it began. */
  const served = (url: string, json: unknown, name?: Read) => {
    reads.begin(url);
    if (name && failing.includes(name)) {
      reads.failed();
      throw new TypeError("fetch failed");
    }
    return reads.answer(ok(json));
  };
  const net = fakeNetwork(
    {
      "GET /api/state": (req) => served(req.url, state),
      "GET /api/pco/live": (req) => served(req.url, null),
      "GET /api/spl/history/current": (req) => served(req.url, null),
      // Without Planning Center, or with no service type chosen, the screen reads no lists and no plan.
      ...(state.pcoConfigured && state.serviceTypeId
        ? {
            "GET /api/servicecue/layouts": (req: { url: string }) => served(req.url, [{ id: "svl-audio", name: "Audio", order: 0, columnRoles: ["r1"] }], "layouts"),
            "GET /api/servicecue/roles": (req: { url: string }) => served(req.url, [{ id: "r1", name: "Sound", members: ["Audio"] }], "roles"),
            "GET /api/servicecue/rundown?serviceTypeId": (req: { url: string }) => served(req.url, RUNDOWN, "rundown"),
          }
        : {}),
    },
    t,
  );
  return {
    get logs() {
      return net.logs;
    },
    /** Every URL asked for. */
    get asked() {
      return net.requests.map((r) => r.url);
    },
  };
}

async function mount(serviceCueLayoutId: string | null = "svl-audio"): Promise<void> {
  render(React.createElement(TooltipProvider, null, React.createElement(ServiceCue, { serviceCueLayoutId })));
  await settle();
  await settle();
  await settle();
}

const lines = (logs: { tag: string; message: string }[], re: RegExp) =>
  logs.filter((l) => l.tag === "servicecue" && re.test(l.message)).length;
const logged = (logs: { tag: string; message: string }[], re: RegExp) => lines(logs, re) > 0;

test("layouts that never loaded say the display fell back to all columns", async (t) => {
  const f = stubFetch(t, ["layouts"]);
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the layouts, so all columns are shown/i));
  await eventually(() => assert.ok(logged(f.logs, /the layouts for a ServiceCue view/i), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("roles that never loaded say the note columns are missing", async (t) => {
  const f = stubFetch(t, ["roles"]);
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the category roles, so no note columns are shown/i));
  await eventually(() => assert.ok(logged(f.logs, /category roles/i), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("a display on All columns does not need the layouts, and says nothing about them", async (t) => {
  stubFetch(t, ["layouts"]);
  await mount(null);
  assert.equal(alerts(), "", "All columns is what it would show anyway");
});

test("once a list has loaded, a failed retry keeps it and changes nothing on screen", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const failing: Read[] = [];
  const f = stubFetch(t, failing);
  await mount();
  await eventually(reads.landed);
  assert.equal(alerts(), "");
  failing.push("layouts", "roles");
  // Two saves, each read failing: a read that keeps failing is one failure, not
  // one log line a save. (A healthy screen reads its lists only when they are saved,
  // so a timer tick here would read nothing.)
  for (let seq = 1; seq <= 2; seq++) {
    await act(async () => FakeEventSource.last?.push("servicecue:lists", { epoch: "e1", seq }));
    await settle();
    await settle();
  }
  // The failures reach /log once the retries have been answered; "once" is
  // read after that, since it is about what the second tick did NOT add.
  await eventually(() => assert.ok(lines(f.logs, /the layouts for a ServiceCue view/i) > 0 && lines(f.logs, /category roles/i) > 0, "the failures never reached /log"));
  assert.equal(alerts(), "", "the last good lists are still the right ones");
  assert.equal(lines(f.logs, /the layouts for a ServiceCue view/i), 1, "the layouts failure is on /log, once");
  assert.equal(lines(f.logs, /category roles/i), 1, "the roles failure is on /log, once");
});

test("a rundown that cannot be read reaches the log", async (t) => {
  const f = stubFetch(t, ["rundown"]);
  await mount();
  await eventually(() => assert.ok(logged(f.logs, /could not read the rundown for a ServiceCue view/i), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("Planning Center not connected: the display says so quietly and asks for no plan", async (t) => {
  const f = stubFetch(t, [], { ...CONNECTED, pcoConfigured: false });
  await mount();
  await eventually(() => assert.equal(document.body.textContent?.includes("Planning Center isn't connected, so this display can't find its plan."), true));
  assert.equal(alerts(), "", "not connected is a state, not a failure");
  assert.equal(f.asked.some((u) => u.includes("/api/servicecue/rundown")), false, "without credentials the plan can only come back empty");
  assert.deepEqual(f.logs, []);
});

test("no service type selected: the display says so quietly, not that Planning Center is missing", async (t) => {
  stubFetch(t, [], { ...CONNECTED, serviceTypeId: null, planId: null });
  await mount();
  await eventually(() => assert.equal(document.body.textContent?.includes("No service type is selected, so this display has no plan to follow."), true));
  assert.equal(document.body.textContent?.includes("not configured"), false, "Planning Center is connected");
  assert.equal(alerts(), "");
});

test("control: both lists load, nothing alerts, nothing logs", async (t) => {
  const f = stubFetch(t, []);
  await mount();
  assert.equal(alerts(), "");
  assert.deepEqual(f.logs, []);
});
