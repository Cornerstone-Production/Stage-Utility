// The tree edits the layout editor makes, driven through the real LayoutEditor and read
// back from what Save sends: a starter replacing the layout (and clearing the selection),
// Move out of container, Duplicate and Delete, a widget dropped from the shelf onto a
// container, a widget added with a container selected, the inspector's size in its
// parent's pixels, the z order (the inspector's arrows and a drag in the Layers panel),
// Snap to grid on a nested object, and a pointer drag of one object on the canvas.
//
// These pin the behaviour before the code behind them was folded into shared helpers
// (replaceLayout, inScope, absRectOf, dropTargets). NOT tested here: a drag that moves
// an object into a container, and a finger drag of a shelf tile.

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
const { render, screen, cleanup, fireEvent, within } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../components/ui/index.js");
const { LayoutEditor } = await import("./layout-editor.js");
const { RouterContextProvider, createRouter, createRootRoute, createMemoryHistory } = await import("@tanstack/react-router");
const { snapRectToGrid } = await import("../settings/sections/layout-geometry.js");
const { nestedGeometry } = await import("./drag-to-place.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

interface Obj { id: string; x: number; y: number; w: number; h: number; z: number; config: { type: string }; children?: Obj[] }
interface Saved { canvas: { width: number; height: number }; objects: Obj[] }

const box = (id: string, x: number, y: number, w: number, h: number, z: number, children?: Obj[]): Obj =>
  ({ id, x, y, w, h, z, config: { type: "container" }, style: {}, ...(children ? { children } : {}) }) as Obj;

const viewWith = (objects: Obj[]) => ({
  id: "wall", name: "Test", kind: "custom", createdAt: new Date().toISOString(), layoutRev: 1,
  layout: { version: 1, canvas: { width: 1920, height: 1080, background: null }, objects },
});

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
  "GET /api/cues/manifest?all": { version: 1, switches: [], buttons: [] },
  "GET /api/layout-groups": [],
});

