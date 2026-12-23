// baptism-triggers-panel.test.tsx — the panel binds items PER PLAN, so what it holds
// for one plan must never be written onto another.
//
// The panel posts BOTH bindings whenever one is picked (the field not being
// edited carries its current value). Switching plans left plan A's picks in state
// until plan B's read answered, and for good when that read failed, so one pick on
// plan B wrote plan A's other binding onto it, and auto-start then fired the timer
// from an item that is not on that plan.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { ok, reply } from "../test-fixtures/fetch-log.js";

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

function stub(current: { planId: string }, posts: unknown[], plan2Read?: Promise<unknown>) {
  return (async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/pco/plan-items")) return ok({ planId: current.planId, items: PLANS[current.planId].items, noteCategories: [] });
    if (url.includes("/api/baptism/triggers")) {
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return ok({});
      }
      // Plan 1 has both bound; plan 2's read is refused, or held and then answered
      // with a testimony binding of its own.
      if (url.includes("planId=plan-1")) return ok({ testimonyItemId: "t1", baptismItemId: "b1" });
      if (plan2Read) return ok(await plan2Read);
      return reply(500, { error: "refused" });
    }
    return ok({});
  }) as unknown as typeof fetch;
}

test("a pick on a new plan does not carry the previous plan's other binding", async () => {
  const current = { planId: "plan-1" };
  const posts: unknown[] = [];
  const realFetch = globalThis.fetch;
  // Plan 2 has only a testimony binding of its own.
  globalThis.fetch = stub(current, posts, Promise.resolve({ testimonyItemId: "t2", baptismItemId: null }));
  try {
    const view = render(React.createElement(BaptismTriggersPanel));
    const selects = () => [...view.container.querySelectorAll("select")] as HTMLSelectElement[];
    await eventually(() => assert.equal(selects()[0]?.value, "t1", "plan 1's testimony binding never loaded"));

    current.planId = "plan-2";
    await act(async () => FakeEventSource.last!.push("stage:state-changed", { planId: "plan-2" }));
    await settle();
    await eventually(() => assert.ok([...selects()[1].options].some((o) => o.value === "b2"), "plan 2's items never loaded"));
    await eventually(() => assert.equal(selects()[0].value, "t2", "plan 2's own binding did not load"));

    await act(async () => { fireEvent.change(selects()[1], { target: { value: "b2" } }); });
    await eventually(() => assert.equal(posts.length, 1, "the pick was not saved"));
    assert.deepEqual(posts[0], { planId: "plan-2", testimonyItemId: "t2", baptismItemId: "b2" }, "plan 1's testimony item was written onto plan 2");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a pick made before the new plan's bindings load does not clear its saved binding", async () => {
  const current = { planId: "plan-1" };
  const posts: unknown[] = [];
  let release!: (v: unknown) => void;
  const read = new Promise<unknown>((r) => (release = r));
  const realFetch = globalThis.fetch;
  globalThis.fetch = stub(current, posts, read);
  try {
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
    assert.deepEqual(posts, [], "a pick before the bindings loaded posted, and would have cleared plan 2's testimony binding");

    await act(async () => release({ testimonyItemId: "t2", baptismItemId: null }));
    await eventually(() => assert.equal(selects()[0].value, "t2"));
    assert.deepEqual(posts, [], "nothing the operator did should have been saved");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("picking either end posts both bindings, and Not set clears only that end", async () => {
  const current = { planId: "plan-1" };
  const posts: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = stub(current, posts);
  try {
    const view = render(React.createElement(BaptismTriggersPanel));
    const selects = () => [...view.container.querySelectorAll("select")] as HTMLSelectElement[];
    await eventually(() => assert.equal(selects()[1]?.value, "b1", "plan 1's bindings never loaded"));

    await act(async () => { fireEvent.change(selects()[0], { target: { value: "__none__" } }); });
    await eventually(() => assert.equal(posts.length, 1, "the testimony pick was not saved"));
    assert.deepEqual(posts[0], { planId: "plan-1", testimonyItemId: null, baptismItemId: "b1" });
    assert.equal(selects()[0].value, "");

    await act(async () => { fireEvent.change(selects()[1], { target: { value: "__none__" } }); });
    await eventually(() => assert.equal(posts.length, 2));
    assert.deepEqual(posts[1], { planId: "plan-1", testimonyItemId: null, baptismItemId: null });

    await act(async () => { fireEvent.change(selects()[0], { target: { value: "t1" } }); });
    await eventually(() => assert.equal(posts.length, 3));
    assert.deepEqual(posts[2], { planId: "plan-1", testimonyItemId: "t1", baptismItemId: null });
  } finally {
    globalThis.fetch = realFetch;
  }
});
