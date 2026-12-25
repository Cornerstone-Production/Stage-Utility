// A Button pick that lands after the operator typed is not an Undo step.
//
// The server binds the stored Button to its command in the pick's own request, so the
// editor takes the command into its draft and into every Undo snapshot, without an
// edit of its own. An Undo that put the old command back would have the next Save
// unbind the Button. This drives the real LayoutEditor: pick an app action, type a
// label while the command's write is in flight, let it land, press Undo ONCE, save,
// and read what the layout holds: the typing is gone, the command is not.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { SCORES_OFFLINE } from "@main/types/scores";
import { baptismState } from "../test-fixtures/baptism-state.js";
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
  "GET /api/youtube/status": { connected: false, live: false, startedAt: null, detail: null, viewers: null, scheduledStartAt: null },
};

const settleAct = async () => act(async () => settle());

describe("a Button pick, landing after the operator typed", () => {
  test("one Undo takes back what was typed and not the pick, which the server has already bound", async (t) => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    fakeNetwork(
      {
        ...IDLE,
        "GET /api/state": DEFAULT_STAGE_STATE,
        "GET /api/propresenter/instances": { list: [], conn: {}, status: {} },
        "GET /api/cues/manifest?all": { version: 1, switches: [], buttons: [] },
        "GET /api/layout-groups": [],
        // What the App action picker lists once open, from a server with none of it set up.
        "GET /api/automation/plan-items": { items: [] },
        "GET /api/automation/propresenter-instances": { items: [] },
        "GET /api/automation/propresenter-macros": { items: [], unreachable: [] },
        "GET /api/companion/buttons": { ok: true, buttons: [], pages: [], cachedAt: 0 },
        "GET /api/messaging": { version: 0, groups: [], quickMessages: [], quickReplies: [] },
        "GET /api/osc/targets": [],
        "GET /api/rosstalk/commands": [],
        "GET /api/rosstalk/targets": { targets: [], simulate: true },
        "GET /api/automation/registry": { triggers: [], conditions: [], actions: [{ id: "display.refresh", label: "Refresh displays", params: [] }] },
        // The server makes the Button's command in this one request; held until the test lets it land.
        "POST /api/automation/owned-press": (req) => {
          const body = req.body as { target: { action: unknown } };
          const rule = {
            id: "rule-1", name: "Refresh displays", enabled: true, conditions: [], cooldownSec: 0, oncePerService: false, issues: [],
            trigger: { id: "call.by-name", params: { name: "btn_refresh_displays" } }, action: body.target.action,
          };
          return gate.then(() => reply(201, { cue: "btn_refresh_displays", rule }));
        },
        // Not the rule just written: this read is not what the test is about.
        "GET /api/automation/rules": { rules: [], settings: { simulate: false, disarmed: false } },
      },
      t,
    );
    const saved: { objects: { config: Record<string, unknown> }[] }[] = [];
    const view = {
      id: "wall", name: "Test", kind: "custom", createdAt: new Date().toISOString(),
      layout: { version: 1, canvas: { width: 1920, height: 1080, background: null }, objects: [{ id: "o1", x: 0.1, y: 0.1, w: 0.3, h: 0.3, z: 1, config: { type: "cue-button", cue: "", showDevice: true }, style: {} }] },
    };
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

    // The label typed is taken back. The pick is not an edit of the layout: the server has
    // bound the stored Button, and an Undo that put the old command back would have this Save
    // unbind it.
    assert.deepEqual(saved.at(-1)!.objects[0].config, { type: "cue-button", cue: "btn_refresh_displays", showDevice: true });
  });
});
