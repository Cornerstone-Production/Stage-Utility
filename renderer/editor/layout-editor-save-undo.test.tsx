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
import { ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";
import { NoStream } from "../test-fixtures/no-stream.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = NoStream;

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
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

const settleAct = async () => act(async () => settle());
const unsaved = () => screen.queryByRole("button", { name: "Discard" });

async function mount(onSave: (l: Saved) => Promise<void>, view = viewWith([container("o1")])) {
  const f = stubFetchWithLog((url) =>
    url.includes("/api/cues/manifest") ? ok({ version: 1, switches: [], buttons: [] })
      : url.includes("/api/layout-groups") || url.endsWith("/api/boards") ? ok([]) : ok({}),
  );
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
  await settleAct();
  await settleAct();
  return { f, router, rerender: (v: unknown) => r.rerender(tree(v)) };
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
    await settleAct();
  }
}
async function setCanvasWidth(w: number) {
  await openCanvas();
  fireEvent.change(screen.getByRole("textbox", { name: "Canvas width" }), { target: { value: String(w) } });
  await settleAct();
}
async function clickSave() {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settleAct();
}

describe("an edit made while a save is in flight", () => {
  test("a save with nothing edited behind it ends clean", async () => {
    const s = heldSave();
    const { f } = await mount(s.onSave);
    try {
      await setCanvasWidth(1280);
      assert.ok(unsaved(), "the edit never read as unsaved");
      await clickSave();
      await act(async () => { s.land(); await settle(); });
      assert.equal(unsaved(), null, "a save with nothing after it still reads as unsaved");
      assert.equal((screen.getByRole("button", { name: /Undo/ }) as HTMLButtonElement).disabled, true, "the saved steps are still on Undo");
    } finally {
      f.restore();
    }
  });

  test("an object edit stays unsaved, keeps its Undo step, and leaving still asks", async () => {
    const s = heldSave();
    const { f, router } = await mount(s.onSave);
    try {
      await setCanvasWidth(1280);
      await clickSave();
      // While the save is out: lock the object from the Layers row.
      fireEvent.click(screen.getAllByRole("button", { name: "Lock" })[0]!);
      await settleAct();
      await act(async () => { s.land(); await settle(); });
      assert.equal(s.saved.length, 1);
      assert.ok(unsaved(), "the edit made during the save reads as saved");
      const undo = screen.getByRole("button", { name: /Undo/ }) as HTMLButtonElement;
      assert.equal(undo.disabled, false, "the edit made during the save lost its Undo step");

      await act(async () => { void router.history.push("/elsewhere"); await settle(); });
      assert.ok(screen.queryByText(/Save them before leaving\?/), "leaving went through with an unsaved edit");
    } finally {
      f.restore();
    }
  });

  test("a canvas edit stays unsaved", async () => {
    const s = heldSave();
    const { f } = await mount(s.onSave);
    try {
      await setCanvasWidth(1280);
      await clickSave();
      await setCanvasWidth(1440);
      await act(async () => { s.land(); await settle(); });
      assert.equal(s.saved[0]!.canvas.width, 1280);
      assert.ok(unsaved(), "the canvas edit made during the save reads as saved");
    } finally {
      f.restore();
    }
  });

  test("a save that fails stays unsaved", async () => {
    const { f } = await mount(async () => { throw new Error("refused"); });
    try {
      await setCanvasWidth(1280);
      await clickSave();
      assert.ok(unsaved(), "a failed save reads as saved");
    } finally {
      f.restore();
    }
  });
});
