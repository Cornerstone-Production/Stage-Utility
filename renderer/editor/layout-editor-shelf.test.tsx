// The widget shelf inside the real layout editor: it sits under the canvas, there is no
// popover any more, a tile click adds, Cmd/Ctrl-F opens its search (and leaves another
// text field's find alone), "Hide what is not set up" dims-and-empties groups, and a
// fold survives a remount.
//
// Wired the way layout-editor-names.test.tsx wires the editor.
//
import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, mountInAct, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { SCORES_OFFLINE } from "@main/types/scores";
import { baptismState } from "../test-fixtures/baptism-state.js";
import { NoStream } from "../test-fixtures/no-stream.js";

const teardown = installRenderDom();

(globalThis as { EventSource?: unknown }).EventSource = NoStream;

const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");
const { render, screen, cleanup, fireEvent, act, within } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../components/ui/index.js");
const { LayoutEditor } = await import("./layout-editor.js");
// The editor calls useBlocker, which needs a router in context even when
// nothing navigates.
const { RouterContextProvider, createRouter, createRootRoute, createMemoryHistory } =
  await import("@tanstack/react-router");
const testRouter = createRouter({
  routeTree: createRootRoute({}),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  // The fold is remembered per browser; one test's fold must not open the next folded.
  localStorage.clear();
  await resetClientCaches();
});

const VIEW: View = {
  id: "v1",
  name: "Test view",
  kind: "custom",
  createdAt: new Date().toISOString(),
  layout: {
    version: 1,
    canvas: { width: 1920, height: 1080, background: null },
    objects: [{ id: "o1", x: 0.1, y: 0.1, w: 0.3, h: 0.3, z: 1, config: { type: "container" }, style: {} }],
  },
} as unknown as View;

// useCueLive's manifest read needs switches/buttons arrays to iterate over, and
// the saved-groups library a list.
const CUE_MANIFEST = { version: 1, switches: [], buttons: [] };

/** What a server with nothing set up answers to the live reads the layout editor opens for every integration. */
const IDLE = {
  "GET /api/attendance/history/current": null,
  "GET /api/baptism": baptismState(),
  "GET /api/displays/presence": { connected: [], rev: 0, lastSeen: [] },
  "GET /api/integrations": { descriptors: [], states: [] },
  "GET /api/integrations/wireless/statuses": [],
  "GET /api/messages": { rev: 0, serverNow: Date.now(), groups: [], quickMessages: [], quickReplies: [], messages: [], alerts: [] },
  "GET /api/obs/status": { connected: false, recording: false, recordPaused: false, streaming: false, virtualCam: false, recordAnchorMs: null, recordSampledAt: null },
  "GET /api/osc/feedback": { values: {} },
  "GET /api/pco/live": null,
  "GET /api/pco/plan-items": { planId: null, items: [], noteCategories: [] },
  "GET /api/people/count": { connected: false, updatedAt: null, total: { attendance: null, occupancy: null }, zones: [], rev: 0 },
  "GET /api/prodcom/transcript": [],
  "GET /api/propresenter/instances": { list: [], status: {}, conn: {} },
  "GET /api/propresenter/status": {
    connected: false, currentItem: null, nextItem: null, slideIndex: null, slideCount: null, slidesRemaining: null,
    currentSlideText: null, nextSlideText: null, currentNotes: null, nextNotes: null, currentSection: null, nextSection: null,
    nextArrangementSection: null, nextGroupText: null, playOrderGroups: [], playOrderGroupIndex: null,
    currentServiceItem: null, nextServiceItem: null, timers: [], slidePreviewKey: null,
  },
  "GET /api/pvp/status": { connected: false, layers: [], sampledAt: null, imageDurationSec: null },
  "GET /api/reaper/status": { connected: false, recording: false, recordPaused: false, playing: false, positionSeconds: null, positionString: null },
  "GET /api/resi/status": { connected: false, live: false, startedAt: null, detail: null },
  "GET /api/scores/status": SCORES_OFFLINE,
  "GET /api/service-timeline/current": null,
  "GET /api/spl/metrics": { connected: false, apiVersion: null, meters: {}, rev: 0 },
  "GET /api/state": DEFAULT_STAGE_STATE,
  "GET /api/youtube/status": { connected: false, live: false, startedAt: null, detail: null, viewers: null, scheduledStartAt: null },
};

fakeNetwork({
  ...IDLE,
  "GET /api/cues/manifest?all": CUE_MANIFEST,
  "GET /api/layout-groups": [],
});

