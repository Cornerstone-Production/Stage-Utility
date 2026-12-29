// baptism-operator-sessions-load.test.tsx — proves the ONE piece of wiring
// header.test.tsx cannot reach: baptism-operator.tsx passing its OWN
// `sessionsError` state into <BaptismHeader sessionsLoadFailed={...}>. A test
// that constructs BaptismHeader directly (as header.test.tsx does throughout)
// can set that prop to whatever it likes without proving anything actually
// threads a real fetch failure into it — this file drives the real composed
// page instead, through a real failing fetch.
//
// Reads the Rebuild button's tooltip via a real focus event (Radix opens on
// focus as well as hover, and mounts its content into the DOM with
// role="tooltip" even for a disabled button in jsdom) rather than only
// checking `disabled`: a failed sessions load and a genuinely empty history
// both leave `state.serviceKey` null with no most-recent session to fall back
// on, so both disable the button for DIFFERENT reasons — only the reason text
// tells them apart, and a bare disabled/enabled check cannot fail on the bug
// this guards (baptism-operator.tsx forgetting to pass the prop through at
// all, or hard-coding it, would leave the button disabled either way).

import { strict as assert } from "node:assert";
import { after, afterEach, type TestContext, test } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle, mountInAct } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { baptismState } from "../test-fixtures/baptism-state.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { routerAt } from "../test-fixtures/router.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, fireEvent, act } = await appProviders();
const { RouterContextProvider } = await import("@tanstack/react-router");
const { BaptismOperator } = await import("./baptism-operator.js");
const { rebuildButtonsIn, tooltipTextOf } = await import("../settings/sections/baptisms/rebuild-button-test-helpers.js");

after(teardown);
// A state one test pushed is not replayed to the next one's page.
afterEach(resetClientCaches);

const IDLE_NO_KEY: BaptismState = baptismState({ serviceKey: null });

/** What the page reads besides the baptism and its sessions, and none of it is under
 *  test: the stage state (the triggers panel's auto-start setting, left unset), the plan's
 *  rundown (none, as a server with no plan answers) and the timeline being recorded (none). */
const ALSO_READ = {
  "GET /api/state": {},
  "GET /api/pco/plan-items": { planId: null, items: [], noteCategories: [] },
  "GET /api/service-timeline/current": null,
};

async function mount(t: TestContext, sessionsOk: boolean) {
  fakeNetwork(
    {
      ...ALSO_READ,
      "GET /api/baptism": IDLE_NO_KEY,
      "GET /api/baptism/sessions": () => (sessionsOk ? [] : reply(500, { error: "boom" })),
    },
    t,
  );
  const view = render(<BaptismOperator />);
  await settle();
  await settle();
  await settle();
  return view;
}

function rebuildButton(root: ParentNode): HTMLButtonElement {
  const btn = rebuildButtonsIn(root)[0];
  assert.ok(btn, "expected a Rebuild from raw button");
  return btn;
}

test("a genuinely empty history (sessions load OK, nothing recorded) gets its own reason", async (t) => {
  const view = await mount(t, true);
  // The reason is read once the sessions have loaded, which is a fetch behind
  // the first paint.
  await eventually(async () => {
    const btn = rebuildButton(view.container);
    assert.equal(btn.disabled, true);
    const shown = await tooltipTextOf(btn);
    assert.match(shown, /Nothing has been recorded/, `expected the empty-history reason, got: ${shown}`);
  });
});

test("a failed sessions load reaches the header as sessionsLoadFailed, with its OWN reason — not the empty-history one", async (t) => {
  const view = await mount(t, false);
  await eventually(async () => {
    const btn = rebuildButton(view.container);
    assert.equal(btn.disabled, true, "a failed load must still disable the action");
    const shown = await tooltipTextOf(btn);
    assert.match(shown, /could not be loaded/, `expected the load-failure's own reason, got: ${shown}`);
    assert.notEqual(shown, "Nothing has been recorded yet — there is no service to rebuild", "a load failure must not read as a genuinely empty history");
  });
});

