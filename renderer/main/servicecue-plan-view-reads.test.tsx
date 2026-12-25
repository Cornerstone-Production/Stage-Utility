// servicecue-plan-view-reads.test.tsx — the standalone ServiceCue page
// (/servicecue/{type}/{layout}), when one of its reads fails.
//
// All three reads used to `.catch(() => set…([]))`, and each failure drew a
// plausible page that was wrong:
//
//   service types   a slug URL never resolved, so the spinner turned for ever
//   layouts         the page fell back to All columns under the layout's URL
//   roles           every note column vanished, which reads as a plan with no
//                   notes in it
//
// Driven through the real component with a stubbed fetch. NOTHING BELOW PASSES
// A DOM NODE AS AN ASSERT OPERAND — node:assert inspects `actual` to build its
// failure message, and inspecting a live jsdom element does not finish in any
// useful time. Every query is coerced to a boolean or a string first.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, settle, unmountAndTeardown, resetClientCaches } from "../test-dom.js";
import { alerts } from "../test-fixtures/fetch-log.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "./test-render-ctx.js";

const teardown = installRenderDom();

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { ServiceCuePlan } = await import("./servicecue-plan-view.js");
const { TooltipProvider } = await import("../components/ui/index.js");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

after(() => unmountAndTeardown(cleanup, teardown));
// The stage state is one cache for the whole page, and the stream replays its
// last frame to a late subscriber; without both resets, one case's
// `pcoConfigured` is the next case's starting state.
// The page asks for the plan switcher's list through react-query, as the real
// app's provider allows. A fresh client per case so one case's cached list is not
// the next one's starting state.
let queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
afterEach(async () => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  cleanup();
  await resetClientCaches();
});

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
  isActivePlan: false,
  isDefaultPlan: true,
};

type Failing = "types" | "layouts" | "roles" | "state" | null;

const LAYOUTS = [{ id: "svl1", name: "Audio", order: 0, columnRoles: ["r1"] }];
const ROLES = [{ id: "r1", name: "Sound", members: ["Audio"] }];
const TYPES = [{ id: "st1", name: "Weekend" }];
/** The plan switcher's list and the live SPL recording, which the page also reads: nothing upcoming, nothing recording. */
const PLAN_SWITCHER_AND_SPL = { "GET /api/plans/upcoming?days": { plans: [], cacheAgeMs: 0 }, "GET /api/spl/history/current": null };