async function mount(): Promise<void> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  await mountInAct(render, 
    React.createElement(
      RouterContextProvider as unknown as React.FunctionComponent<Record<string, unknown>>,
      { router: testRouter },
      React.createElement(
        QueryClientProvider,
        { client },
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(LayoutEditor, {
            view: VIEW,
            templates: [],
            startEditing: true,
            onSave: async () => {},
            onSaveTemplate: async () => {},
            onUpdateTemplate: async () => {},
            onDeleteTemplate: async () => {},
          }),
        ),
      ),
    ),
  );
  await settle();
  await settle();
}

// Elements are compared with `===` inside assert.ok, never assert.equal: a failing
// equal() on two DOM nodes builds a diff of both trees and stalls the run for ~25s.
const settleAct = async () => act(async () => settle());


const keydown = (target: Element, init: KeyboardEventInit) => {
  const e = new window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
};
const layerNames = () => screen.getAllByRole("button").filter((b) => b.getAttribute("draggable") === "true" && !b.getAttribute("aria-label")).map((b) => b.textContent);

test("the shelf sits under the canvas, and nothing opens over it", async () => {
  await mount();
  const shelf = screen.getByRole("region", { name: "Widgets" });
  // The centre column holds the canvas cell and then the shelf, and the
  // inspector ("Layers") is beside it, not in it.
  const column = shelf.parentElement!;
  assert.ok(column.lastElementChild === shelf, "the shelf is the last thing in its column");
  assert.ok(shelf.previousElementSibling, "the canvas cell comes before it");
  assert.equal(column.textContent?.includes("Layers"), false, "the shelf shares a column with the inspector");
  fireEvent.click(screen.getByRole("button", { name: "Add an object" }));
  await settleAct();
  assert.ok(document.querySelector("[data-radix-popper-content-wrapper]") === null, "no popover");
  assert.ok(screen.queryByRole("dialog") === null, "no dialog");
});

// Layout, so only half of this is unit-testable. When the window is narrow the editor
// stacks and the inspector is meant to take the row (`@max-4xl/editor:w-full`); an inline
// `width` beat that class, and the dragged 320px sat in a corner of a full-width row.
// jsdom loads no stylesheet, so which width wins is checked in a browser (the editor at
// 1300 and 1000px); what this pins is the cause: the dragged width reaches the panel
// as a variable a class can override, never as an inline width one cannot.
test("the inspector's dragged width is not an inline width, so the stacked layout can widen it", async () => {
  await mount();
  const panel = screen.getByRole("separator", { name: "Resize the inspector" }).parentElement!;
  assert.equal(panel.style.width, "", `an inline width beats the stacked layout's w-full: ${panel.getAttribute("style")}`);
  assert.match(panel.getAttribute("style") ?? "", /--insp-w: \d+px/);
});

test("clicking a tile adds that widget to the layout", async () => {
  await mount();
  const before = layerNames().length;
  fireEvent.click(within(screen.getByRole("region", { name: "Widgets" })).getByRole("button", { name: /^Clock:/ }));
  await settleAct();
  assert.equal(layerNames().length, before + 1);
  assert.ok(layerNames().includes("Clock"), `layers: ${layerNames().join(", ")}`);
});

test("Cmd+F and Ctrl+F focus the shelf's search and stop the browser's find", async () => {
  await mount();
  const box = screen.getByLabelText("Search widgets");
  for (const init of [{ metaKey: true }, { ctrlKey: true }]) {
    (box as HTMLElement).blur();
    const e = keydown(document.body, { key: "f", ...init });
    await settleAct();
    assert.equal(e.defaultPrevented, true, "preventDefault not called");
    assert.ok(document.activeElement === box, "the search box is not focused");
  }
});

test("Cmd+F brings the whole shelf into view, not just its search box", async () => {
  // On a short window the shelf sits below the fold; focus alone would scroll only
  // the box into view and leave the widgets under it off screen.
  const scrolled: Element[] = [];
  const proto = Element.prototype as unknown as { scrollIntoView?: () => void };
  const saved = proto.scrollIntoView;
  proto.scrollIntoView = function (this: Element) { scrolled.push(this); };
  try {
    await mount();
    keydown(document.body, { key: "f", metaKey: true });
    await settleAct();
    const shelf = screen.getByRole("region", { name: "Widgets" });
    assert.ok(scrolled.includes(shelf), "the shelf was not scrolled into view");
  } finally {
    cleanup();
    proto.scrollIntoView = saved;
  }
});

test("Cmd+F does not steal find from another text field", async () => {
  await mount();
  const other = document.createElement("input");
  other.type = "text";
  document.body.appendChild(other);
  other.focus();
  const e = keydown(other, { key: "f", metaKey: true });
  await settleAct();
  assert.equal(e.defaultPrevented, false);
  assert.ok(document.activeElement !== screen.getByLabelText("Search widgets"), "focus was moved into the shelf");
  other.remove();
});

