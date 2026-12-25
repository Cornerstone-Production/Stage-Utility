// baptism-triggers-panel.test.tsx — the panel binds items PER PLAN, so what it holds
// for one plan must never be written onto another.
//
// The panel posts BOTH bindings whenever one is picked (the field not being
// edited carries its current value). Switching plans left plan A's picks in state
// until plan B's read answered, and for good when that read failed, so one pick on
// plan B wrote plan A's other binding onto it, and auto-start then fired the timer
// from an item that is not on that plan.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { BaptismTriggersPanel } = await import("./baptism-triggers-panel.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

const item = (id: string, title: string) => ({ id, title, itemType: "song", lengthSec: 0, sequence: 0, notesByCategory: {}, description: null });
const PLANS: Record<string, { items: ReturnType<typeof item>[] }> = {
  "plan-1": { items: [item("t1", "Testimonies"), item("b1", "Opening song")] },
  "plan-2": { items: [item("t2", "Stories"), item("b2", "Closing song")] },
};

// What each test sets: the plan the server is on, and what plan 2's bindings read
// answers (held, or refused when unset). Plan 1 has both bound.
const current = { planId: "plan-1" };
let plan2Read: Promise<unknown> | undefined;
const net = fakeNetwork({
  // The panel also reads the stage state, for its auto-start setting (left unset).
  "GET /api/state": {},
  "GET /api/pco/plan-items": () => ({ planId: current.planId, items: PLANS[current.planId].items, noteCategories: [] }),
  "GET /api/baptism/triggers?planId": async (req) => {
    if (req.query.get("planId") === "plan-1") return { testimonyItemId: "t1", baptismItemId: "b1" };
    if (plan2Read) return await plan2Read;
    return reply(500, { error: "refused" });
  },
  "POST /api/baptism/triggers": {},
});
/** The bodies the panel posted, in order. */
const posted = () => net.sent("POST /api/baptism/triggers").map((r) => r.body);
beforeEach(() => {
  current.planId = "plan-1";
  plan2Read = undefined;
  net.requests.length = 0;
});

test("a pick on a new plan does not carry the previous plan's other binding", async () => {
  // Plan 2 has only a testimony binding of its own.
  plan2Read = Promise.resolve({ testimonyItemId: "t2", baptismItemId: null });
  const view = render(React.createElement(BaptismTriggersPanel));
  const selects = () => [...view.container.querySelectorAll("select")] as HTMLSelectElement[];
  await eventually(() => assert.equal(selects()[0]?.value, "t1", "plan 1's testimony binding never loaded"));

  current.planId = "plan-2";
  await act(async () => FakeEventSource.last!.push("stage:state-changed", { planId: "plan-2" }));
  await settle();
  await eventually(() => assert.ok([...selects()[1].options].some((o) => o.value === "b2"), "plan 2's items never loaded"));
  await eventually(() => assert.equal(selects()[0].value, "t2", "plan 2's own binding did not load"));

  await act(async () => { fireEvent.change(selects()[1], { target: { value: "b2" } }); });
  await eventually(() => assert.equal(posted().length, 1, "the pick was not saved"));
  assert.deepEqual(posted()[0], { planId: "plan-2", testimonyItemId: "t2", baptismItemId: "b2" }, "plan 1's testimony item was written onto plan 2");
});

test("a pick made before the new plan's bindings load does not clear its saved binding", async () => {
  let release!: (v: unknown) => void;
  plan2Read = new Promise<unknown>((r) => (release = r));
  const view = render(React.createElement(BaptismTriggersPanel));
  const selects = () => [...view.container.querySelectorAll("select")] as HTMLSelectElement[];
  await eventually(() => assert.equal(selects()[0]?.value, "t1"));

  current.planId = "plan-2";
  await act(async () => FakeEventSource.last!.push("stage:state-changed", { planId: "plan-2" }));
  await settle();
  await eventually(() => assert.ok([...selects()[1].options].some((o) => o.value === "b2"), "plan 2's items never loaded"));

  // Plan 2's read is still out: its saved testimony binding is not known yet.
  await act(async () => { fireEvent.change(selects()[1], { target: { value: "b2" } }); });
  await settle();
  assert.deepEqual(posted(), [], "a pick before the bindings loaded posted, and would have cleared plan 2's testimony binding");

  await act(async () => release({ testimonyItemId: "t2", baptismItemId: null }));
  await eventually(() => assert.equal(selects()[0].value, "t2"));
  assert.deepEqual(posted(), [], "nothing the operator did should have been saved");
});

test("picking either end posts both bindings, and Not set clears only that end", async () => {
  const view = render(React.createElement(BaptismTriggersPanel));
  const selects = () => [...view.container.querySelectorAll("select")] as HTMLSelectElement[];
  await eventually(() => assert.equal(selects()[1]?.value, "b1", "plan 1's bindings never loaded"));

  await act(async () => { fireEvent.change(selects()[0], { target: { value: "__none__" } }); });
  await eventually(() => assert.equal(posted().length, 1, "the testimony pick was not saved"));
  assert.deepEqual(posted()[0], { planId: "plan-1", testimonyItemId: null, baptismItemId: "b1" });
  assert.equal(selects()[0].value, "");

  await act(async () => { fireEvent.change(selects()[1], { target: { value: "__none__" } }); });
  await eventually(() => assert.equal(posted().length, 2));
  assert.deepEqual(posted()[1], { planId: "plan-1", testimonyItemId: null, baptismItemId: null });

  await act(async () => { fireEvent.change(selects()[0], { target: { value: "t1" } }); });
  await eventually(() => assert.equal(posted().length, 3));
  assert.deepEqual(posted()[2], { planId: "plan-1", testimonyItemId: "t1", baptismItemId: null });
});
