// An edit that lands after the inspector's click is undone one step at a time.
//
// Picking what a Button presses (and an image upload, and Fit box to file) call the
// inspector's onConfig LATER than the click that started them, and onConfig is
// withHistory(...), whose pushHistory used to close over the layout as it was at the
// click. Anything typed meanwhile was then missing from the undo entry the late call
// pushed, so one Undo threw away the typing as well as the write. This drives the real
// LayoutEditor: pick an app action, type a label while the command's write is in
// flight, let it land, press Undo ONCE, save, and read what the layout holds.
//
// Delete the ref in pushHistory (snapshot the `objects` the callback closed over) and
// the saved Button has lost the label.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { ok, reply, stubFetchWithLog } from "../test-fixtures/fetch-log.js";
import { NoStream } from "../test-fixtures/no-stream.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = NoStream;
const realRect = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function () {
  return { width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
};

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../components/ui/index.js");
const { LayoutEditor } = await import("./layout-editor.js");
const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");
const { RouterContextProvider, createRouter, createRootRoute, createMemoryHistory } = await import("@tanstack/react-router");
const router = createRouter({ routeTree: createRootRoute({}), history: createMemoryHistory({ initialEntries: ["/"] }) });

after(() => {
  Element.prototype.getBoundingClientRect = realRect;
  unmountAndTeardown(cleanup, teardown);
});
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

const settleAct = async () => act(async () => settle());

describe("a Button pick, landing after the operator typed", () => {
  test("one Undo takes back the write and leaves what was typed", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const f = stubFetchWithLog((url, init) => {
      if (url.includes("/api/automation/registry")) {
        return ok({ triggers: [], conditions: [], actions: [{ id: "display.refresh", label: "Refresh displays", params: [] }] });
      }
      if (url.endsWith("/api/automation/owned-press") && init?.method === "POST") {
        // The server makes the Button's command in this one request; held until the test lets it land.
        const body = JSON.parse(String(init.body)) as { target: { action: unknown } };
        const rule = {
          id: "rule-1", name: "Refresh displays", enabled: true, conditions: [], cooldownSec: 0, oncePerService: false, issues: [],
          trigger: { id: "call.by-name", params: { name: "btn_refresh_displays" } }, action: body.target.action,
        };
        return gate.then(() => reply(201, { cue: "btn_refresh_displays", rule }));
      }
      // Not the rule just written: this read is not what the test is about.
      if (url.endsWith("/api/automation/rules")) return ok({ rules: [], settings: {} });
      return url.endsWith("/api/state") ? ok(DEFAULT_STAGE_STATE)
        : url.includes("/api/propresenter/instances") ? ok({ list: [], conn: {}, status: {} })
        : url.includes("/api/cues/manifest") ? ok({ version: 1, switches: [], buttons: [] })
        : url.includes("/api/layout-groups") ? ok([]) : ok({});
    });
    const saved: { objects: { config: Record<string, unknown> }[] }[] = [];
    const view = {
      id: "wall", name: "Test", kind: "custom", createdAt: new Date().toISOString(),
      layout: { version: 1, canvas: { width: 1920, height: 1080, background: null }, objects: [{ id: "o1", x: 0.1, y: 0.1, w: 0.3, h: 0.3, z: 1, config: { type: "cue-button", cue: "", showDevice: true }, style: {} }] },
    };
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
      render(
        React.createElement(RouterContextProvider as never, { router },
          React.createElement(QueryClientProvider, { client },
            React.createElement(TooltipProvider, null,
              React.createElement(LayoutEditor as never, {
                view, templates: [], startEditing: true,
                onSave: async (l: never) => { saved.push(l); },
                onSaveTemplate: async () => {}, onUpdateTemplate: async () => {}, onDeleteTemplate: async () => {},
              })))),
      );
      await settleAct();
      await settleAct();

      fireEvent.click(screen.getByRole("button", { name: "App action" }));
      const refresh = () => screen.getByRole("option", { name: "Refresh displays" });
      await eventually(() => refresh());
      fireEvent.click(refresh());
      await settleAct();
      fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Walk" } });
      await settleAct();
      release();
      await eventually(() => assert.ok(screen.queryByText(/Fires the command/) !== null, "the rebind never landed"));
      await settleAct();

      fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
      await settleAct();
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await settleAct();

      // The pick is taken back and the label typed meanwhile is not.
      assert.deepEqual(saved.at(-1)!.objects[0].config, { type: "cue-button", cue: "", showDevice: true, label: "Walk" });
    } finally {
      f.restore();
    }
  });
});
