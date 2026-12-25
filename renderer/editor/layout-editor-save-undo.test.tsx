// What the layout editor's Save and Undo keep, driven through the real LayoutEditor.
//
// Save sends a snapshot and waits on the server, and editing stays live while it waits.
// An edit made in that window is not in what was saved, so it must still read as
// unsaved when the save lands: the pill stays, leaving still asks, and its Undo step is
// kept. Undo restores the canvas as well as the objects, and a save that failed leaves
// nothing behind that a later revision of the view could act on.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { SCORES_OFFLINE } from "@main/types/scores";
import { baptismState } from "../test-fixtures/baptism-state.js";
import { NoStream } from "../test-fixtures/no-stream.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = NoStream;

const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");
const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../components/ui/index.js");
const { LayoutEditor } = await import("./layout-editor.js");
const { RouterContextProvider, createRouter, createRootRoute, createMemoryHistory } = await import("@tanstack/react-router");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

type Saved = { canvas: { width: number; height: number; fit?: string }; objects: { id: string; config: Record<string, unknown> }[] };

const container = (id: string) => ({ id, x: 0.1, y: 0.1, w: 0.3, h: 0.3, z: 1, config: { type: "container" }, style: {} });
const viewWith = (objects: unknown[], layoutRev = 1) => ({
  id: "wall", name: "Test", kind: "custom", createdAt: new Date().toISOString(), layoutRev,
  layout: { version: 1, canvas: { width: 1920, height: 1080, background: null }, objects },
});

const unsaved = () => screen.queryByRole("button", { name: "Discard" });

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
  "GET /api/boards": [],
  "GET /api/cues/manifest?all": { version: 1, switches: [], buttons: [] },
  "GET /api/layout-groups": [],
});

