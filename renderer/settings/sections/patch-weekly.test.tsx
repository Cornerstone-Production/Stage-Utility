// patch-weekly.test.tsx — the Weekly assignment panel, when a read fails and when
// Planning Center is simply not connected.
//
// Both of the panel's reads used to `.catch(() => set…([]))`. A failed
// service-type read then told the operator to "Connect Planning Center" on a
// server where it is connected, and a failed stage-state read quietly listed
// every service type, as though the Plan tab enabled them all.
//
// Not connected is the other half, and a state rather than a failure: with no
// credentials `/api/service-types` answers 502 "PCO not configured", so the
// panel must not ask, and must not call it an error.
//
// Driven through the real component with a stubbed fetch. NOTHING BELOW PASSES
// A DOM NODE AS AN ASSERT OPERAND — node:assert inspects `actual` to build its
// failure message, and inspecting a live jsdom element does not finish in any
// useful time. Every query is coerced to a boolean or a string first.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { installRenderDom, settle, unmountAndTeardown, resetClientCaches } from "../../test-dom.js";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";
import { alerts } from "../../test-fixtures/alerts.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { PatchWeekly } = await import("./patch-weekly.js");

after(() => unmountAndTeardown(cleanup, teardown));
// The panel reads the page's one stage state, which is cached for the whole
// page; without the resets, one case's state is the next case's starting one.
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

const TYPES: ServiceTypeDTO[] = [
  { id: "st1", name: "Weekend" },
  { id: "st2", name: "Youth" },
];

interface Setup {
  pcoConfigured?: boolean;
  failing?: "types" | "state";
  types?: ServiceTypeDTO[];
  allowed?: string[];
}

/** Answer the panel's two reads the way the server does. */
function stubNetwork(t: TestContext, { pcoConfigured = true, failing, types = TYPES, allowed = [] }: Setup = {}) {
  return fakeNetwork(
    {
      "GET /api/service-types": () => {
        if (failing === "types") throw new TypeError("fetch failed");
        // What the route answers without credentials.
        if (!pcoConfigured) return reply(502, { error: "PCO not configured — add App ID and Secret in Integrations settings" });
        return types;
      },
      "GET /api/state": () => {
        if (failing === "state") throw new TypeError("fetch failed");
        return { ...DEFAULT_STAGE_STATE, allowedServiceTypeIds: allowed, pcoConfigured };
      },
    },
    t,
  );
}

/** Mount and let the reads settle. The panel is always open: it is a card in the
 *  editor's left column, not a disclosure. */
async function mount(): Promise<void> {
  render(
    React.createElement(PatchWeekly, {
      variants: [],
      assignments: { byServiceType: {}, byPlan: {} },
      plan: null,
      onChange: () => {},
    }),
  );
  await settle();
  await settle();
  await settle();
}