/** Mounts the editor on `objects`; every Save lands in `saved`. */
async function mount(objects: Obj[]) {
  const saved: Saved[] = [];
  const router = createRouter({ routeTree: createRootRoute({}), history: createMemoryHistory({ initialEntries: ["/"] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    React.createElement(RouterContextProvider as never, { router },
      React.createElement(QueryClientProvider, { client },
        React.createElement(TooltipProvider, null,
          React.createElement(LayoutEditor as never, {
            view: viewWith(objects), templates: [], startEditing: true,
            onSave: async (l: Saved) => { saved.push(l); },
            onSaveTemplate: async () => {}, onUpdateTemplate: async () => {}, onDeleteTemplate: async () => {},
          })))),
  );
  await settle();
  await settle();
  return { saved };
}

async function click(el: HTMLElement) {
  fireEvent.click(el);
  await settle();
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
async function saveAndRead(saved: Saved[]): Promise<Saved> {
  await click(button("Save"));
  return saved.at(-1)!;
}
const layerRow = (label: RegExp) => within(screen.getByText("Layers").parentElement!).getAllByRole("button").filter((b) => label.test(b.textContent ?? ""));
async function replaceWith(item: RegExp) {
  fireEvent.pointerDown(button(/Replace/), { button: 0, ctrlKey: false, pointerType: "mouse" });
  await settle();
  fireEvent.click(screen.getByRole("menuitem", { name: item }));
  await settle();
}
const shelfTile = (label: RegExp) => within(screen.getByRole("region", { name: "Widgets" })).getByRole("button", { name: label });
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

describe("a starter replacing the layout", () => {
  test("Blank canvas empties the layout, reads as unsaved, and Undo brings every object back", async () => {
    const { saved } = await mount([box("a", 0.1, 0.1, 0.2, 0.2, 1), box("b", 0.5, 0.5, 0.2, 0.2, 2)]);
    await replaceWith(/Blank canvas/);
    assert.ok(screen.queryByRole("button", { name: "Discard" }), "a replaced layout did not read as unsaved");
    assert.equal(screen.queryByText("No objects yet — add one above.") !== null, true);
    await click(button(/Undo/));
    assert.deepEqual((await saveAndRead(saved)).objects.map((o) => o.id), ["a", "b"]);
  });

  test("a replaced layout clears the selection", async () => {
    await mount([box("a", 0.1, 0.1, 0.2, 0.2, 1), box("b", 0.5, 0.5, 0.2, 0.2, 2)]);
    fireEvent.click(layerRow(/Container/)[0]!, { shiftKey: true });
    await settle();
    assert.ok(screen.queryByText("2 objects selected"), "the fixture did not select both objects");
    await replaceWith(/Blank canvas/);
    // assert.ok, not equal-to-null: a failed equal prints the DOM node it found, which never finishes.
    assert.ok(!screen.queryByText("2 objects selected"), "the selection from before the replace survived it");
  });

  test("an Ultritouch starter sets its own canvas and fresh objects", async () => {
    const { saved } = await mount([box("a", 0.1, 0.1, 0.2, 0.2, 1)]);
    await replaceWith(/Ultritouch-4 strip/);
    const l = await saveAndRead(saved);
    assert.notDeepEqual([l.canvas.width, l.canvas.height], [1920, 1080]);
    assert.ok(l.objects.length > 0 && !l.objects.some((o) => o.id === "a"));
  });
});

describe("Move out of container", () => {
  test("keeps the child where it is on screen, on top of the top level", async () => {
    const child = box("k", 0.1, 0.2, 0.5, 0.4, 1);
    const { saved } = await mount([box("p", 0.2, 0.2, 0.5, 0.5, 1, [child])]);
    await click(screen.getByLabelText("Move out of container", { selector: "[role=button]" }));
    const l = await saveAndRead(saved);
    assert.deepEqual(l.objects.map((o) => o.id), ["p", "k"]);
    const k = l.objects[1]!;
    close(k.x, 0.25); close(k.y, 0.3); close(k.w, 0.25); close(k.h, 0.2);
    assert.equal(k.z, 2);
    assert.deepEqual(l.objects[0]!.children ?? [], []);
  });
});

describe("Duplicate and Delete", () => {
  test("a copy is offset by 0.03, clamped inside the canvas, on top, and is what is selected", async () => {
    const { saved } = await mount([box("a", 0.9, 0.1, 0.2, 0.2, 1), box("b", 0.1, 0.5, 0.2, 0.2, 2)]);
    await click(button("Duplicate"));
    const l = await saveAndRead(saved);
    assert.equal(l.objects.length, 3);
    const copy = l.objects[2]!;
    assert.notEqual(copy.id, "a");
    close(copy.x, 0.8); close(copy.y, 0.13); close(copy.w, 0.2);
    assert.equal(copy.z, 3);
  });

  test("Delete removes the selected object and clears the selection", async () => {
    const { saved } = await mount([box("a", 0.1, 0.1, 0.2, 0.2, 1), box("b", 0.5, 0.5, 0.2, 0.2, 2)]);
    await click(button("Delete"));
    const l = await saveAndRead(saved);
    assert.deepEqual(l.objects.map((o) => o.id), ["b"]);
    assert.equal(screen.queryByRole("button", { name: "Delete" }), null, "the inspector stayed on a deleted object");
  });
});

describe("z order", () => {
  const three = () => [box("a", 0.05, 0.05, 0.1, 0.1, 1), box("b", 0.3, 0.05, 0.1, 0.1, 2), box("c", 0.6, 0.05, 0.1, 0.1, 3)];
  const zs = (l: Saved) => Object.fromEntries(l.objects.map((o) => [o.id, o.z]));

  test("Bring to front puts the selected object on top and packs the rest down", async () => {
    const { saved } = await mount(three());
    await click(button("Bring to front"));
    assert.deepEqual(zs(await saveAndRead(saved)), { a: 3, b: 1, c: 2 });
  });

  test("inside a container only the container's own children are renumbered", async () => {
    const kids = [box("k1", 0.1, 0.1, 0.2, 0.2, 1), box("k2", 0.5, 0.5, 0.2, 0.2, 2)];
    const { saved } = await mount([box("p", 0.2, 0.2, 0.5, 0.5, 5, kids)]);
    await click(layerRow(/Container/)[1]!);
    await click(button("Send to back"));
    const l = await saveAndRead(saved);
    assert.equal(l.objects[0]!.z, 5);
    const children = l.objects[0]!.children!;
    assert.deepEqual(Object.fromEntries(children.map((o) => [o.id, o.z])), { k1: 2, k2: 1 });
  });

  test("dragging a Layers row below another moves it within its scope", async () => {
    const { saved } = await mount(three());
    const rows = layerRow(/Container/);
    // Display order is topmost first: c, b, a. Drag a (the last row) below c (the first).
    const dataTransfer = { data: {} as Record<string, string>, setData(k: string, v: string) { this.data[k] = v; }, getData(k: string) { return this.data[k] ?? ""; }, effectAllowed: "", dropEffect: "" };
    fireEvent.dragStart(rows[2]!, { dataTransfer });
    fireEvent.dragOver(rows[0]!, { dataTransfer, clientY: 1 });
    fireEvent.drop(rows[0]!, { dataTransfer });
    await settle();
    assert.deepEqual(zs(await saveAndRead(saved)), { a: 2, b: 1, c: 3 });
  });

  test("a drop across scopes does nothing", async () => {
    await mount([box("a", 0.05, 0.05, 0.1, 0.1, 1), box("p", 0.3, 0.3, 0.5, 0.5, 2, [box("k", 0.1, 0.1, 0.2, 0.2, 1)])]);
    const rows = layerRow(/Container/);
    const dataTransfer = { data: {} as Record<string, string>, setData(k: string, v: string) { this.data[k] = v; }, getData(k: string) { return this.data[k] ?? ""; }, effectAllowed: "", dropEffect: "" };
    // Rows run p, its child k, then a: a (top level) dropped on k (inside p).
    fireEvent.dragStart(rows[2]!, { dataTransfer });
    fireEvent.drop(rows[1]!, { dataTransfer });
    await settle();
    assert.equal(screen.queryByRole("button", { name: /Undo/ })!.hasAttribute("disabled"), true, "a refused drop still pushed an undo step");
  });
});

describe("adding a widget", () => {
  test("a widget dropped from the shelf nests into the container under the pointer, not onto open canvas", async () => {
    // jsdom lays nothing out; the drop handler reads the canvas box's rect.
    const realRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      return { width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    };
    const { saved } = await mount([box("p", 0.2, 0.2, 0.5, 0.5, 1)]);
    try {
      const dataTransfer = { data: {} as Record<string, string>, setData(k: string, v: string) { this.data[k] = v; }, getData(k: string) { return this.data[k] ?? ""; }, effectAllowed: "", dropEffect: "" };
      const canvasBox = document.querySelector("[data-editor-canvas]") as HTMLElement;
      const dropAt = async (x: number, y: number) => {
        fireEvent.dragStart(shelfTile(/^Messages:/), { dataTransfer });
        // fireEvent.drop drops clientX/clientY in jsdom, which has no DragEvent: build the event.
        const drop = new window.MouseEvent("drop", { bubbles: true, cancelable: true, clientX: x, clientY: y });
        Object.defineProperty(drop, "dataTransfer", { value: dataTransfer });
        fireEvent(canvasBox, drop);
        await settle();
      };
      await dropAt(450, 270); // (0.45, 0.45): inside p
      await dropAt(900, 540); // (0.9, 0.9): open canvas
      const l = await saveAndRead(saved);
      assert.deepEqual(l.objects.map((o) => o.config.type), ["container", "messages"], "the open-canvas drop is the only top-level addition");
      assert.deepEqual(l.objects[0]!.children!.map((o) => o.config.type), ["messages"], "the drop over the container did not nest into it");
    } finally {
      Element.prototype.getBoundingClientRect = realRect;
    }
  });

  test("a widget added with a container selected is sized in that container's space", async () => {
    const parentAbs = { x: 0.2, y: 0.2, w: 0.5, h: 0.5 };
    const { saved } = await mount([box("p", parentAbs.x, parentAbs.y, parentAbs.w, parentAbs.h, 1)]);
    await click(layerRow(/Container/)[0]!);
    await click(shelfTile(/^Messages:/));
    const child = (await saveAndRead(saved)).objects[0]!.children![0]!;
    const want = nestedGeometry("messages", parentAbs);
    for (const key of ["x", "y", "w", "h"] as const) close(child[key], want[key]);
    assert.notEqual(want.x, nestedGeometry("messages", { x: 0, y: 0, w: 1, h: 1 }).x, "the fixture cannot tell the container's space from the canvas's");
  });
});

describe("the inspector's parent size", () => {
  test("a nested object reads its size in its container's pixels", async () => {
    await mount([box("p", 0.2, 0.2, 0.5, 0.5, 1, [box("k", 0.1, 0.1, 0.4, 0.4, 1)])]);
    assert.ok(screen.getByText(/^Position & size \(1920×1080\)$/), "a top-level object is sized against the canvas");
    await click(layerRow(/Container/)[1]!);
    assert.ok(screen.getByText(/^Position & size \(960×540 · in container\)$/), "a nested object is not sized against its container");
  });
});

describe("Snap to grid", () => {
  test("a nested object snaps in its parent's space", async () => {
    const parent = box("p", 0.2, 0.2, 0.5, 0.5, 1, [box("k", 0.113, 0.207, 0.31, 0.171, 1)]);
    const { saved } = await mount([parent]);
    await click(layerRow(/Container/)[1]!);
    await click(button("Snap to grid"));
    const l = await saveAndRead(saved);
    const k = l.objects[0]!.children![0]!;
    const want = snapRectToGrid({ x: 0.113, y: 0.207, w: 0.31, h: 0.171 }, { x: 0.2, y: 0.2, w: 0.5, h: 0.5 }, 1920, 1080, true);
    for (const key of ["x", "y", "w", "h"] as const) close(k[key], want[key]);
    assert.notEqual(k.x, 0.113, "the object did not move at all");
  });
});

describe("dragging an object on the canvas", () => {
  test("a move lands in the layout and leaves the others where they were", async () => {
    // jsdom lays nothing out; give every element the pane a browser would, as
    // editor-touch-lifecycle.test.tsx does, so a pixel delta means a fraction.
    const realRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      return { width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    };
    Element.prototype.setPointerCapture = function () {};
    Element.prototype.hasPointerCapture = function () { return false; };
    Element.prototype.releasePointerCapture = function () {};
    const { saved } = await mount([box("a", 0.1, 0.1, 0.2, 0.2, 1), box("b", 0.5, 0.5, 0.2, 0.2, 2)]);
    try {
      const { act } = await import("@testing-library/react");
      const node = document.querySelector('[data-obj-id="a"]') as HTMLElement;
      const ptr = (type: string, x: number, y: number) =>
        new window.PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y });
      act(() => { node.dispatchEvent(ptr("pointerdown", 100, 100)); });
      act(() => { node.dispatchEvent(ptr("pointermove", 200, 100)); });
      act(() => { node.dispatchEvent(ptr("pointerup", 200, 100)); });
      await settle();
      const l = await saveAndRead(saved);
      const a = l.objects.find((o) => o.id === "a")!;
      assert.ok(a.x > 0.1 + 0.05, `the object did not follow the pointer (x ${a.x})`);
      assert.equal(l.objects.find((o) => o.id === "b")!.x, 0.5);
    } finally {
      Element.prototype.getBoundingClientRect = realRect;
    }
  });
});

