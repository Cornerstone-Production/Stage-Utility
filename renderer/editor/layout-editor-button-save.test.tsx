// The layout editor's Save, against a Button whose command is still being written.
//
// What is guarded, and why each is a bug rather than a nicety:
//
//  - SAVE WAITS FOR A BUTTON'S PICK OR TYPED ACTION FIELD. An App action field is written
//    after a typing delay (500 ms), and the write binds the Button on its own: a Save inside
//    that window stored the layout with the Button unbound, and the bind then landed on an
//    editor that had left edit mode. Home's sheet already waited; the inspector did not.
//  - THE PICKER'S OWN SAVE IS NOT A CONFLICT. The server's bind moves the layout's
//    revision, so an editor opened before it is told it changed elsewhere; the editor that
//    picked moves its own revision past that bind, and only when the bind is all that changed.
//  - SAVE WAITS FOR EVERY BUTTON'S WRITE, not only the one on screen. Selecting another
//    Button while the first one's write was out left Save waiting on the second alone, and
//    the layout was stored with the first unbound.
//  - A REFUSED WRITE STORES NOTHING. The operator was told the Button is not bound, and a
//    Save that stored it anyway would read as saved.
//
// Wired the way layout-editor-shelf.test.tsx wires the editor, with the Button tests' server.
import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";

import type { LayoutObject, View } from "@main/types/views.js";
import { eventually, installRenderDom, mountInAct, settle, resetClientCaches, unmountAndTeardown } from "../test-dom.js";
import { serve } from "../test-fixtures/button-server.js";
import { reply } from "../test-fixtures/fetch-log.js";
import { NoStream } from "../test-fixtures/no-stream.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = NoStream;

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider, Toaster } = await import("../components/ui/index.js");
const { LayoutEditor } = await import("./layout-editor.js");
const { ViewLayoutEditor } = await import("./view-layout-editor.js");
const { timing } = await import("./action-pane.js");
const { RouterContextProvider, createRouter, createRootRoute, createMemoryHistory } = await import("@tanstack/react-router");
const testRouter = createRouter({
  routeTree: createRootRoute({}),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});

after(() => unmountAndTeardown(cleanup, teardown));
beforeEach(() => {
  timing.fieldWriteMs = 500;
});
afterEach(async () => {
  cleanup();
  localStorage.clear();
  await resetClientCaches();
  timing.fieldWriteMs = 0;
});

const VIEW = {
  id: "booth",
  name: "Booth console",
  kind: "custom",
  createdAt: new Date().toISOString(),
  layout: {
    version: 1,
    canvas: { width: 1920, height: 1080, background: null },
    objects: [{ id: "o1", x: 0.1, y: 0.1, w: 0.3, h: 0.3, z: 1, config: { type: "cue-button", cue: "" }, style: {} }],
  },
} as unknown as View;

/** `opened`: mount the saved view's editor at this revision, recording the revision each Save sends. */
async function mount(serveOpts: Parameters<typeof serve>[0] = {}, opened?: number, view: View = VIEW) {
  const server = serve({
    ...serveOpts,
    extra: (url) => (url.includes("/api/layout-groups") ? reply(200, []) : undefined),
  });
  const saved: LayoutObject[][] = [];
  const sentRevs: (number | undefined)[] = [];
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
          React.createElement(Toaster),
          opened === undefined
            ? React.createElement(LayoutEditor, {
                view,
                templates: [],
                startEditing: true,
                onSave: async (layout: { objects: LayoutObject[] }) => {
                  saved.push(layout.objects);
                },
                onSaveTemplate: async () => {},
                onUpdateTemplate: async () => {},
                onDeleteTemplate: async () => {},
              })
            : React.createElement(ViewLayoutEditor, {
                view: { ...VIEW, layoutRev: opened },
                templates: [],
                startEditing: true,
                handlers: {
                  handleSetViewLayout: async (_id: string, layout: { objects: LayoutObject[] }, rev?: number) => {
                    saved.push(layout.objects);
                    sentRevs.push(rev);
                    return { rev: (rev ?? 0) + 1, discarded: false };
                  },
                  handleSaveLayoutTemplate: async () => {},
                  handleUpdateLayoutTemplate: async () => {},
                  handleDeleteLayoutTemplate: async () => {},
                } as never,
              }),
        ),
      ),
    ),
  );
  return { server, saved, sentRevs };
}

