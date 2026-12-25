// header.test.tsx — the Baptisms header's Rebuild from raw action: which
// service it targets, when it is disabled and why, that it confirms before
// writing naming the service, and that it reports what the server actually
// changed — success and failure alike.
//
// NOT proved here: the header's LAYOUT — position: sticky, the ResizeObserver
// measurement, the action group's wrap — jsdom lays out nothing and loads no
// stylesheet. Driven in a real browser instead.
//
// The rendered TOOLTIP TEXT, on the other hand, IS provable here: Radix opens
// its tooltip on keyboard focus as well as hover, and `fireEvent.focus` on the
// trigger mounts the content into the DOM with `role="tooltip"` — including on
// a DISABLED button (jsdom does not enforce a real browser's "a disabled
// element cannot receive focus," which is exactly what makes this usable for a
// disabled Rebuild button's own reason). `tooltipTextOf` below does this. A
// few tests still call `baptismRebuildDisabledReason` directly rather than
// through a mount, where checking that EVERY reason the function can produce
// is textually distinct is the point, not any one rendered instance of it.
//
// "Live" is answered by the server (GET /api/history/live), never guessed
// from a record this page happens to already hold — the header re-asks on
// mount, on a target change, on every "service-timeline:history" push
// (treated as a HINT to re-ask, never an answer), and on a slow backstop
// interval while blocked, for the two ways a service can stop recording with
// no push ever following (see header-live-e2e.test.tsx, which drives that
// backstop against the REAL recorders rather than a stub).

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, mock, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../../test-dom.js";
import { baptismState } from "../../../test-fixtures/baptism-state.js";
import { FakeEventSource } from "../../../test-fixtures/fake-event-source.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

// `FakeEventSource.last` is whichever instance api.ts's SSE client most
// recently constructed — what the "a push is a hint, never an answer" tests
// below use to prove it.
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { TooltipProvider, ConfirmHost, Toaster } = await import("../../../components/ui/index.js");
const { BaptismHeader } = await import("./header.js");
const { describeBaptismRebuild, baptismRebuildDisabledReason } = await import("./rebuild.js");
const { rebuildButtonsIn, tooltipTextOf } = await import("./rebuild-button-test-helpers.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const IDLE: BaptismState = baptismState({ serviceKey: null });

function session(overrides: Partial<BaptismSession> = {}): BaptismSession {
  return {
    id: "bap-1",
    startedAt: "2026-09-20T15:00:00.000Z",
    finishedAt: "2026-09-20T15:17:23.000Z",
    people: [],
    title: "Sunday Gathering",
    serviceTypeId: null,
    planId: null,
    serviceKey: "weekend:plan-1:1100",
    ...overrides,
  };
}

/** What the server answers in the running test. `live` answers GET /api/history/live (a plain
 *  boolean, a function of the requested serviceKey, or a function returning `null` to leave that
 *  request hanging until `releasePendingLive` below fires it) — a plain boolean or per-key
 *  function resolves IMMEDIATELY, which is what most tests want; `null` lets a
 *  test observe the "checking" state before choosing when the answer lands.
 *  `liveRefused` answers it 503 instead. `rebuildAnswer` answers POST /api/baptism/rebuild,
 *  or is the body of its 4xx/5xx answer when `rebuildStatus` is set — including its own
 *  `code`, the same machine-readable field the real `error()` helper puts on the wire for
 *  ServiceIsLiveError ("live") and NoRawRowsError ("no-raw-rows"), which are
 *  BOTH 409s and must not be told apart by status alone. */
interface Answers {
  live?: boolean | ((serviceKey: string) => boolean | null);
  liveRefused?: boolean;
  rebuildAnswer?: unknown;
  rebuildStatus?: number;
}

let answers: Answers = {};
const pendingLive: (() => void)[] = [];
const releasePendingLive = () => {
  while (pendingLive.length) pendingLive.shift()!();
};

const net = fakeNetwork({
  "GET /api/history/live?serviceKey": (req) => {
    if (answers.liveRefused) return reply(503, { error: "Service Unavailable" });
    const key = req.query.get("serviceKey") ?? "";
    const live = typeof answers.live === "function" ? answers.live(key) : (answers.live ?? false);
    if (live === null) {
      return new Promise((resolve) => {
        pendingLive.push(() => resolve({ live: false }));
      });
    }
    return { live };
  },
  "POST /api/baptism/rebuild": () => {
    if (answers.rebuildStatus && answers.rebuildStatus >= 400) {
      const a = answers.rebuildAnswer as { error?: string; code?: string } | undefined;
      const errBody: { error: string; code?: string } = { error: a?.error ?? "Rebuild refused" };
      if (a?.code) errBody.code = a.code;
      return reply(answers.rebuildStatus, errBody);
    }
    // restoredIds is a REQUIRED field on the real BaptismRebuildOutcome
    // (history-edit.ts) — omitting it here used to go unnoticed because
    // runBaptismRebuild called onRebuilt() before ever reading it; now that
    // it decides whether to call onRebuilt() at all, an outcome missing it
    // threw and read as "Rebuild failed" instead of the intended default.
    return answers.rebuildAnswer ?? { rows: 3, sessions: 1, updated: 1, added: 0, unchanged: 0, newer: 0, disagreeing: 0, invalid: 0, kept: 0, full: 0, restoredIds: [] };
  },
});

beforeEach(() => {
  answers = {};
  pendingLive.length = 0;
  net.requests.length = 0;
});

/** The rebuild POSTs and the live reads so far in this test. */
const rebuildPosts = () => net.sent("POST /api/baptism/rebuild");
const liveReads = () => net.sent("GET /api/history/live?serviceKey");

async function mount(
  state: BaptismState,
  sessions: BaptismSession[] = [],
  opts: Answers & { sessionsLoadFailed?: boolean } = {},
) {
  answers = opts;
  let rebuiltCount = 0;
  const view = render(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(BaptismHeader, {
        state,
        sessions,
        sessionsLoadFailed: opts.sessionsLoadFailed ?? false,
        onRebuilt: () => {
          rebuiltCount += 1;
        },
      }),
      React.createElement(ConfirmHost),
      React.createElement(Toaster),
    ),
  );
  await settle();
  await settle(); // one more turn for the live-check's own fetch to resolve and re-render
  return {
    view,
    rebuiltCount: () => rebuiltCount,
  };
}

