// The layout editor's own controls, outside the inspector, have names too: the
// Canvas size fields, and the name boxes in the Save as layout and Save as group
// dialogs. inspector-names.test.tsx sweeps the inspector; these live in
// layout-editor.tsx and are only reached by opening a popover or a dialog.
//
// Driven through the real LayoutEditor, wired the way layout-editor-group-write-
// fails.test.tsx wires it: a container pre-selected so Save as group is on
// screen, and every route the editor subscribes to answered as an idle server does.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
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
  render(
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

const settleAct = async () => act(async () => settle());

test("the Canvas popover's size fields are named", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button", { name: /^Canvas/ }));
  await settleAct();
  assert.ok(screen.getByRole("textbox", { name: "Canvas width" }));
  assert.ok(screen.getByRole("textbox", { name: "Canvas height" }));
});

test("the Save as layout dialog's name box is named", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button", { name: /Save as layout/ }));
  await settleAct();
  assert.ok(within(screen.getByRole("dialog")).getByRole("textbox", { name: "Layout name" }));
});

test("the Save as group dialog's name box is named", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Save as group" }));
  await settleAct();
  assert.ok(within(screen.getByRole("dialog")).getByRole("textbox", { name: "Group name" }));
});