test("Cmd+F unfolds a folded shelf and focuses its search", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button", { name: /^Fold/ }));
  await settleAct();
  assert.ok(screen.queryByLabelText("Search widgets") === null, "the search box should not be drawn");
  keydown(document.body, { key: "f", metaKey: true });
  await settleAct();
  assert.ok(document.activeElement === screen.getByLabelText("Search widgets"), "the search box is not focused");
});

test("the toolbar's Add object does what Cmd+F does", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button", { name: /^Fold/ }));
  await settleAct();
  fireEvent.click(screen.getByRole("button", { name: "Add an object" }));
  await settleAct();
  assert.ok(document.activeElement === screen.getByLabelText("Search widgets"), "the search box is not focused");
});

test("Hide what is not set up removes unconfigured widgets and dims the groups left empty", async () => {
  await mount();
  const shelf = screen.getByRole("region", { name: "Widgets" });
  const nav = () => within(shelf).getByRole("navigation", { name: "Widget groups" });
  const groups = () => [...nav().querySelectorAll("button")];
  assert.equal(groups().filter((b) => b.getAttribute("data-empty") === "true").length, 0, "with everything shown no group is empty");
  const tiles = () => shelf.querySelectorAll("[data-section] button").length;
  const all = tiles();
  fireEvent.click(within(shelf).getByRole("checkbox", { name: /Hide what is not set up/ }));
  await settleAct();
  assert.ok(tiles() < all, `hiding removed nothing (${all} -> ${tiles()})`);
  assert.ok(groups().some((b) => b.getAttribute("data-empty") === "true"), "a group with no configured widget should be dimmed");
  assert.equal(groups().length, 13, "every group stays in the list");
});

test("a folded shelf stays folded when the editor is opened again", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button", { name: /^Fold/ }));
  await settleAct();
  assert.ok(screen.queryByLabelText("Search widgets") === null, "the shelf did not fold");
  // The editor is closed and opened again: a fresh mount over the same storage.
  cleanup();
  await mount();
  const folded = screen.queryByLabelText("Search widgets") === null;
  assert.equal(folded, true, "the fold was not remembered");
  assert.ok(screen.getByRole("button", { name: /^Widgets/ }));
});

test("Delete and Backspace leave the canvas alone while a dialog or a list is open over it", async () => {
  // The Companion pane's Open large dialog takes keys for its own grid: a Backspace there
  // deleted the selected Button behind it.
  await mount();
  const layers = () => layerNames().length;
  const before = layers();
  const layer = screen.getAllByRole("button").find((b) => b.getAttribute("draggable") === "true" && !b.getAttribute("aria-label"))!;
  fireEvent.click(layer);
  await settleAct();
  for (const role of ["dialog", "listbox", "menu"]) {
    const over = document.createElement("div");
    over.setAttribute("role", role);
    document.body.appendChild(over);
    const e = keydown(over, { key: "Backspace" });
    await settleAct();
    assert.equal(layers(), before, `a Backspace inside a ${role} deleted the layer behind it`);
    assert.equal(e.defaultPrevented, false, `the editor took a key from a ${role}`);
    over.remove();
  }
  // Control: with nothing over the canvas the same key deletes the selection.
  keydown(document.body, { key: "Backspace" });
  await settleAct();
  assert.equal(layers(), before - 1, "Backspace on the canvas no longer deletes the selection");
});

// The delete keys yield to a dialog over the editor. The app's own confirm() is an
// alertdialog, which the guard used to miss.
async function selectFirstLayer() {
  const layer = screen.getAllByRole("button").find((b) => b.getAttribute("draggable") === "true" && !b.getAttribute("aria-label") && /container/i.test(b.textContent ?? ""));
  assert.ok(layer, "no layer to select");
  await act(async () => { fireEvent.click(layer!); });
}

test("Delete removes the selected object when nothing is open", async () => {
  await mount();
  await selectFirstLayer();
  const before = layerNames().length;
  keydown(document.body, { key: "Delete" });
  await settleAct();
  assert.ok(layerNames().length < before, "Delete removed nothing: the control for the next test is void");
});

test("Delete does nothing while a confirm (alertdialog) is open", async () => {
  await mount();
  await selectFirstLayer();
  const before = layerNames().length;
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "alertdialog");
  document.body.appendChild(dialog);
  try {
    keydown(document.body, { key: "Delete" });
    await settleAct();
    assert.equal(layerNames().length, before, "Delete removed the object behind an open confirm");
  } finally {
    dialog.remove();
  }
});