function rebuildButton(root: ParentNode): HTMLButtonElement {
  const btn = rebuildButtonsIn(root)[0];
  assert.ok(btn, "expected a Rebuild from raw button in the header's action group");
  return btn;
}

/** Press Rebuild from raw once it is enabled. It is disabled until the sessions
 *  and the live check have been read, and a click on a disabled button does
 *  nothing, so the confirm never opens. */
async function clickRebuild(root: ParentNode): Promise<void> {
  await eventually(() => assert.equal(rebuildButton(root).disabled, false, "the Rebuild button never enabled"));
  fireEvent.click(rebuildButton(root));
}

const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const findButton = (root: ParentNode, label: string) =>
  [...root.querySelectorAll("button")].find((b) => text(b) === label) as HTMLElement | undefined;

/** The NEWEST toast only — matches history-rebuild-from-raw.test.tsx's own
 *  helper exactly: toasts linger across tests in one jsdom document, so
 *  reading the whole document would let a PREVIOUS test's message satisfy an
 *  assertion about this one. */
function lastToast(): string {
  const all = [...document.querySelectorAll(".text-footnote")];
  return all.length ? text(all[all.length - 1]!) : "NO TOAST";
}

/** Lets a resolved fetch promise and the state update it triggers land, WITHOUT
 *  going through settle()'s own `setTimeout` — see plan-attachment-retry.test.tsx
 *  and session-chart-refetch.test.tsx, which established this idiom: once
 *  mock.timers fakes setTimeout/setInterval, settle()'s internal
 *  `setTimeout(resolve, 0)` never fires on its own, and `await settle()` hangs
 *  forever. setImmediate stays real throughout, so this is the one flush that
 *  works both with and without fake timers enabled. */
async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setImmediate(r));
    });
  }
}

test("nothing recorded yet disables the action, with no server round trip needed to know that", async () => {
  const { view } = await mount(IDLE, []);
  assert.equal(rebuildButton(view.container).disabled, true);
  fireEvent.click(rebuildButton(view.container));
  await settle();
  assert.equal(rebuildPosts().length > 0, false, "a disabled button must not reach the server");
});

