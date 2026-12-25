// servicecue-view-live-lists.test.tsx — an open ServiceCue screen picks up a layout or role
// edit when it is SAVED, not on its next timer.
//
// The screen reads its layouts and roles at mount and again on a `servicecue:lists` frame,
// the server's word that either was saved. The timer serves two things only: the rundown, which nothing announces a change to, and the
// retry of a layouts or roles read that FAILED (an empty list resolves to ALL columns, so a
// boot-time failure must not strand the screen there).
//
// Driven through the real component with a stubbed fetch and a fake SSE stream a test pushes
// on; the interval is mocked, so a read the tests see did not wait on a timer unless it ticked
// one. NOT asserted here, because jsdom lays nothing out: what the columns look like after the
// swap. That was driven in a browser against a real server. Also not covered: that the public
// page keeps no retry timer (the hook builds one only outside public mode); a test with the
// public attribute set hung this harness, so a reviewer probed it in the public viewer harness. NOTHING BELOW PASSES A DOM NODE AS
// AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { alerts } from "../test-fixtures/fetch-log.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "./test-render-ctx.js";
import { eventually, installRenderDom, settle, unmountAndTeardown } from "../test-dom.js";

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
const STATE = { ...DEFAULT_STAGE_STATE, serviceTypeId: "st1", planId: "p1", pcoConfigured: true };

type Read = "layouts" | "roles" | "rundown";

/** The network for a screen; `failing` is read at call time. */
function stubFetch(t: TestContext, failing: Read[] = []) {
  const read = (name: Read, json: unknown) => {
    if (failing.includes(name)) throw new TypeError("fetch failed");
    return json;
  };
  const net = fakeNetwork(
    {
      "GET /api/state": STATE,
      "GET /api/servicecue/layouts": () => read("layouts", [{ id: "svl-audio", name: "Audio", order: 0, columnRoles: ["r1"] }]),
      "GET /api/servicecue/roles": () => read("roles", [{ id: "r1", name: "Sound", members: ["Audio"] }]),
      "GET /api/servicecue/rundown?serviceTypeId": () => read("rundown", RUNDOWN),
      "GET /api/pco/live": null,
      // The live SPL recording, which the screen also reads: nothing recording.
      "GET /api/spl/history/current": null,
    },
    t,
  );
  return {
    /** What the screen has asked for, counted from the requests the network recorded. */
    get asked(): Record<Read, number> {
      return {
        layouts: net.sent("GET /api/servicecue/layouts").length,
        roles: net.sent("GET /api/servicecue/roles").length,
        rundown: net.sent("GET /api/servicecue/rundown?serviceTypeId").length,
      };
    },
    /** Counts start again from here. */
    reset: () => void (net.requests.length = 0),
    get logs() {
      return net.logs;
    },
  };
}

async function mount(): Promise<void> {
  render(React.createElement(TooltipProvider, null, React.createElement(ServiceCue, { serviceCueLayoutId: "svl-audio" })));
  await settle();
  await settle();
  await settle();
}

const LISTS = { epoch: "e1", seq: 1 };

test("a saved layout or role list is read again at once, with no timer, and the rundown is not", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = stubFetch(t);
  await mount();
  await eventually(() => assert.deepEqual(f.asked, { layouts: 1, roles: 1, rundown: 1 }));
  await act(async () => FakeEventSource.last?.push("servicecue:lists", LISTS));
  await settle();
  await eventually(() => assert.deepEqual(f.asked, { layouts: 2, roles: 2, rundown: 1 }));
});

test("a healthy screen does not read its layouts or roles on the timer; the rundown still does", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = stubFetch(t);
  await mount();
  await eventually(() => assert.deepEqual(f.asked, { layouts: 1, roles: 1, rundown: 1 }));
  await act(async () => t.mock.timers.tick(60_000));
  await settle();
  await eventually(() => assert.equal(f.asked.rundown, 2, "the rundown rides the timer"));
  assert.deepEqual([f.asked.layouts, f.asked.roles], [1, 1], "the lists are read when saved, not every minute");
});

