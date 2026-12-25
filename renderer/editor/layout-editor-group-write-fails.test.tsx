// The layout editor's saved-groups WRITES (save / delete), when the server
// refuses.
//
// The sibling READ (saved-groups.tsx, see layout-editor-saved-groups.test.tsx)
// was rewritten this release to surface a failed read as an ErrorNote and a
// [layout-editor] log line. The two WRITES beside it — saveSelectedAsGroup and
// deleteGroup, both in layout-editor.tsx — were edited in the same change
// (setGroups -> savedGroups.replace) and kept `catch { /* ignore */ }`: a
// failed save closed the name dialog as if it had saved, with nothing added to
// the library and nothing on /log; a failed delete left the group in the list
// with no explanation either.
//
// Driven through the REAL LayoutEditor (not an extracted helper): a container
// object is pre-selected so the inspector's "Save as group" button is already
// on screen, and every route this heavy component subscribes to (the editor
// enables every integration's channel, per useLayoutData's own comment) is
// answered with what an idle server sends, except the one under test.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { SCORES_OFFLINE } from "@main/types/scores";
import { DEFAULT_STAGE_STATE } from "../main/test-render-ctx.js";
import { alerts } from "../test-fixtures/fetch-log.js";
import { baptismState } from "../test-fixtures/baptism-state.js";
import { NoStream } from "../test-fixtures/no-stream.js";

const teardown = installRenderDom();

(globalThis as { EventSource?: unknown }).EventSource = NoStream;

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider, Toaster } = await import("../components/ui/index.js");
const { LayoutEditor } = await import("./layout-editor.js");
// The editor calls useBlocker (unsaved-changes guard), which needs a router in
// context even when nothing navigates. A real RouterContextProvider around a
// router with one root route — see import-layout.test.tsx for why not a route
// tree, and why not the app's own router.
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
    objects: [
      { id: "o1", x: 0.1, y: 0.1, w: 0.3, h: 0.3, z: 1, config: { type: "container" }, style: {} },
    ],
  },
} as unknown as View;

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

type Answer = "fail" | LayoutGroup[];

// useCueLive's manifest read needs switches/buttons arrays to iterate over —
// an empty {} throws inside fromManifest and takes the whole editor down.
const CUE_MANIFEST = { version: 1, switches: [], buttons: [] };

function stubFetch(t: TestContext, onLayoutGroups: (method: string) => Answer) {
  return fakeNetwork(
    {
      ...IDLE,
      "GET /api/layout-groups": () => answerFor("GET"),
      "POST /api/layout-groups": () => answerFor("POST", 201),
      "GET /api/cues/manifest?all": CUE_MANIFEST,
    },
    t,
  );
  function answerFor(method: string, status = 200) {
    const answer = onLayoutGroups(method);
    if (answer === "fail") throw new TypeError("fetch failed");
    return reply(status, answer);
  }
}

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
          React.createElement(Toaster),
        ),
      ),
    ),
  );
  await settle();
  await settle();
}

const settleAct = async () => act(async () => settle());

test("a failed save leaves the name dialog open, toasts, and reaches the log", async (t) => {
  const f = stubFetch(t, (method) => (method === "POST" ? "fail" : []));
  await mount();
  const saveAsGroup = await eventually(() => screen.getByRole("button", { name: "Save as group" }));
  fireEvent.click(saveAsGroup);
  await settleAct();

  const nameInput = (await eventually(() => screen.getByRole("dialog"))).querySelector("input")!;
  fireEvent.change(nameInput, { target: { value: "Lower third" } });
  await settleAct();

  fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Save" })));
  await settleAct();

  // The toast is the failure having been handled; the dialog is read after it.
  await eventually(() => assert.match(document.body.textContent ?? "", /Couldn't save the group/i));
  assert.equal(!!screen.queryByRole("dialog"), true, "a failed save closed the name dialog");
  await eventually(() =>
    assert.ok(
      f.logs.some((l) => l.tag === "layout-editor" && /couldn't save a group/i.test(l.message)),
      `expected a [layout-editor] line naming the failed save — got ${JSON.stringify(f.logs)}`,
    ),
  );
});

test("control: a save that succeeds closes the dialog and adds the group", async (t) => {
  stubFetch(t, (method) => (method === "POST" ? [{ id: "g1", name: "Lower third", object: {} } as unknown as LayoutGroup] : []));
  await mount();
  fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Save as group" })));
  await settleAct();
  const nameInput = (await eventually(() => screen.getByRole("dialog"))).querySelector("input")!;
  fireEvent.change(nameInput, { target: { value: "Lower third" } });
  await settleAct();
  fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Save" })));
  await settleAct();

  await eventually(() => assert.equal(!!screen.queryByRole("dialog"), false, "a successful save left the name dialog open"));
  await eventually(() => assert.equal(!!screen.queryByText("Lower third"), true, "the saved group did not appear in the library"));
  assert.equal(alerts(), "");
});

let groupsAfterFailedDelete: LayoutGroup[] = [{ id: "g1", name: "Lower third", object: {} } as unknown as LayoutGroup];

test("a failed delete leaves the group in the list, toasts, and reaches the log", async (t) => {
  const f = fakeNetwork(
    {
      ...IDLE,
      "GET /api/layout-groups": groupsAfterFailedDelete,
      "DELETE /api/layout-groups/:id": () => {
        throw new TypeError("fetch failed");
      },
      "GET /api/cues/manifest?all": CUE_MANIFEST,
    },
    t,
  );
  await mount();
  await eventually(() => assert.equal(!!screen.queryByText("Lower third"), true, "the group was not offered to delete"));
  fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Delete group" })));
  await settleAct();

  // The toast is the failure having been handled; the list is read after it.
  await eventually(() => assert.match(document.body.textContent ?? "", /Couldn't delete the group/i));
  assert.equal(!!screen.queryByText("Lower third"), true, "a failed delete removed the group from view");
  await eventually(() =>
    assert.ok(
      f.logs.some((l) => l.tag === "layout-editor" && /couldn't delete a group/i.test(l.message)),
      `expected a [layout-editor] line naming the failed delete — got ${JSON.stringify(f.logs)}`,
    ),
  );
});