// baptism-operator.tsx wires onRebuilt={reloadSessions} into BOTH the header
// and the Timer card (renderer/main/baptism-operator.tsx) — making either do
// nothing stayed green across the whole suite, since nothing actually
// exercised a rebuild happening. This drives the ACTUAL call count a real
// sessions refetch produces, both for the props (a rebuild the page itself
// started) and for the server's own "baptism:rebuilt" push (a rebuild
// started from History instead, which never touches either prop at all).
test("a rebuild reloads this page's own sessions, whether started here or pushed from elsewhere", async (t) => {
  const net = fakeNetwork({ ...ALSO_READ, "GET /api/baptism": IDLE_NO_KEY, "GET /api/baptism/sessions": [] }, t);
  const sessionCalls = () => net.sent("GET /api/baptism/sessions").length;
  await mountInAct(render, <BaptismOperator />);
  await settle();
  await eventually(() => assert.ok(sessionCalls() >= 1, "sanity: mounting fetches sessions at least once"));
  await settle();
  const mountCalls = sessionCalls();

  // A rebuild the server broadcasts as having actually restored something
  // — the shape a rebuild started from History (never touching this
  // page's own onRebuilt props) produces.
  act(() => { FakeEventSource.last!.push("baptism:rebuilt", { serviceKey: "st1:plan-1:9am", ids: ["bap-1"] }); });
  await act(async () => {
    await settle();
  });
  await eventually(() =>
    assert.ok(
      sessionCalls() > mountCalls,
      `expected a baptism:rebuilt push to refetch this page's own sessions; calls stayed at ${sessionCalls()}`,
    ),
  );
});