test("targets the current session's serviceKey when the page is showing one", async () => {
  const state: BaptismState = { ...IDLE, phase: "idle", finishedAt: "2026-09-20T15:17:23.000Z", serviceKey: "svc-current" };
  const { view } = await mount(state, [session({ serviceKey: "svc-old" })], { live: false });
  await eventually(() => assert.equal(rebuildButton(view.container).disabled, false));
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  const rebuild = await eventually(() => {
    const found = rebuildPosts()[0];
    assert.ok(found, "expected a POST to /api/baptism/rebuild");
    return found;
  });
  assert.deepEqual(rebuild.body, { serviceKey: "svc-current" });
});

test("falls back to the most recent past session's serviceKey when state.serviceKey is null", async () => {
  const { view } = await mount(IDLE, [session({ serviceKey: "svc-past" })], { live: false });
  await eventually(() => assert.equal(rebuildButton(view.container).disabled, false));
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  const rebuild = await eventually(() => {
    const found = rebuildPosts()[0];
    assert.ok(found, "expected a POST to /api/baptism/rebuild");
    return found;
  });
  assert.deepEqual(rebuild.body, { serviceKey: "svc-past" });
});

test("disabled while the SERVER says the target is live", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-live" };
  const { view } = await mount(state, [], { live: true });
  await eventually(() => assert.equal(rebuildButton(view.container).disabled, true, "the server's own 'live' answer must disable the action rather than only error on click"));
});

test("a DIFFERENT service being live does not disable this one", async () => {
  const state: BaptismState = { ...IDLE, phase: "idle", finishedAt: "2026-09-20T15:17:23.000Z", serviceKey: "svc-finished" };
  const { view } = await mount(state, [], { live: (key) => key === "svc-someone-else-is-recording" });
  await eventually(() => assert.equal(rebuildButton(view.container).disabled, false));
});

test("cancelling the confirm reaches neither the server nor onRebuilt", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-a" };
  const { view, rebuiltCount } = await mount(state, [], { live: false });
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(findButton(document.body, "Cancel")!);
  await settle();
  assert.equal(rebuildPosts().length > 0, false);
  assert.equal(rebuiltCount(), 0);
});

// A rebuild that restored something also brings the server's own
// "baptism:rebuilt" push, but onRebuilt still fires from the answer itself:
// a push lost to an SSE reconnect must not leave Past sessions stale.
test("confirming a rebuild that restored something calls onRebuilt from its own answer", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-a" };
  const { view, rebuiltCount } = await mount(state, [], {
    live: false,
    rebuildAnswer: { rows: 5, sessions: 2, updated: 1, added: 1, unchanged: 0, newer: 0, disagreeing: 0, invalid: 0, kept: 0, full: 0, restoredIds: ["restored-1"] },
  });
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  await eventually(() => assert.equal(rebuiltCount(), 1, "onRebuilt must fire so Past sessions/Trends reload, push or no push"));
});

test("confirming a NO-OP rebuild (nothing restored) calls onRebuilt directly — no push will ever follow it", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-a" };
  const { view, rebuiltCount } = await mount(state, [], {
    live: false,
    rebuildAnswer: { rows: 5, sessions: 2, updated: 0, added: 0, unchanged: 2, newer: 0, disagreeing: 0, invalid: 0, kept: 0, full: 0, restoredIds: [] },
  });
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  await eventually(() => assert.equal(rebuiltCount(), 1, "a no-op rebuild's onRebuilt is the ONLY reload it gets — history-edit.ts never broadcasts for it"));
});

test("describeBaptismRebuild names updated, added, newer, disagreeing and kept — never just a bare count", () => {
  assert.equal(
    describeBaptismRebuild({
      rows: 5,
      sessions: 6,
      updated: 1,
      added: 1,
      unchanged: 0,
      newer: 1,
      disagreeing: 1,
      invalid: 0,
      kept: 3,
      full: 0,
      restoredIds: [],
    }),
    "Rebuilt from raw: 1 updated, 1 added, 1 newer than their rows, 1 disagreeing with the rows, 3 left alone",
  );
});

test("describeBaptismRebuild names a full store only when it turned any session away", () => {
  assert.equal(
    describeBaptismRebuild({
      rows: 3,
      sessions: 1,
      updated: 0,
      added: 1,
      unchanged: 0,
      newer: 0,
      disagreeing: 0,
      invalid: 0,
      kept: 0,
      full: 2,
      restoredIds: [],
    }),
    "Rebuilt from raw: 0 updated, 1 added, the store is full, so 2 were not added",
  );
  assert.doesNotMatch(
    describeBaptismRebuild({
      rows: 3,
      sessions: 1,
      updated: 0,
      added: 1,
      unchanged: 0,
      newer: 0,
      disagreeing: 0,
      invalid: 0,
      kept: 0,
      full: 0,
      restoredIds: [],
    }),
    /full/,
    "full:0 must not mention the store being full at all",
  );
});