async function mount(onSave: (l: Saved) => Promise<void>, view = viewWith([container("o1")])) {
  const router = createRouter({
    routeTree: createRootRoute({}),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const tree = (v: unknown) =>
    React.createElement(RouterContextProvider as never, { router },
      React.createElement(QueryClientProvider, { client },
        React.createElement(TooltipProvider, null,
          React.createElement(LayoutEditor as never, {
            view: v, templates: [], startEditing: true, onSave,
            onSaveTemplate: async () => {}, onUpdateTemplate: async () => {}, onDeleteTemplate: async () => {},
          }))));
  const r = render(tree(view));
  await settle();
  await settle();
  return { router, rerender: (v: unknown) => r.rerender(tree(v)) };
}

/** onSave held open until the test lets it land. */
function heldSave() {
  const saved: Saved[] = [];
  let land: () => void = () => {};
  const onSave = (l: Saved) => {
    saved.push(l);
    return new Promise<void>((r) => (land = r));
  };
  return { saved, onSave, land: () => land() };
}

async function openCanvas() {
  if (!screen.queryByRole("textbox", { name: "Canvas width" })) {
    fireEvent.click(screen.getByRole("button", { name: /^Canvas/ }));
    await settle();
  }
}
async function setCanvasWidth(w: number) {
  await openCanvas();
  fireEvent.change(screen.getByRole("textbox", { name: "Canvas width" }), { target: { value: String(w) } });
  await settle();
}
async function clickSave() {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
}
async function clickUndo() {
  fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
  await settle();
}

describe("an edit made while a save is in flight", () => {
  test("a save with nothing edited behind it ends clean", async () => {
    const s = heldSave();
    await mount(s.onSave);
    await setCanvasWidth(1280);
    assert.ok(unsaved(), "the edit never read as unsaved");
    await clickSave();
    s.land();
    await settle();
    assert.equal(unsaved(), null, "a save with nothing after it still reads as unsaved");
    assert.equal((screen.getByRole("button", { name: /Undo/ }) as HTMLButtonElement).disabled, true, "the saved steps are still on Undo");
  });

  test("an object edit stays unsaved, keeps its Undo step, and leaving still asks", async () => {
    const s = heldSave();
    const { router } = await mount(s.onSave);
    await setCanvasWidth(1280);
    await clickSave();
    // While the save is out: lock the object from the Layers row.
    fireEvent.click(screen.getAllByRole("button", { name: "Lock" })[0]!);
    await settle();
    s.land();
    await settle();
    assert.equal(s.saved.length, 1);
    assert.ok(unsaved(), "the edit made during the save reads as saved");
    const undo = screen.getByRole("button", { name: /Undo/ }) as HTMLButtonElement;
    assert.equal(undo.disabled, false, "the edit made during the save lost its Undo step");

    void router.history.push("/elsewhere");
    await settle();
    assert.ok(screen.queryByText(/Save them before leaving\?/), "leaving went through with an unsaved edit");
  });

  test("a canvas edit stays unsaved", async () => {
    const s = heldSave();
    await mount(s.onSave);
    await setCanvasWidth(1280);
    await clickSave();
    await setCanvasWidth(1440);
    s.land();
    await settle();
    assert.equal(s.saved[0]!.canvas.width, 1280);
    assert.ok(unsaved(), "the canvas edit made during the save reads as saved");
  });

  test("a save that fails stays unsaved", async () => {
    await mount(async () => { throw new Error("refused"); });
    await setCanvasWidth(1280);
    await clickSave();
    assert.ok(unsaved(), "a failed save reads as saved");
  });
});

describe("Undo", () => {
  test("takes back a canvas size change", async () => {
    const saved: Saved[] = [];
    await mount(async (l) => { saved.push(l); });
    await setCanvasWidth(1280);
    await clickUndo();
    await clickSave();
    assert.equal(saved.at(-1)!.canvas.width, 1920, "Undo did not take back the canvas width");
  });

  test("takes back a starter that replaced the canvas, canvas and all", async () => {
    const saved: Saved[] = [];
    await mount(async (l) => { saved.push(l); });
    const trigger = screen.getByRole("button", { name: /Replace/ });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    await settle();
    fireEvent.click(screen.getByRole("menuitem", { name: /Ultritouch-4 strip/ }));
    await settle();
    await clickUndo();
    await clickSave();
    const l = saved.at(-1)!;
    assert.deepEqual([l.canvas.width, l.canvas.height], [1920, 1080], "the old objects came back on the Ultritouch canvas");
    assert.deepEqual(l.objects.map((o) => o.id), ["o1"]);
  });
});

describe("a run of changes to one field", () => {
  test("is one Undo step, and the steps before it survive", async () => {
    const timer = { ...container("t1"), config: { type: "timer", source: "service", caption: "Time left" } };
    const saved: Saved[] = [];
    await mount(async (l) => { saved.push(l); }, viewWith([timer]));
    // Three earlier edits, each its own step.
    await setCanvasWidth(1280);
    fireEvent.click(screen.getByRole("button", { name: "Responsive" }));
    await settle();
    fireEvent.change(screen.getByRole("textbox", { name: "Canvas height" }), { target: { value: "900" } });
    await settle();
    // A caption typed a character at a time: ten changes.
    const caption = () => screen.getByRole("textbox", { name: "Caption" }) as HTMLInputElement;
    for (let i = 1; i <= 10; i++) {
      fireEvent.change(caption(), { target: { value: "Count down".slice(0, i) } });
      await settle();
    }
    assert.equal(caption().value, "Count down");

    await clickUndo();
    assert.equal(caption().value, "Time left", "one Undo did not take back the whole caption");
    await clickUndo();
    await clickUndo();
    await clickUndo();
    await clickSave();
    const l = saved.at(-1)!;
    assert.deepEqual([l.canvas.width, l.canvas.height, l.canvas.fit], [1920, 1080, undefined], "the edits before the caption fell off the Undo history");
    assert.equal(l.objects[0]!.config.caption, "Time left");
  });
});

describe("a slots widget sent as Define here", () => {
  // It takes the server's board pointer once ITS save is back. A save that failed has no
  // save to come back: a revision from elsewhere is not it.
  const grid = { id: "g1", x: 0, y: 0, w: 1, h: 1, z: 1, config: { type: "slots-grid", source: "inline", boardId: "b-mine" }, style: {} };
  const elsewhere = { ...grid, config: { type: "slots-grid", boardId: "b-theirs" } };

  test("takes the server's pointer once its save is back", async () => {
    const saved: Saved[] = [];
    const { rerender } = await mount(async (l) => { saved.push(l); }, viewWith([grid], 1));
    await setCanvasWidth(1280);
    await clickSave();
    rerender(viewWith([elsewhere], 2));
    await settle();
    await setCanvasWidth(1440);
    await clickSave();
    assert.deepEqual(saved.at(-1)!.objects[0]!.config, elsewhere.config, "the saved pointer was not adopted");
  });

  test("after a save that failed, is left as it is by a later revision of the view", async () => {
    let fail = true;
    const saved: Saved[] = [];
    const { rerender } = await mount(async (l) => {
      if (fail) throw new Error("refused");
      saved.push(l);
    }, viewWith([grid], 1));
    await setCanvasWidth(1280);
    await clickSave();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await settle();
    assert.equal(unsaved(), null);
    // Someone else saves the view.
    rerender(viewWith([elsewhere], 2));
    await settle();
    fail = false;
    await setCanvasWidth(1440);
    await clickSave();
    assert.deepEqual(saved.at(-1)!.objects[0]!.config, grid.config, "a failed save's pending adopt rewrote the draft");
  });
});