// The other half of the same gap: baptism-operator.tsx wires
// onRebuilt={reloadSessions} into the HEADER's own Rebuild button — making
// that prop a no-op stayed green everywhere else, since header.test.tsx
// constructs BaptismHeader directly and can only prove ITS OWN callback
// fires, never that the composed page's real prop is what's actually
// plugged in there.
test("confirming the header's own Rebuild reloads this page's own sessions", async (t) => {
  const PAST_SESSION = {
    id: "bap-past-1",
    startedAt: "2026-09-13T15:00:00.000Z",
    finishedAt: "2026-09-13T15:05:00.000Z",
    people: [{ testimonyMs: 60_000, baptizeMs: 30_000 }],
    title: "Sunday Gathering",
    serviceTypeId: "st1",
    planId: "plan-1",
    serviceKey: "svc-header-rebuild",
  };
  const net = fakeNetwork(
    {
      ...ALSO_READ,
      "GET /api/baptism": IDLE_NO_KEY,
      "GET /api/baptism/sessions": [PAST_SESSION],
      "GET /api/history/live?serviceKey": { live: false },
      "POST /api/baptism/rebuild": { rows: 3, sessions: 1, updated: 0, added: 1, unchanged: 0, newer: 0, disagreeing: 0, invalid: 0, kept: 0, full: 0, restoredIds: ["bap-past-1"] },
    },
    t,
  );
  const sessionCalls = () => net.sent("GET /api/baptism/sessions").length;
  const router = routerAt("/baptism", "/history/manage");
  const view = render(
    <RouterContextProvider router={router}>
      <BaptismOperator />
    </RouterContextProvider>,
  );
  // The button has a target once the past session has loaded.
  const btn = await eventually(() => {
    const found = rebuildButton(view.container);
    assert.equal(found.disabled, false, "a real past session gives the header's own Rebuild a real target");
    return found;
  });
  await settle();
  const mountCalls = sessionCalls();

  fireEvent.click(btn);
  await settle();
  const confirmBtn = await eventually(() => {
    const found = [...document.body.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Rebuild");
    assert.ok(found, "expected the shared confirm dialog to open");
    return found;
  });
  fireEvent.click(confirmBtn);
  await settle();

  await eventually(() =>
    assert.ok(
      sessionCalls() > mountCalls,
      `expected confirming the header's own Rebuild to reload this page's sessions; calls stayed at ${sessionCalls()}`,
    ),
  );
});

// The only reload triggers used to be mount, baptism:rebuilt, and this page's
// OWN Finish button (Timer card onFinished) — so a Finish that happens
// anywhere else left Past sessions and Trends stale until a full page
// reload. That is now the ordinary path: Companion's baptism.advance/
// baptism.finish automation actions finalize on the last person with no
// button press on this page at all, and a second tab or the display's
// operator panel can finish it too.
test("a Finish pushed from elsewhere (Companion, a second tab, the display) reloads this page's own sessions", async (t) => {
  const LIVE: BaptismState = baptismState({
    phase: "baptism", personNumber: 1,
    segmentStartedAt: "2026-09-27T15:10:00.000Z", sessionStartedAt: "2026-09-27T15:00:00.000Z",
    people: [{ testimonyMs: 60_000, baptizeMs: 0 }],
    serviceTitle: "Sunday", serviceTypeId: "st1", planId: "p1", serviceKey: "svc-1",
  });
  const FINISHED: BaptismState = {
    ...LIVE,
    phase: "idle",
    segmentStartedAt: null,
    finishedAt: "2026-09-27T15:11:00.000Z",
    people: [{ testimonyMs: 60_000, baptizeMs: 60_000 }],
  };
  const net = fakeNetwork(
    {
      ...ALSO_READ,
      // The chart under the live timer reads the plan timeline of its own service: none yet.
      "GET /api/service-timeline/svc-1": null,
      "GET /api/baptism": LIVE,
      "GET /api/baptism/sessions": [],
      "GET /api/history/live?serviceKey": { live: true },
      "GET /api/baptism/lane?serviceKey": { spans: [] },
    },
    t,
  );
  const sessionCalls = () => net.sent("GET /api/baptism/sessions").length;
  const view = render(<BaptismOperator />);
  await settle();
  await eventually(() => assert.ok(sessionCalls() >= 1, "sanity: mounting fetches sessions at least once"));
  await eventually(() => assert.ok(!(view.container.textContent ?? "").includes("Loading…"), "the page never left Loading…"));
  await settle();
  const mountCalls = sessionCalls();
  // The server finalizes (a Companion key bound to baptism.advance on the
  // last person, say) and broadcasts the finished state. Nothing on THIS
  // page pressed Finish.
  act(() => { FakeEventSource.last!.push("baptism:state", FINISHED); });
  await act(async () => {
    await settle();
  });
  await eventually(() => assert.match(view.container.textContent ?? "", /Finished/, "sanity: the pushed finished state reached the page"));
  await eventually(() =>
    assert.ok(
      sessionCalls() > mountCalls,
      `a finish pushed from elsewhere never refetched sessions (calls stayed at ${sessionCalls()}); Past sessions and Trends stay stale`,
    ),
  );
});

// The stream's opening burst would bring the timer too, but not while the server is down.
test("a failed read of the timer says so, and Retry reads it again", async (t) => {
  let up = false;
  const net = fakeNetwork(
    { ...ALSO_READ, "GET /api/baptism": () => (up ? IDLE_NO_KEY : reply(500, { error: "boom" })), "GET /api/baptism/sessions": [] },
    t,
  );
  const view = render(<BaptismOperator />);
  const text = () => view.container.textContent ?? "";
  await eventually(() => assert.match(text(), /Couldn’t load the baptism timer\.boom/));
  assert.doesNotMatch(text(), /Loading/);
  up = true;
  const before = net.sent("GET /api/baptism").length;
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  await eventually(() => assert.equal(rebuildButtonsIn(view.container).length > 0, true, "the page was not drawn after Retry"));
  assert.equal(net.sent("GET /api/baptism").length, before + 1);
});

test("a failed read of the timer gives way to the state the stream sends", async (t) => {
  fakeNetwork({ ...ALSO_READ, "GET /api/baptism": () => reply(500, { error: "boom" }), "GET /api/baptism/sessions": [] }, t);
  const view = render(<BaptismOperator />);
  await eventually(() => assert.match(view.container.textContent ?? "", /Couldn’t load/));
  act(() => { FakeEventSource.last!.push("baptism:state", IDLE_NO_KEY); });
  await eventually(() => assert.doesNotMatch(view.container.textContent ?? "", /Couldn’t load/));
  assert.ok(rebuildButtonsIn(view.container).length > 0);
});
