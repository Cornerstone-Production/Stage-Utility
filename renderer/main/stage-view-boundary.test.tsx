// What a wall display does when one frame of the state cannot be drawn.
//
// It shows its own error screen, says so on /log once, and draws again on the
// next frame that can be drawn, with nobody walking over to reload it. Before,
// a throw while choosing the routed view (a malformed slot list) ran outside the
// boundary altogether, and a throw inside it left "Display error" up until a
// reload even after the next frame was fine.
//
// Driven through the real StageView, a stubbed `fetch` and a fake EventSource,
// as stage-view-paths.test.tsx drives it.

import { strict as assert } from "node:assert";
import { after, beforeEach, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, settle, resetClientCaches } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { idleReads } from "../test-fixtures/idle-reads.js";

const teardown = installRenderDom();

const { FakeEventSource } = await import("../test-fixtures/fake-event-source.js");
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

let stateBody: unknown = null;
const net = fakeNetwork({
  ...idleReads("GET /api/messages"),
  "GET /api/state": () => stateBody,
  "POST /api/displays/presence": { ok: true },
});

const { render, act } = await appProviders();
const React = (await import("react")).default;
const { StageView } = await import("./stage-view.js");
const { __resetForTests } = await import("./use-stage-state.js");

after(teardown);
beforeEach(async () => {
  await resetClientCaches();
  net.requests.length = 0;
});

function slot(id: string, label: string, order: number): unknown {
  return {
    id, channel: id, order,
    link: { kind: "static", label, color: "#2E6691" },
    device: { status: "none", rf: null, battery: null, freq: null, audioLevel: null, charge: null, iemCharge: null, label: null, iemLabel: null },
  };
}

function stageState(slots: unknown[], planTitle = "A plan"): unknown {
  return {
    serviceTypeName: "Weekend", planTitle, planSeriesTitle: null, planDates: null,
    showQr: false, remoteUrl: null, appName: "Stage Utility", appLogo: null,
    appLogoMonochrome: false, emptySlotLogo: null, defaultAvatar: null,
    pcoConfigured: true, hourCycle: "12h", accentColor: null,
    views: [{ id: "v1", name: "Mic board", kind: "slots" }],
    outputs: [{ id: "display-1", name: "Stage left", viewId: "v1" }],
    resolvedByOutput: {
      "display-1": { viewId: "v1", kind: "slots", ndiSource: null, viewName: "Mic board", blackout: false, locked: false, hideTopBar: false },
    },
    slotsByView: { v1: slots },
    slotsByLayoutObject: {}, notesByObject: {},
    barItems: [], savedColors: [], captionChannelColors: {},
    allowedServiceTypeIds: [], checklistNoteCategories: [], checklistNoteTeams: [],
  };
}

const GOOD = [slot("s1", "Pastor", 0), slot("s2", "Worship leader", 1)];
/** Two entries, one of them null: the sort that orders the slots reads `.order` off it. */
const UNSORTABLE = [slot("s1", "Pastor", 0), null];
/** Sorts and filters fine; the slot's own panel then reads `device.status` off null. */
const UNDRAWABLE = [slot("s1", "Pastor", 0), { ...(slot("s2", "Worship leader", 1) as object), device: null }];

async function showScreen(state: unknown): Promise<HTMLElement> {
  window.history.replaceState({}, "", "/display-1");
  stateBody = state;
  __resetForTests();
  let container!: HTMLElement;
  await act(async () => {
    container = render(React.createElement(StageView)).container;
    await settle();
    await settle();
  });
  return container;
}

async function push(state: unknown): Promise<void> {
  await act(async () => {
    FakeEventSource.last!.push("stage:state-changed", state);
    await settle();
  });
}

const says = (c: HTMLElement, text: string) => (c.textContent ?? "").includes(text);
const ERROR_SCREEN = "Display error";

test("a slot list that cannot be sorted draws the display's error screen, and the next good frame draws the slots", async () => {
  const c = await showScreen(stageState(UNSORTABLE));
  await eventually(() => assert.ok(says(c, ERROR_SCREEN), `expected the display's error screen, got: ${JSON.stringify(c.textContent)}`));
  await push(stageState(GOOD));
  await eventually(() => assert.ok(says(c, "Worship leader") && !says(c, ERROR_SCREEN), `expected the slots back, got: ${JSON.stringify(c.textContent)}`));
});

test("a slot that cannot be drawn clears from the error screen on the next good frame", async () => {
  const c = await showScreen(stageState(UNDRAWABLE));
  await eventually(() => assert.ok(says(c, ERROR_SCREEN), `expected the display's error screen, got: ${JSON.stringify(c.textContent)}`));
  await push(stageState(GOOD));
  await eventually(() => assert.ok(says(c, "Worship leader") && !says(c, ERROR_SCREEN), `the error screen outlived its frame: ${JSON.stringify(c.textContent)}`));
});

test("the failure is said on /log once per streak, naming the display and the view", async () => {
  const c = await showScreen(stageState(UNDRAWABLE));
  await eventually(() => assert.ok(says(c, ERROR_SCREEN)));
  // More bad frames in the same streak, each a new state (an identical one keeps
  // its identity in the query cache and is no new try): still one line.
  await push(stageState(UNDRAWABLE, "Second frame"));
  await push(stageState(UNDRAWABLE, "Third frame"));
  await eventually(() => assert.ok(says(c, "Third frame") || says(c, ERROR_SCREEN)));
  const lines = () => net.logs.filter((l) => l.tag === "displays");
  await eventually(() => assert.equal(lines().length, 1, `expected one [displays] line, got ${JSON.stringify(net.logs)}`));
  assert.match(lines()[0].message, /display-1/);
  assert.match(lines()[0].message, /Mic board/);
  assert.match(lines()[0].message, /slots/);
  // A clean frame ends the streak; the next failure is news again.
  await push(stageState(GOOD));
  await eventually(() => assert.ok(says(c, "Worship leader")));
  await push(stageState(UNDRAWABLE));
  await eventually(() => assert.equal(lines().length, 2, `expected a second line for the second streak, got ${JSON.stringify(net.logs)}`));
});