/** Select the Button, change its label (so the editor is dirty), choose App action, type a message. */
async function typeAMessage() {
  const layer = await eventually(() => {
    const l = screen.getAllByRole("button").find((b) => b.getAttribute("draggable") === "true" && !b.getAttribute("aria-label"));
    assert.ok(l, "no layer row");
    return l;
  });
  fireEvent.click(layer);
  await eventually(() => assert.ok(document.querySelector('[aria-label="Presses"]')));
  fireEvent.change(document.querySelector('input[aria-label="Label"]') ?? screen.getByLabelText("Label"), { target: { value: "Go" } });
  const app = [...document.querySelectorAll('[aria-label="Presses"] button')].find((x) => x.textContent === "App action")!;
  fireEvent.click(app);
  await eventually(() => assert.ok(document.querySelector('[role="option"]')));
  fireEvent.click([...document.querySelectorAll('[role="option"]')].find((o) => o.textContent === "Write a log message")!);
  await eventually(() => assert.ok(document.querySelector('[aria-label="Message"]')));
  fireEvent.change(document.querySelector('[aria-label="Message"]')!, { target: { value: "Hello" } });
}

const cueOf = (objects: LayoutObject[]) => (objects[0]!.config as { cue: string }).cue;

test("Save inside a typed field's delay waits for it, and stores the Button bound to its command", async () => {
  const { server, saved } = await mount();
  await typeAMessage();
  // Well inside the 500 ms the field waits before writing.
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await eventually(() => assert.equal(saved.length, 1));
  assert.equal(server.posts.length, 1, "the typed field was never written");
  assert.match(cueOf(saved[0]!), /^btn_go/, "the layout was stored with the Button unbound");
});

test("Save waits for the write of a Button no longer selected, and stores it bound", async () => {
  let release: () => void = () => {};
  const hold = new Promise<void>((r) => (release = r));
  const second = { id: "o2", x: 0.5, y: 0.5, w: 0.3, h: 0.3, z: 0, config: { type: "cue-button", cue: "", label: "Second" }, style: {} };
  const view = { ...VIEW, layout: { ...VIEW.layout!, objects: [...VIEW.layout!.objects, second] } } as unknown as View;
  const { server, saved } = await mount({ hold }, undefined, view);
  await typeAMessage();
  // Select the second Button: the first one's typed field is written as its inspector goes.
  const rows = screen.getAllByRole("button").filter((b) => b.getAttribute("draggable") === "true" && !b.getAttribute("aria-label"));
  assert.equal(rows.length, 2);
  // typeAMessage took the first row.
  fireEvent.click(rows[1]!);
  await eventually(() => assert.equal((screen.getByLabelText("Label") as HTMLInputElement).value, "Second"));
  await eventually(() => assert.equal(server.posts.length, 1, "the first Button's typed field was never written"));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();
  assert.equal(saved.length, 0, "Save stored the layout with the first Button's write still out");
  release();
  await eventually(() => assert.equal(saved.length, 1));
  assert.match(cueOf(saved[0]!), /^btn_go/, "the layout was stored with the first Button unbound");
});

test("Save stores nothing when the command could not be written", async () => {
  const { server, saved } = await mount({ refuse: true });
  await typeAMessage();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await eventually(() => assert.equal(server.posts.length, 1));
  await settle();
  await settle();
  assert.deepEqual(saved, [], "a layout with an unbound Button was stored after the write failed");
  // The press write's own refusal, told once: the reason, not the reason twice.
  const toasts = [...document.querySelectorAll("li[data-state]")].filter((t) => /already used by/.test(t.textContent ?? ""));
  assert.equal(toasts.length, 1, "the refusal was not toasted exactly once");
});

test("the picking editor's Save carries the revision past its own bind, so it does not warn about itself", async () => {
  const { saved, sentRevs } = await mount({ layoutRev: 4 }, 3);
  await typeAMessage();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await eventually(() => assert.equal(saved.length, 1));
  assert.deepEqual(sentRevs, [4], "the Save was sent at the revision from before its own bind");
  assert.match(cueOf(saved[0]!), /^btn_go/);
});

test("a bind that is not the only change since this editor opened leaves its revision, so the Save is warned", async () => {
  // Someone else saved (4) before this pick's bind (5).
  const { saved, sentRevs } = await mount({ layoutRev: 5 }, 3);
  await typeAMessage();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await eventually(() => assert.equal(saved.length, 1));
  assert.deepEqual(sentRevs, [3]);
});