// ── "live" is asked of the server, and a push is a hint, never an answer ───

test("the target service has ENDED (server says not live) — the button is usable", async () => {
  const state: BaptismState = { ...IDLE, finishedAt: "2026-09-20T15:17:23.000Z", serviceKey: "svc-done" };
  const { view } = await mount(state, [], { live: false });
  await eventually(() => assert.equal(rebuildButton(view.container).disabled, false, "disabled for a service the server says has ended"));
});

test("target LIVE, then an unrelated push arrives — stays disabled (a push is a hint to re-ask, not an answer)", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-live" };
  const { view } = await mount(state, [], { live: (key) => key === "svc-live" });
  assert.equal(rebuildButton(view.container).disabled, true, "precondition: live");
  const before = liveReads().length;
  await act(async () => {
    FakeEventSource.last?.push("service-timeline:history", { serviceKey: "svc-last-week", endedAt: "2026-09-13T16:30:00.000Z" });
  });
  await settle();
  const after = liveReads().length;
  assert.ok(after > before, "a push must trigger a re-ask, not be read as the answer");
  assert.equal(rebuildButton(view.container).disabled, true, "still live — an unrelated broadcast must not enable it");
});

test("target finished last week; a push about THAT service arrives — the re-ask confirms it is still not live", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-last-week", finishedAt: "2026-09-13T15:17:23.000Z" };
  const { view } = await mount(state, [], { live: false });
  await eventually(() => assert.equal(rebuildButton(view.container).disabled, false, "precondition: not live"));
  await act(async () => {
    FakeEventSource.last?.push("service-timeline:history", { serviceKey: "svc-last-week", endedAt: "2026-09-13T16:30:00.000Z" });
  });
  await settle();
  await eventually(() => assert.equal(rebuildButton(view.container).disabled, false, "a push about a long-finished service must not disable it"));
});

// ── A target change drops the previous key's answer, rather than inherit it ─

test("a target change reads as 'checking', never the previous key's own answer, until its own answer arrives", async () => {
  const opts = {
    // A reads as not-live immediately; B's own answer is held open (see
    // `live`'s own `null` contract) so the test can observe the gap.
    live: (key: string) => (key === "svc-b" ? null : false),
  };
  const { view } = await mount({ ...IDLE, serviceKey: "svc-a" }, [], opts);
  await eventually(() => assert.equal(rebuildButton(view.container).disabled, false, "precondition: A reads as not live"));
  const beforeSwitch = await tooltipTextOf(rebuildButton(view.container));
  assert.doesNotMatch(beforeSwitch, /[Cc]hecking/, "precondition: not already showing 'checking'");

  // Re-render with a DIFFERENT target while B's own answer is still held
  // open — if the previous key's "not live" survived the switch, the
  // button would read enabled here, which is exactly the race a click
  // could turn into a 409.
  const { rerender } = view;
  const React2 = React;
  rerender(
    React2.createElement(
      TooltipProvider,
      null,
      React2.createElement(BaptismHeader, {
        state: { ...IDLE, serviceKey: "svc-b" },
        sessions: [],
        onRebuilt: () => {},
      }),
      React2.createElement(ConfirmHost),
      React2.createElement(Toaster),
    ),
  );
  await settle();

  assert.equal(rebuildButton(view.container).disabled, true, "a target change must not read as enabled before its OWN answer arrives");
  const shown = await tooltipTextOf(rebuildButton(view.container));
  assert.match(shown, /[Cc]hecking/, `expected a 'checking' reason during the gap, got: ${shown}`);
});

