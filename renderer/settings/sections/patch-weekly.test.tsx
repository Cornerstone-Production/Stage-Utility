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
import { appProviders } from "../../test-fixtures/app-providers.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

// The panel reads the shared service types query, so it stands inside the query client as the app does.
const { render, screen, cleanup, fireEvent, act } = await appProviders();
const React = await import("react");
const { useStageLiveWiring } = await import("../../app/live-wiring.js");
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
    net.logs.filter((l) => /the service types/i.test(l.message)).length === 1,
    `expected one line naming the service types — got ${JSON.stringify(net.logs)}`,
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
  const held = { now: { byServiceType, byPlan: {} } as PatchAssignments };
  const apply = (change: (prev: PatchAssignments) => PatchAssignments) => (held.now = change(held.now));
  function Editor() {
    const [assignments, setAssignments] = React.useState(held.now);
    return React.createElement(PatchWeekly, {
      variants: [VARIANT],
      assignments,
      plan: null,
      onChange: (change) => setAssignments(apply(change)),
    });
  }
  const { container } = render(React.createElement(Editor));
  await settle();
  await settle();
  await settle();
  return {
    assigned: () => held.now.byServiceType,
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

// Each says what it is instead: a panel that drew nothing, or its rows from a list it never read, would pass "none is called gone".
for (const [when, setup, says] of [
  ["after a failed read", { failing: "types" }, /Couldn't load the service types/],
  ["with Planning Center not connected", { pcoConfigured: false }, /Connect Planning Center/],
] as const) {
  test(`${when}, no assigned type is called gone`, async (t) => {
    stubNetwork(t, setup);
    const panel = await mountEditing({ "99": "v1" });
    assert.deepEqual(panel.rows(), []);
    assert.match(document.body.textContent ?? "", says);
    assert.doesNotMatch(document.body.textContent ?? "", /not in Planning Center/);
  });
}

test("while the list is still being read, no assigned type is called gone, and the panel says it is loading", async (t) => {
  fakeNetwork(
    {
      "GET /api/service-types": () => new Promise(() => {}),
      "GET /api/state": () => ({ ...DEFAULT_STAGE_STATE, pcoConfigured: true }),
    },
    t,
  );
  const panel = await mountEditing({ "99": "v1" });
  assert.deepEqual(panel.rows(), []);
  assert.match(document.body.textContent ?? "", /Loading service types…/);
  assert.doesNotMatch(document.body.textContent ?? "", /not in Planning Center|No service types to assign/);
});

// The list belongs to the account it was read under. Once Planning Center is connected to another account,
// a type that account has was called gone, judged against the old account's list until the new one landed.
test("after Planning Center is connected again, no type is called gone until the new list has landed", async (t) => {
  let connected = true;
  let listed: () => unknown = () => TYPES;
  fakeNetwork(
    {
      "GET /api/service-types": () => listed(),
      "GET /api/state": () => ({ ...DEFAULT_STAGE_STATE, pcoConfigured: connected }),
    },
    t,
  );
  const { reloadStageState } = await import("../../main/use-stage-state.js");
  const panel = await mountEditing({ st9: "v1" });
  assert.deepEqual(panel.rows(), [...TYPES.map((x) => `${x.name}: Default patch`), "st9 (not in Planning Center): Acoustic"]);
  connected = false;
  await act(async () => void (await reloadStageState()));
  await settle();
  assert.match(document.body.textContent ?? "", /Connect Planning Center/);
  let land: (types: ServiceTypeDTO[]) => void = () => {};
  listed = () => new Promise((resolve) => (land = resolve));
  connected = true;
  await act(async () => void (await reloadStageState()));
  await settle();
  const text = () => document.body.textContent ?? "";
  assert.doesNotMatch(text(), /not in Planning Center/, "a type was called gone on the last account's list");
  await act(async () => land([{ id: "st9", name: "Nine" }]));
  await settle();
  assert.deepEqual(panel.rows(), ["Nine: Acoustic"]);
});

/** What the page does beside the panel: hear the server's connection states, as the app does. */
function Wired() {
  useStageLiveWiring();
  return null;
}
const pcoStates = (connection: "connected" | "connecting") => [{ id: "planning-center", enabled: true, connection, message: null, config: {} }];
const push = (connection: "connected" | "connecting") => act(async () => FakeEventSource.last?.push("integrations:state-changed", pcoStates(connection)));

// An account change keeps Planning Center connected: credentials are applied (connecting) and checked (connected).
// The app refreshes the shared list on that, and until it lands the old account's list says nothing about what is gone.
test("when the account changes with Planning Center staying connected, no type is called gone until the new list has landed", async (t) => {
  let listed: () => unknown = () => TYPES;
  fakeNetwork({ "GET /api/service-types": () => listed(), "GET /api/state": () => ({ ...DEFAULT_STAGE_STATE, pcoConfigured: true }) }, t);
  render(React.createElement(Wired));
  const panel = await mountEditing({ st9: "v1" });
  await push("connected");
  assert.deepEqual(panel.rows(), [...TYPES.map((x) => `${x.name}: Default patch`), "st9 (not in Planning Center): Acoustic"]);
  let land: (types: ServiceTypeDTO[]) => void = () => {};
  listed = () => new Promise((resolve) => (land = resolve));
  await push("connecting");
  await push("connected");
  await settle();
  assert.doesNotMatch(document.body.textContent ?? "", /not in Planning Center/, "a type was called gone on the last account's list");
  await act(async () => land([{ id: "st9", name: "Nine" }]));
  await settle();
  assert.deepEqual(panel.rows(), ["Nine: Acoustic"]);
});

test("a list kept from a refresh that failed is shown, and calls no type gone", async (t) => {
  let listed: () => unknown = () => TYPES;
  fakeNetwork({ "GET /api/service-types": () => listed(), "GET /api/state": () => ({ ...DEFAULT_STAGE_STATE, pcoConfigured: true }) }, t);
  render(React.createElement(Wired));
  const panel = await mountEditing({ st9: "v1" });
  await push("connected");
  listed = () => reply(503, { error: "down" });
  await push("connecting");
  await push("connected");
  await settle();
  await settle();
  assert.deepEqual(panel.rows(), TYPES.map((x) => `${x.name}: Default patch`));
  assert.doesNotMatch(document.body.textContent ?? "", /not in Planning Center/);
});