/** `answers` replaces what a read gets back, for a status or a failure `failing` cannot say. */
function stubFetch(t: TestContext, failing: Failing, pcoConfigured = true, answers: { types?: () => unknown; rundown?: () => unknown } = {}) {
  const read = (name: Exclude<Failing, null>, json: unknown) => {
    if (failing === name) throw new TypeError("fetch failed");
    return json;
  };
  const net = fakeNetwork(
    {
      "GET /api/state": () => read("state", { ...DEFAULT_STAGE_STATE, pcoConfigured }),
      "GET /api/servicecue/layouts": () => read("layouts", LAYOUTS),
      "GET /api/servicecue/roles": () => read("roles", ROLES),
      "GET /api/pco/live": null,
      "GET /api/spl/history/current": null,
      // Without Planning Center nothing else is read, and a plan is read only once its service type is known.
      ...(pcoConfigured
        ? {
            "GET /api/service-types": () => (answers.types ? answers.types() : read("types", TYPES)),
            "GET /api/plans/upcoming?days": { plans: [], cacheAgeMs: 0 },
          }
        : {}),
      ...(pcoConfigured && failing !== "types" && !answers.types ? { "GET /api/servicecue/rundown?serviceTypeId": () => (answers.rundown ? answers.rundown() : RUNDOWN) } : {}),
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

async function mount(serviceTypeParam = "weekend"): Promise<void> {
  render(
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(TooltipProvider, null, React.createElement(ServiceCuePlan, { serviceTypeParam, layoutParam: "audio" })),
    ),
  );
  await settle();
  await settle();
  await settle();
}

const logged = (logs: { tag: string; message: string }[], re: RegExp) =>
  logs.some((l) => l.tag === "servicecue" && re.test(l.message));

test("a failed service-type read under a slug URL says so instead of spinning", async (t) => {
  const f = stubFetch(t, "types");
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the service types/i));
  await eventually(() => assert.ok(logged(f.logs, /service types/i), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("a transient service-type failure recovers on the page's own retry timer, not a manual reload", async (t) => {
  const intervals: (() => void)[] = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    intervals.push(fn);
    return realSetInterval(fn, ms);
  }) as typeof setInterval;
  try {
    const net = fakeNetwork(
      {
        // The read is already recorded when this answers, so the first one is the one that fails.
        "GET /api/service-types": () => (net.sent("GET /api/service-types").length === 1 ? reply(502, { error: "Planning Center answered 429" }) : TYPES),
        "GET /api/servicecue/layouts": LAYOUTS,
        "GET /api/servicecue/roles": ROLES,
        "GET /api/servicecue/rundown?serviceTypeId": RUNDOWN,
        "GET /api/pco/live": null,
        "GET /api/state": { ...DEFAULT_STAGE_STATE, pcoConfigured: true },
        ...PLAN_SWITCHER_AND_SPL,
      },
      t,
    );
    await mount();
    await eventually(() => assert.match(alerts(), /Couldn't load the service types/i));
    await act(async () => { for (const fn of [...intervals]) fn(); });
    await settle();
    await eventually(() => assert.equal(alerts(), "", "the failure cleared once the retry succeeded"));
    await eventually(() => assert.ok(net.sent("GET /api/service-types").length > 1, "the page asked for the service types again on its own, without a reload"));
  } finally {
    globalThis.setInterval = realSetInterval;
  }
});

test("a transient layouts/roles failure recovers the same way", async (t) => {
  const intervals: (() => void)[] = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    intervals.push(fn);
    return realSetInterval(fn, ms);
  }) as typeof setInterval;
  try {
    const net = fakeNetwork(
      {
        "GET /api/service-types": TYPES,
        "GET /api/servicecue/layouts": () => {
          // The read is already recorded when this answers, so the first one is the one that fails.
          if (net.sent("GET /api/servicecue/layouts").length === 1) throw new TypeError("fetch failed");
          return LAYOUTS;
        },
        "GET /api/servicecue/roles": ROLES,
        "GET /api/servicecue/rundown?serviceTypeId": RUNDOWN,
        "GET /api/pco/live": null,
        "GET /api/state": { ...DEFAULT_STAGE_STATE, pcoConfigured: true },
        ...PLAN_SWITCHER_AND_SPL,
      },
      t,
    );
    await mount();
    await eventually(() => assert.match(alerts(), /Couldn't load the layouts, so all columns are shown/i));
    await act(async () => { for (const fn of [...intervals]) fn(); });
    await settle();
    await eventually(() => assert.equal(alerts(), "", "the layouts failure cleared once the retry succeeded"));
    await eventually(() => assert.ok(net.sent("GET /api/servicecue/layouts").length > 1, "the page asked for the layouts again on its own, without a reload"));
  } finally {
    globalThis.setInterval = realSetInterval;
  }
});

test("a failed layout read says the page fell back to all columns", async (t) => {
  const f = stubFetch(t, "layouts");
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the layouts, so all columns are shown/i));
  await eventually(() => assert.ok(logged(f.logs, /layouts/i), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("a failed role read says the note columns are missing, rather than dropping them", async (t) => {
  const f = stubFetch(t, "roles");
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the category roles, so no note columns are shown/i));
  await eventually(() => assert.ok(logged(f.logs, /roles/i), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("Planning Center not connected says so quietly under a slug URL — no alert, no log, no service-type read", async (t) => {
  const f = stubFetch(t, null, false);
  await mount();
  await eventually(() => assert.equal(!!screen.queryByText(/Planning Center isn't connected, so this page can't find its plan/i), true));
  assert.equal(alerts(), "", "not connected is a state, not a failed read");
  assert.deepEqual(f.logs, []);
  assert.equal(f.asked.some((u) => u.includes("/api/service-types")), false, "without credentials the read can only fail");
});

test("a stage state that cannot be read does not leave the page spinning for ever", async (t) => {
  const f = stubFetch(t, "state");
  await mount();
  await eventually(() => assert.equal(f.asked.some((u) => u.includes("/api/service-types")), true, "the service types are still tried"));
  await eventually(() => assert.equal(!!screen.queryByText(/No items in this plan/i), true, "and the slug resolves to its plan"));
});

test("a failure from before the state said not connected gives way to the notice", async (t) => {
  // The state could not be read, so the service types were tried — and answered
  // as they do without credentials. Then the state arrives.
  stubFetch(t, "state", true, {
    types: () => reply(502, { error: "PCO not configured — add App ID and Secret in Integrations settings" }),
  });
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the service types/i, "tried while the state was unknown, and failed"));
  await act(async () => FakeEventSource.last?.push("stage:state-changed", { pcoConfigured: false }));
  await settle();
  await eventually(() => assert.equal(!!screen.queryByText(/Planning Center isn't connected, so this page can't find its plan/i), true));
  assert.equal(alerts(), "", "not connected is the notice, not an error");
});

test("an id URL with Planning Center not connected says so too, and reads no plan", async (t) => {
  const f = stubFetch(t, null, false);
  await mount("12345");
  await eventually(() => assert.equal(!!screen.queryByText(/Planning Center isn't connected, so this page can't find its plan/i), true));
  assert.equal(f.asked.some((u) => u.includes("/api/servicecue/rundown")), false, "without credentials the plan can only come back empty");
  assert.equal(alerts(), "");
  assert.deepEqual(f.logs, []);
});

test("a plan that cannot be read says so, and reaches the log", async (t) => {
  const f = stubFetch(t, null, true, {
    rundown: () => {
      throw new TypeError("fetch failed");
    },
  });
  await mount();
  await eventually(() => assert.notEqual(alerts(), "", "the body says the plan could not load"));
  await eventually(() => assert.ok(logged(f.logs, /could not read the rundown for service type st1/), `expected a [servicecue] line — got ${JSON.stringify(f.logs)}`));
});

test("a slug switch whose new rundown fails to load drops the stale plan, rather than keeping it on screen", async (t) => {
  // Weekend resolves and loads; the page then navigates (a rerender with new
  // props, same instance — the shape a client-side route change takes) to
  // Youth, whose rundown fails.
  const RUNDOWN_WEEKEND = { ...RUNDOWN, serviceTypeId: "st1", planTitle: "Sunday service" };
  fakeNetwork(
    {
      "GET /api/service-types": [{ id: "st1", name: "Weekend" }, { id: "st2", name: "Youth" }],
      "GET /api/servicecue/layouts": [],
      "GET /api/servicecue/roles": [],
      "GET /api/servicecue/rundown?serviceTypeId": (req) => (req.query.get("serviceTypeId") === "st2" ? reply(500, { error: "boom" }) : RUNDOWN_WEEKEND),
      "GET /api/pco/live": null,
      "GET /api/state": { ...DEFAULT_STAGE_STATE, pcoConfigured: true },
      ...PLAN_SWITCHER_AND_SPL,
    },
    t,
  );
  const el = (serviceTypeParam: string) =>
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(TooltipProvider, null, React.createElement(ServiceCuePlan, { serviceTypeParam, layoutParam: "audio" })),
    );
  const view = render(el("weekend"));
  await settle();
  await settle();
  await settle();
  await eventually(() => assert.equal(document.body.textContent?.includes("Sunday service"), true, "Weekend's plan is on screen"));
  view.rerender(el("youth"));
  await settle();
  // The failure for Youth is what ends the move, so it is waited for before the
  // stale plan is checked to be gone.
  await eventually(() => assert.notEqual(alerts(), "", "the failure is shown, since there is nothing good left to fall back on"));
  assert.equal(
    document.body.textContent?.includes("Sunday service"),
    false,
    "Weekend's plan must not still read as current once the page has moved to Youth",
  );
});

test("control: every read loads, the plan's own empty state shows, nothing alerts", async (t) => {
  const f = stubFetch(t, null);
  await mount();
  await eventually(() => assert.equal(!!screen.queryByText(/No items in this plan/i), true));
  assert.equal(alerts(), "");
  assert.deepEqual(f.logs, []);
});

test("a saved layout or role list is read again when the server says so, with no timer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = stubFetch(t, null);
  const count = (part: string) => f.asked.filter((u) => u.includes(part)).length;
  await mount();
  await eventually(() => assert.deepEqual([count("/api/servicecue/layouts"), count("/api/servicecue/roles")], [1, 1]));
  await act(async () => FakeEventSource.last?.push("servicecue:lists", { epoch: "e1", seq: 1 }));
  await settle();
  await eventually(() => assert.deepEqual([count("/api/servicecue/layouts"), count("/api/servicecue/roles")], [2, 2]));
});