// The BACKSTOP's own ask has no cancellation on the in-flight promise once
// the target moves to B — clearInterval only stops FUTURE ticks, never one
// already fired. A's backstop tick landing after B has already gotten its
// own correct answer must not overwrite it: that stranded B at "checking"
// forever, because the backstop itself was written to skip scheduling while
// checking, so nothing was left to ever ask again.
test("A's late backstop answer landing after the target has moved to B does not strand B at 'checking'", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let askedAOnce = false;
  answers = {
    live: (key) => {
      if (key !== "svc-a") return false; // B always resolves not-live immediately
      if (!askedAOnce) {
        askedAOnce = true;
        return true; // A's own initial ask: live, so its backstop starts
      }
      return null; // A's backstop tick: held open until released below
    },
  };
  try {
    const view = render(
      React.createElement(TooltipProvider, null,
        React.createElement(BaptismHeader, { state: { ...IDLE, serviceKey: "svc-a" }, sessions: [], onRebuilt: () => {} }),
        React.createElement(ConfirmHost)),
    );
    await flush();
    assert.equal(rebuildButton(view.container).disabled, true, "precondition: A is live");

    // A's backstop fires and its own ask is now the pending one.
    await act(async () => { mock.timers.tick(30_000); });
    await flush();

    // The target moves to B before A's backstop answer lands.
    view.rerender(
      React.createElement(TooltipProvider, null,
        React.createElement(BaptismHeader, { state: { ...IDLE, serviceKey: "svc-b" }, sessions: [], onRebuilt: () => {} }),
        React.createElement(ConfirmHost)),
    );
    await flush();
    await eventually(() => assert.equal(rebuildButton(view.container).disabled, false, "precondition: B's own answer (not live) must already have landed"));

    // A's stale backstop answer finally arrives.
    releasePendingLive();
    await flush();

    assert.equal(
      rebuildButton(view.container).disabled,
      false,
      "B's own correct answer must not be overwritten by A's late, stale backstop answer",
    );
  } finally {
    mock.timers.reset();
  }
});

// ── A failed ask gets its own reason, and does not silently pass as "live" ──

test("a failed live check disables the button with its OWN reason, not a silent 'still recording'", async () => {
  answers = { liveRefused: true };
  const state: BaptismState = { ...IDLE, finishedAt: "2026-09-13T15:17:23.000Z", serviceKey: "svc-last-week" };
  const view = render(
    React.createElement(TooltipProvider, null,
      React.createElement(BaptismHeader, { state, sessions: [], onRebuilt: () => {} }),
      React.createElement(ConfirmHost)),
  );
  await settle();
  await settle();
  await settle();
  assert.equal(rebuildButton(view.container).disabled, true, "an ask failure must not read as usable");
  const shown = await tooltipTextOf(rebuildButton(view.container));
  assert.match(shown, /[Cc]ould not check/, `expected the ask-failure's own reason, got: ${shown}`);
  assert.notEqual(
    shown,
    "This service is still recording — rebuild once it ends",
    "an ask failure must not read as though the server itself said 'live'",
  );
});

// ── The slow backstop interval, for a "live" answer with no push behind it ──

test("re-asks on a slow interval while live, and stops once the answer is not live", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let live = true;
  answers = { live: () => live };
  try {
    const state: BaptismState = { ...IDLE, serviceKey: "svc-live" };
    render(
      React.createElement(TooltipProvider, null,
        React.createElement(BaptismHeader, { state, sessions: [], onRebuilt: () => {} }),
        React.createElement(ConfirmHost)),
    );
    await flush();
    const asksAt = () => liveReads().length;
    const afterMount = asksAt();

    await act(async () => { mock.timers.tick(30_000); });
    await flush();
    assert.ok(asksAt() > afterMount, "the slow backstop must re-ask after 30 seconds while the answer is 'live'");

    // The service ends; the NEXT tick should be the last one — no push is
    // involved anywhere in this test, which is the exact gap the backstop
    // exists for (a live-poller tick can close a service with none due).
    live = false;
    await act(async () => { mock.timers.tick(30_000); });
    await flush();
    const afterWentNotLive = asksAt();

    await act(async () => { mock.timers.tick(120_000); });
    await flush();
    assert.equal(asksAt(), afterWentNotLive, "the interval must be cleared once the answer is 'not live', not keep polling forever");
  } finally {
    mock.timers.reset();
  }
});

// ── The confirm names the service, and each disabled reason is its own ─────

test("the confirm names the target service's title and date", async () => {
  const state: BaptismState = {
    ...IDLE,
    serviceKey: "svc-a",
    sessionStartedAt: "2026-09-20T15:00:00.000Z",
    serviceTitle: "Sunday Gathering",
  };
  const { view } = await mount(state, [], { live: false });
  await clickRebuild(view.container);
  await settle();
  const dialog = text(document.body);
  assert.match(dialog, /Sunday Gathering/, `the confirm did not name the service: ${dialog}`);
  assert.match(dialog, /Sep 20/, `the confirm named the service but not its date: ${dialog}`);
  fireEvent.click(findButton(document.body, "Cancel")!);
});

