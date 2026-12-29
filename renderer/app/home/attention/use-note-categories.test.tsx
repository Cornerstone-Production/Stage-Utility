// The reads behind the note-categories row: when they are made, when they are not, and
// what a failure leaves. Driven through the real hook over a fake network that keeps a
// log of every request, so "reads nothing" and "reads once more" are counted, not assumed.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, mock, test, type TestContext } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../../test-dom.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const { render, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { useNoteCategories } = await import("./use-note-categories.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

type Input = ReturnType<typeof useNoteCategories>;

const ROLES = [{ id: "r1", name: "Audio", members: ["Audio"] }];

/** Every request the page made, but the lines it sent to /log. */
const asked = (net: ReturnType<typeof fakeNetwork>) => net.requests.filter((r) => r.path !== "/api/log/client");

function server(t: TestContext, setup: { landing: string[]; failRoles?: boolean; categories502?: boolean; types?: string[] }) {
  return fakeNetwork(
    {
      "GET /api/servicecue/config": { serviceTypeIds: setup.landing },
      // Every ticked type is listed unless a test says which are.
      "GET /api/service-types": () => (setup.types ?? setup.landing).map((id) => ({ id, name: id })),
      "GET /api/servicecue/roles": () => {
        if (setup.failRoles) throw new TypeError("fetch failed");
        return ROLES;
      },
      "GET /api/servicecue/note-categories?serviceTypeId": () => (setup.categories502 ? reply(502, { error: "Planning Center is down" }) : ["Audio", "Prayer"]),
    },
    t,
  );
}

/** The hook's answer, held for the test; `set` re-renders it with new arguments. */
async function probe(first: { pcoConfigured: boolean; planId: string | null }) {
  const box: { input: Input | null } = { input: null };
  function Probe(props: typeof first): React.ReactElement {
    box.input = useNoteCategories(props);
    return React.createElement("output", null, "x");
  }
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(React.createElement(Probe, first));
  });
  return { box, set: (next: typeof first) => act(async () => view.rerender(React.createElement(Probe, next))) };
}

test("reads the roles and each ticked type's categories, and answers known", async (t) => {
  const net = server(t, { landing: ["wk", "mid"] });
  const p = await probe({ pcoConfigured: true, planId: "p1" });
  await eventually(() => assert.equal(p.box.input?.known, true));
  assert.deepEqual(p.box.input?.landingTypeIds, ["wk", "mid"]);
  assert.deepEqual(p.box.input?.roles, ROLES);
  assert.deepEqual([...(p.box.input?.catsByType.keys() ?? [])], ["wk", "mid"]);
  assert.equal(net.sent("GET /api/servicecue/note-categories?serviceTypeId").length, 2);
});

test("without Planning Center it reads nothing at all", async (t) => {
  const net = server(t, { landing: ["wk"] });
  const p = await probe({ pcoConfigured: false, planId: null });
  await settle();
  await settle();
  assert.deepEqual(net.requests.filter((r) => r.path.startsWith("/api/servicecue")).map((r) => r.url), []);
  assert.equal(p.box.input?.known, false);
});

test("with no landing type ticked it asks Planning Center nothing: no roles, no categories", async (t) => {
  const net = server(t, { landing: [] });
  const p = await probe({ pcoConfigured: true, planId: "p1" });
  await eventually(() => assert.equal(p.box.input?.known, true));
  assert.equal(net.sent("GET /api/servicecue/roles").length, 0);
  assert.equal(net.sent("GET /api/servicecue/note-categories?serviceTypeId").length, 0);
});

test("no timer of any kind reads again: ten minutes of mocked interval and timeout ticks make no request", async (t) => {
  // Mocked from before the mount, so a setInterval or setTimeout the hook schedules is one the clock owns.
  // (eventually() waits on the real timers it captured at load, so it still works.)
  const net = server(t, { landing: ["wk"] });
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  try {
    const p = await probe({ pcoConfigured: true, planId: "p1" });
    await eventually(() => assert.equal(p.box.input?.known, true));
    const settled = asked(net).length;
    for (let minute = 0; minute < 10; minute++) {
      await act(async () => mock.timers.tick(60_000));
      await act(async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
    }
    assert.equal(asked(net).length, settled, `a timer read ${asked(net).length - settled} more time(s): ${JSON.stringify(asked(net).slice(settled).map((r) => r.url))}`);
  } finally {
    mock.timers.reset();
  }
});

test("reads again when the live plan changes, and not otherwise, and never on a timer", async (t) => {
  const net = server(t, { landing: ["wk"] });
  const p = await probe({ pcoConfigured: true, planId: "p1" });
  await eventually(() => assert.equal(p.box.input?.known, true));
  const settled = asked(net).length;
  await p.set({ pcoConfigured: true, planId: "p1" });
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(asked(net).length, settled, "a re-render with the same plan read again");
  await p.set({ pcoConfigured: true, planId: "p2" });
  await eventually(() => assert.equal(asked(net).length > settled, true));
  for (let i = 0; i < 5; i++) await settle();
  const afterChange = asked(net).length;
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(asked(net).length, afterChange, "something reads on its own");
});

test("a failed read leaves it unknown, and says so in the log; it is not an empty answer", async (t) => {
  const net = server(t, { landing: ["wk"], failRoles: true });
  const p = await probe({ pcoConfigured: true, planId: "p1" });
  await eventually(() => assert.ok(net.logs.some((l) => l.tag === "home" && /note categories/.test(l.message)), JSON.stringify(net.logs)));
  assert.equal(p.box.input?.known, false);
});

test("Planning Center answering 502 for the categories leaves it unknown and logs [home]; it is not an empty answer", async (t) => {
  const net = server(t, { landing: ["wk"], categories502: true });
  const p = await probe({ pcoConfigured: true, planId: "p1" });
  await eventually(() => assert.ok(net.logs.some((l) => l.tag === "home" && /note categories/.test(l.message)), JSON.stringify(net.logs)));
  assert.equal(p.box.input?.known, false, "a failed read said it knew, with nothing uncovered");
});

test("a ticked type Planning Center no longer lists is not asked for, and the others are still known", async (t) => {
  const net = server(t, { landing: ["wk", "gone"], types: ["wk"] });
  const p = await probe({ pcoConfigured: true, planId: "p1" });
  await eventually(() => assert.equal(p.box.input?.known, true));
  assert.deepEqual(p.box.input?.landingTypeIds, ["wk"]);
  assert.deepEqual(net.sent("GET /api/servicecue/note-categories?serviceTypeId").map((r) => r.query.get("serviceTypeId")), ["wk"]);
});