test("a failed service-type read on a connected server says so, never 'Connect Planning Center'", async (t) => {
  const net = stubNetwork(t, { failing: "types" });
  await mount();
  assert.match(alerts(), /Couldn't load the service types/i);
  assert.equal(
    !!screen.queryByText(/Connect Planning Center/i),
    false,
    "a failed read must not tell the operator to connect a Planning Center that is connected",
  );
  assert.ok(
    net.logs.some((l) => l.tag === "patch" && /the service types/i.test(l.message)),
    `expected a [patch] line naming the service types — got ${JSON.stringify(net.logs)}`,
  );
});

test("a failed Plan-tab filter read lists every type and says why, on the log too", async (t) => {
  const net = stubNetwork(t, { failing: "state" });
  await mount();
  assert.equal(!!screen.queryByText("Weekend"), true);
  assert.equal(!!screen.queryByText("Youth"), true);
  assert.match(alerts(), /Couldn't load which service types the Plan tab enables/i);
  assert.ok(
    net.logs.some((l) => l.tag === "patch" && /Plan tab/i.test(l.message)),
    `expected a [patch] line naming the Plan tab's filter — got ${JSON.stringify(net.logs)}`,
  );
});

test("Planning Center not connected says to connect it — no alert, no log, no service-type read", async (t) => {
  const net = stubNetwork(t, { pcoConfigured: false });
  await mount();
  assert.equal(!!screen.queryByText(/Connect Planning Center/i), true);
  assert.equal(alerts(), "", "not connected is a state, not a failure");
  assert.deepEqual(net.logs, []);
  assert.equal(net.sent("GET /api/service-types").length, 0, "without credentials the read can only fail, so it is not made");
});

test("control: connected with no service types says there are none to assign, with no alert", async (t) => {
  const net = stubNetwork(t, { types: [] });
  await mount();
  assert.equal(!!screen.queryByText(/No service types to assign/i), true);
  assert.equal(!!screen.queryByText(/Connect Planning Center/i), false, "it IS connected");
  assert.equal(alerts(), "");
  assert.deepEqual(net.logs, []);
});

test("control: a filter that loads narrows the list, with no alert", async (t) => {
  stubNetwork(t, { allowed: ["st1"] });
  await mount();
  assert.equal(!!screen.queryByText("Weekend"), true);
  assert.equal(!!screen.queryByText("Youth"), false, "the Plan tab enables only Weekend");
  assert.equal(alerts(), "");
});

// Two assignments changed before the editor re-renders both land: each change used
// to spread the render's `assignments` prop and replace the whole object, so the
// second erased the first. Rendered with an onChange that never feeds back, each
// call applied to the assignments the way the editor applies it.
test("two assignments changed before a re-render both land", async (t) => {
  stubNetwork(t);
  type Change = PatchAssignments | ((prev: PatchAssignments) => PatchAssignments);
  const calls: Change[] = [];
  const start: PatchAssignments = { byServiceType: {}, byPlan: {} };
  const { container } = render(
    React.createElement(PatchWeekly, {
      variants: [{ id: "v1", name: "Acoustic", overrides: {} }],
      assignments: start,
      plan: null,
      onChange: ((c: Change) => void calls.push(c)) as never,
    }),
  );
  await settle();
  await settle();
  await settle();
  const selects = [...container.querySelectorAll("select")];
  assert.equal(selects.length, 2, "one select per service type");
  await act(async () => {
    fireEvent.change(selects[0]!, { target: { value: "v1" } });
    fireEvent.change(selects[1]!, { target: { value: "v1" } });
  });
  const after = calls.reduce<PatchAssignments>((acc, c) => (typeof c === "function" ? c(acc) : c), start);
  assert.deepEqual(after.byServiceType, { st1: "v1", st2: "v1" }, "the second assignment erased the first");
});

// A standing assignment for a service type Planning Center no longer lists had no row, so
// it could not be cleared. It is a row now, beside whatever the Plan tab narrows the list
// to, and only once the list has been read.
const GONE = "99 (not in Planning Center)";
const VARIANT = { id: "v1", name: "Acoustic", overrides: {} };

/** The panel over assignments it can change, as the editor holds them. */
async function mountEditing(byServiceType: Record<string, string>) {
  let now: PatchAssignments = { byServiceType, byPlan: {} };
  function Editor() {
    const [assignments, setAssignments] = React.useState(now);
    return React.createElement(PatchWeekly, {
      variants: [VARIANT],
      assignments,
      plan: null,
      onChange: (change) => setAssignments((now = change(now))),
    });
  }
  const { container } = render(React.createElement(Editor));
  await settle();
  await settle();
  await settle();
  return {
    assigned: () => now.byServiceType,
    /** Each row as the operator reads it, "label: choice". */
    rows: () => [...container.querySelectorAll("select")].map((s) => `${s.previousElementSibling?.textContent ?? ""}: ${s.selectedOptions[0]?.textContent ?? ""}`),
    clear: (i: number) => act(async () => void fireEvent.change(container.querySelectorAll("select")[i]!, { target: { value: "" } })),
  };
}

test("an assignment for a type Planning Center no longer lists is a row, and Default patch clears it", async (t) => {
  stubNetwork(t, { allowed: ["st1"] });
  const panel = await mountEditing({ st1: "v1", "99": "v1" });
  assert.deepEqual(panel.rows(), ["Weekend: Acoustic", `${GONE}: Acoustic`]);
  await panel.clear(1);
  assert.deepEqual(panel.assigned(), { st1: "v1" });
  assert.deepEqual(panel.rows(), ["Weekend: Acoustic"], "the row stayed with nothing left to clear");
});

test("it is a row when Planning Center lists no types at all", async (t) => {
  stubNetwork(t, { types: [] });
  assert.deepEqual((await mountEditing({ "99": "v1" })).rows(), [`${GONE}: Acoustic`]);
});

test("an assignment for a type the Plan tab has switched off is a row by its name, and Default patch clears it", async (t) => {
  stubNetwork(t, { allowed: ["st1"] });
  const panel = await mountEditing({ st2: "v1" });
  assert.deepEqual(panel.rows(), ["Weekend: Default patch", "Youth (inactive): Acoustic"]);
  assert.deepEqual(panel.assigned(), { st2: "v1" }, "drawing the row changed what is saved");
  await panel.clear(1);
  assert.deepEqual(panel.assigned(), {});
  assert.deepEqual(panel.rows(), ["Weekend: Default patch"]);
});

test("with every type active, none is called inactive", async (t) => {
  stubNetwork(t);
  assert.deepEqual((await mountEditing({ st2: "v1" })).rows(), ["Weekend: Default patch", "Youth: Acoustic"]);
});

for (const [when, setup] of [["after a failed read", { failing: "types" }], ["with Planning Center not connected", { pcoConfigured: false }]] as const) {
  test(`${when}, no assigned type is called gone`, async (t) => {
    stubNetwork(t, setup);
    const panel = await mountEditing({ "99": "v1" });
    assert.deepEqual(panel.rows(), []);
    assert.doesNotMatch(document.body.textContent ?? "", /not in Planning Center/);
  });
}