test("baptismRebuildDisabledReason tells all six states apart, never one bleeding into another's text", () => {
  const live = baptismRebuildDisabledReason({ targetServiceKey: "svc-a", liveStatus: "live", sessionsLoadFailed: false, mostRecentSession: null });
  const checking = baptismRebuildDisabledReason({ targetServiceKey: "svc-a", liveStatus: "checking", sessionsLoadFailed: false, mostRecentSession: null });
  const failed = baptismRebuildDisabledReason({ targetServiceKey: "svc-a", liveStatus: "failed", sessionsLoadFailed: false, mostRecentSession: null });
  const loadFailed = baptismRebuildDisabledReason({ targetServiceKey: null, liveStatus: "not-live", sessionsLoadFailed: true, mostRecentSession: null });
  const noKeyOnNewest = baptismRebuildDisabledReason({ targetServiceKey: null, liveStatus: "not-live", sessionsLoadFailed: false, mostRecentSession: { serviceKey: null } });
  const nothingRecorded = baptismRebuildDisabledReason({ targetServiceKey: null, liveStatus: "not-live", sessionsLoadFailed: false, mostRecentSession: null });
  const enabled = baptismRebuildDisabledReason({ targetServiceKey: "svc-a", liveStatus: "not-live", sessionsLoadFailed: false, mostRecentSession: null });

  const reasons = [live, checking, failed, loadFailed, noKeyOnNewest, nothingRecorded];
  assert.equal(new Set(reasons).size, 6, `expected six distinct reasons, got: ${JSON.stringify(reasons)}`);
  assert.match(live!, /still recording/);
  assert.match(checking!, /[Cc]hecking/);
  assert.match(failed!, /[Cc]ould not check/);
  assert.match(loadFailed!, /could not be loaded/);
  assert.match(noKeyOnNewest!, /no linked service/);
  assert.match(nothingRecorded!, /Nothing has been recorded/);
  assert.equal(enabled, null, "a non-live target with sessions available must not be disabled at all");
});

// ── The result toast, the refusal toast, and the pre-post recheck ──────────

test("a successful rebuild toasts what changed", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-a" };
  const { view } = await mount(state, [], {
    live: false,
    rebuildAnswer: { rows: 5, sessions: 2, updated: 1, added: 1, unchanged: 0, newer: 0, disagreeing: 0, invalid: 0, kept: 0, full: 0, restoredIds: ["restored-1"] },
  });
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  await settle();
  await eventually(() => {
    const shown = lastToast();
    assert.notEqual(shown, "NO TOAST", "expected a toast after a successful rebuild");
    assert.match(shown, /1 updated, 1 added/, `the toast did not report what changed: ${shown}`);
  });
});

// A 409 specifically gets its own message (see "a 409 the recheck did not
// catch" below) — this is the OTHER kind of failure, anything else the
// server could answer with, which must still toast rather than read as a
// silent no-op.
test("a refused rebuild toasts the failure, not a silent no-op", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-a" };
  const { view } = await mount(state, [], {
    live: false,
    rebuildStatus: 500,
    rebuildAnswer: { error: "That recording could not be rebuilt, and nothing was changed. The log says why." },
  });
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  await settle();
  await eventually(() => {
    const shown = lastToast();
    assert.notEqual(shown, "NO TOAST", "expected a toast after a refused rebuild");
    assert.match(shown, /Rebuild failed/, `a refusal must not read as silent success: ${shown}`);
  });
});

test("a confirm left open across the target starting to record again does not post — the pre-post recheck catches it", async () => {
  let raceToLive = false;
  const { view } = await mount({ ...IDLE, serviceKey: "svc-a" }, [], { live: () => raceToLive });
  await eventually(() => assert.equal(rebuildButton(view.container).disabled, false, "precondition: not live when the confirm opens"));
  await clickRebuild(view.container);
  await settle();
  // The operator reads the confirm; meanwhile the target starts recording.
  raceToLive = true;
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  await settle();
  assert.equal(rebuildPosts().length > 0, false, "the recheck must stop this from posting into a 409");
  await eventually(() => {
    const shown = lastToast();
    assert.notEqual(shown, "NO TOAST", "expected a refusal toast");
    assert.match(shown, /started recording again/, `expected the race-specific refusal, got: ${shown}`);
  });
});

