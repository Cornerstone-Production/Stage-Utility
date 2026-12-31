// The layout editor when a list it offers could not be read.
//
//   Mic channel     the picker called the chosen channel "not found", which says
//                   the receiver is gone
//   Saved layouts   both places that list them drew nothing, as if none were saved
//
// Each says it could not load, with a Retry that brings the list back.
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, mountInAct, resetClientCaches, settle } from "../test-dom.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { appProviders } from "../test-fixtures/app-providers.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { layoutEditorReads } from "../test-fixtures/idle-reads.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;

const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");
const { render, screen, fireEvent, act, cleanup } = await appProviders();
const React = await import("react");
const { LayoutEditor } = await import("./layout-editor.js");
const { useLayoutTemplates } = await import("../app/queries.js");
const { listFailed, queryReadState } = await import("../components/integration-row-list.js");
const { RouterContextProvider, createRouter, createRootRoute, createMemoryHistory } = await import("@tanstack/react-router");
const testRouter = createRouter({ routeTree: createRootRoute({}), history: createMemoryHistory({ initialEntries: ["/"] }) });

const LAYOUT = { version: 1, canvas: { width: 1920, height: 1080, background: null }, objects: [] };
const VIEW = {
  id: "v1",
  name: "Test view",
  kind: "custom",
  createdAt: new Date().toISOString(),
  layout: { ...LAYOUT, objects: [{ id: "o1", x: 0.1, y: 0.1, w: 0.3, h: 0.3, z: 1, config: { type: "wireless-channel", channelId: "rx:3" }, style: {} }] },
} as unknown as View;

let down = true;
const net = fakeNetwork({
  ...layoutEditorReads(),
  "GET /api/state": DEFAULT_STAGE_STATE,
  "GET /api/cues/manifest?all": { version: 1, switches: [], buttons: [] },
  "GET /api/layout-groups": [],
  "GET /api/integrations/wireless/channels": () => (down ? reply(503, { error: "restarting" }) : [{ id: "rx:3", label: "VOX 3", deviceType: "receiver" }]),
  "GET /api/layout-templates": () => (down ? reply(503, { error: "restarting" }) : [{ id: "t1", name: "Sunday layout", layout: LAYOUT }]),
});

after(teardown);
afterEach(async () => {
  cleanup();
  await resetClientCaches();
  down = true;
  net.requests.length = 0;
});

/** The editor, with the saved layouts handed to it the way the pages do. */
function Editor() {
  const templates = useLayoutTemplates();
  const save = async () => {};
  return React.createElement(LayoutEditor, {
    view: VIEW, templates: templates.data ?? [], templatesRead: queryReadState(templates), startEditing: true,
    onSave: save, onSaveTemplate: save, onUpdateTemplate: save, onDeleteTemplate: save,
  });
}
async function mount() {
  await mountInAct(render, React.createElement(RouterContextProvider as unknown as React.FunctionComponent<Record<string, unknown>>, { router: testRouter }, React.createElement(Editor)));
  await settle();
  await settle();
}
const says = (text: string | RegExp) => screen.queryAllByText(text).length;
const press = async (el: Element) => {
  await act(async () => { fireEvent.click(el); await settle(); });
};

test("the Mic channel picker says it could not load, never that the channel is not found, and Retry brings it back", async () => {
  await mount();
  await eventually(() => assert.equal(says("Couldn’t load the wireless channels."), 1));
  assert.equal(says(/not found/), 0);
  assert.ok(net.sent("POST /api/log/client").some((r) => /could not read the wireless channels/.test((r.body as { message: string }).message)), "nothing on /log");
  down = false;
  await press(screen.getAllByRole("button", { name: "Retry" })[0]!);
  await eventually(() => assert.equal(says("Couldn’t load the wireless channels."), 0));
  assert.ok(screen.queryAllByRole("option", { name: "VOX 3" }).length > 0, "the channel is not offered");
});

test("Saved layouts says it could not load in the panel and in Replace, and Retry brings them back in the open menu", async () => {
  await mount();
  await eventually(() => assert.equal(says("Couldn’t load the saved layouts."), 1));
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole("button", { name: /Replace/, hidden: true }), { button: 0, ctrlKey: false, pointerType: "mouse" });
    await settle();
  });
  const retry = screen.getByRole("menuitem", { name: /Couldn’t load the saved layouts\. Retry/ });
  down = false;
  await press(retry);
  await eventually(() => assert.equal(screen.queryAllByRole("menuitem", { name: "Sunday layout" }).length, 1));
  assert.equal(says(/Couldn’t load the saved layouts/), 0);
});

test("a refresh that fails over a list already drawn is not a list that could not be read", () => {
  const error = new Error("restarting");
  assert.equal(listFailed({ loading: false, error, hasRows: true }), false);
  assert.equal(listFailed({ loading: false, error, hasRows: false }), true);
});