test("a frame replayed to a screen that has just read for itself is not a reason to read again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = stubFetch(t);
  await mount();
  await eventually(() => assert.equal(f.asked.layouts, 1));
  await act(async () => FakeEventSource.last?.push("servicecue:lists", LISTS));
  await settle();
  await eventually(() => assert.equal(f.asked.layouts, 2));
  // A second screen mounting into the open stream is handed the cached frame.
  cleanup();
  resetStageState();
  f.reset();
  await mount();
  await settle();
  await settle();
  assert.deepEqual([f.asked.layouts, f.asked.roles], [1, 1], "the replay caused a second read");
});

test("a layouts and roles read that failed at boot is retried on the timer, and the screen recovers", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const failing: Read[] = ["layouts", "roles"];
  const f = stubFetch(t, failing);
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the layouts, so all columns are shown/i));
  failing.length = 0;
  await act(async () => t.mock.timers.tick(60_000));
  await settle();
  await eventually(() => assert.equal(alerts(), "", "the retry never fired"));
  // Healed: the next minute asks for nothing more.
  const [l, r] = [f.asked.layouts, f.asked.roles];
  await act(async () => t.mock.timers.tick(60_000));
  await settle();
  assert.deepEqual([f.asked.layouts, f.asked.roles], [l, r]);
});

test("a read after a save that fails keeps the last good lists, says nothing on screen, and reaches /log once", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const failing: Read[] = [];
  const f = stubFetch(t, failing);
  await mount();
  await eventually(() => assert.deepEqual(f.asked, { layouts: 1, roles: 1, rundown: 1 }));
  failing.push("layouts", "roles");
  for (let seq = 2; seq <= 3; seq++) {
    await act(async () => FakeEventSource.last?.push("servicecue:lists", { epoch: "e1", seq }));
    await settle();
  }
  await eventually(() => assert.equal(f.asked.layouts, 3));
  const lines = (re: RegExp) => f.logs.filter((l) => l.tag === "servicecue" && re.test(l.message)).length;
  await eventually(() => assert.equal(lines(/the layouts for a ServiceCue view/i), 1, "the layouts failure is on /log, once"));
  assert.equal(lines(/category roles/i), 1, "the roles failure is on /log, once");
  assert.equal(alerts(), "", "the last good lists are still the right ones");
});

test("an older read that answers after a newer one does not replace it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const held: ((v: unknown) => void)[] = [];
  const net = fakeNetwork(
    {
      "GET /api/state": STATE,
      "GET /api/servicecue/layouts": [{ id: "svl-audio", name: "Audio", order: 0, columnRoles: ["r1"] }],
      "GET /api/servicecue/roles": () => {
        // The first read (mount) answers at once; the two after a save are held. The read is already recorded when this answers.
        if (net.sent("GET /api/servicecue/roles").length === 1) return [{ id: "r1", name: "Boot", members: ["Audio"] }];
        return new Promise((resolve) => held.push((name) => resolve([{ id: "r1", name, members: ["Audio"] }])));
      },
      "GET /api/servicecue/rundown?serviceTypeId": { ...RUNDOWN, items: [{ id: "i1", title: "Opening song", itemType: "song", lengthSec: 240, servicePosition: "during", notesByCategory: { Audio: "Mics up" } }], noteCategories: ["Audio"] },
      "GET /api/pco/live": null,
      // The live SPL recording, which the screen also reads: nothing recording.
      "GET /api/spl/history/current": null,
    },
    t,
  );
  await mount();
  await eventually(() => assert.equal(net.sent("GET /api/servicecue/roles").length, 1));
  for (const seq of [1, 2]) {
    await act(async () => FakeEventSource.last?.push("servicecue:lists", { epoch: "e1", seq }));
    await settle();
  }
  await eventually(() => assert.equal(held.length, 2));
  await act(async () => held[1]!("Newer"));
  await settle();
  await act(async () => held[0]!("Older"));
  await settle();
  await eventually(() => assert.equal(document.body.textContent?.includes("Newer"), true, "the newer answer is on screen"));
  assert.equal(document.body.textContent?.includes("Older"), false, "the older answer replaced it");
});