test("a 409 the recheck did not catch still refuses cleanly and marks the target live", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-a" };
  const { view } = await mount(state, [], {
    live: false, // the recheck itself says not-live — the POST is what refuses
    rebuildStatus: 409,
    rebuildAnswer: { error: "That service is recording right now — it cannot be rebuilt until it ends.", code: "live" },
  });
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  await settle();
  await eventually(() => {
    const shown = lastToast();
    assert.match(shown, /started recording again/, `expected the 409-specific refusal, not a generic one: ${shown}`);
    assert.equal(rebuildButton(view.container).disabled, true, "a 409 the client did not predict must still mark the target live");
  });
});

// A session recorded before the raw layer existed has a timeline record but
// no baptism.csv — POST /api/baptism/rebuild refuses that with 409 too
// (NoRawRowsError), for a completely different reason than "still recording"
// (ServiceIsLiveError). That is exactly this header's own fallback target on
// a freshly upgraded server until the first new session lands, so treating
// every 409 as "started recording again" toasted the wrong message, flipped
// the button to disabled, and re-enabled it 30 seconds later only to repeat
// on the next click.
test("a no-raw-rows 409 shows the server's own sentence and leaves the button enabled — not 'started recording again'", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-pre-raw-layer" };
  const { view } = await mount(state, [], {
    live: false,
    rebuildStatus: 409,
    rebuildAnswer: {
      error: "No raw rows exist for this recording — there is nothing to rebuild it from.",
      code: "no-raw-rows",
    },
  });
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  await settle();
  await eventually(() => {
    const shown = lastToast();
    assert.notEqual(shown, "NO TOAST", "expected a toast naming the actual refusal");
    assert.match(shown, /No raw rows exist/, `expected the server's own sentence, got: ${shown}`);
    assert.doesNotMatch(shown, /started recording again/, "a no-raw-rows refusal is not a liveness problem");
  });
  assert.equal(
    rebuildButton(view.container).disabled,
    false,
    "a no-raw-rows refusal must not flip the button to 'still recording'",
  );
});

// An open record that no tick has come for is refused with 409 and its own code
// (recording-open): a refusal with a sentence the operator can act on, not a
// failure. It is not "started recording again" (the live route reads false for
// it), and it is not logged to the server as a client failure.
test("a recording-open 409 shows the server's sentence as a refusal: no 'Rebuild failed', no client log line, button left enabled", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-open-record" };
  const sentence = "This service is still being recorded and Planning Center is not answering. It can be edited once Planning Center is back.";
  const { view } = await mount(state, [], {
    live: false,
    rebuildStatus: 409,
    rebuildAnswer: { error: sentence, code: "recording-open" },
  });
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  await settle();
  await eventually(() => assert.notEqual(lastToast(), "NO TOAST", "expected a toast naming the refusal"));
  assert.equal(lastToast(), sentence, "a refusal is shown as the server's own sentence");
  assert.equal(rebuildButton(view.container).disabled, false, "an open-record refusal must not flip the button to 'still recording'");
  assert.deepEqual(net.logs, [], "a refusal was logged as a client failure");
});

// The refusal is the server's 409 and nothing else: the same code on a 400 is a
// malformed reply, a failure like any other (refusalSentence is the one rule).
test("a recording-open code on a 400 is a failure: 'Rebuild failed', one client log line", async () => {
  const state: BaptismState = { ...IDLE, serviceKey: "svc-open-record-400" };
  const sentence = "This service is still being recorded and Planning Center is not answering.";
  const { view } = await mount(state, [], {
    live: false,
    rebuildStatus: 400,
    rebuildAnswer: { error: sentence, code: "recording-open" },
  });
  await clickRebuild(view.container);
  await settle();
  fireEvent.click(await eventually(() => {
    const found = findButton(document.body, "Rebuild");
    assert.ok(found, "the confirm dialog offered no Rebuild button");
    return found;
  }));
  await settle();
  await settle();
  await eventually(() => assert.notEqual(lastToast(), "NO TOAST", "expected a failure toast"));
  assert.equal(lastToast(), `Rebuild failed: ${sentence}`, "a recording-open code off a 409 was shown as a refusal");
  assert.equal(net.logs.length, 1, "the failure was not logged once");
});
