// A screen's message groups, from the click to the server.
//
// screen-settings-panel.test.tsx drives the panel with injected callbacks, so it
// cannot see the half of the path that is wired in elsewhere: which output id a
// tick sends, whether the page hands the panel the groups the server really
// holds, what the Screens page does when the PATCH fails, and where "No groups
// yet" goes. Replacing onSetGroups with a no-op, passing the wrong output id, feeding
// the panel a made-up group list, dropping the link and sending `{ groups: [] }`
// from api.ts each stayed green there.
//
// This mounts the real Screens route, through the real stage-settings hook and
// the real api.ts, against the network stood in for, inside a
// real router. Two screens, so a tick that reaches the wrong one shows.
//
// Every id and name below is INVENTED. This is a public repository.
//
// NOT covered here, driven in a browser instead: the chips' look and the menu's
// position. jsdom loads no stylesheet.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { DEFAULT_VIDEO_PORTS, type VideoState } from "@main/types/video";
import { eventually, installRenderDom, settle } from "../../test-dom.js";

const teardown = installRenderDom();

const { appProviders } = await import("../../test-fixtures/app-providers.js");
const { client, render, screen, fireEvent, act } = await appProviders();
const React = (await import("react")).default;
const { RouterProvider, createRootRoute, createRoute, createRouter, createMemoryHistory, Outlet } = await import("@tanstack/react-router");
const { DEFAULT_STAGE_STATE } = await import("../../main/test-render-ctx.js");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");
const { shareStageState, __resetForTests: resetStageState } = await import("../../main/use-stage-state.js");
const { ScreensRoute } = await import("./screens-route.js");
const { ALL_DESTINATIONS, NESTED_ROUTES } = await import("../destinations.js");

type Output = import("@main/types/views").Output;

const VIDEO: VideoState = { rev: 1, relay: { state: "off" }, kinds: ["embed", "external"], ports: DEFAULT_VIDEO_PORTS, binaryPresent: true, archivePresent: true, feeds: [], screens: [] };

const GREEN = { id: "g-11111111", name: "Green room" };
const STAGE = { id: "g-22222222", name: "Stage" };

after(teardown);
afterEach(() => {
  resetStageState();
  __resetReplayCacheForTests();
});

let outputs: Output[];
let messageGroups: { id: string; name: string }[];
let patchFails: boolean;
/** While set, every PATCH waits for it: a tick whose answer has not come back. */
let patchGate: Promise<void> | null;

const net = fakeNetwork({
  "GET /api/state": () => ({ ...DEFAULT_STAGE_STATE, outputs }),
  "GET /api/messages": () => ({ rev: 1, groups: messageGroups, messages: [], alerts: [] }),
  "PATCH /api/outputs/:id": (req) => {
    const body = req.body as { groups?: string[] };
    if (patchFails) return reply(500, { error: "disk full" });
    const id = decodeURIComponent(req.path.slice("/api/outputs/".length));
    const answer = () => {
      outputs = outputs.map((o) => (o.id === id ? { ...o, groups: body.groups } : o));
      return { ...DEFAULT_STAGE_STATE, outputs };
    };
    return patchGate ? patchGate.then(answer) : answer();
  },
  // What the rest of the page reads on mount; none of it is what is under test.
  "GET /api/devices": { scanning: false, seen: [], matches: {}, bound: [], health: [], updates: [], updatesListeningFor: null },
  // The page holds a device scan open while it is on screen, and reads the video relay's state.
  "POST /api/devices/scan": (req) => ({ scanning: (req.body as { stop?: boolean }).stop !== true }),
  "GET /api/video/state": VIDEO,
  "GET /api/layout-templates": [],
  "GET /api/presets": [],
  "GET /api/integrations/wireless/channels": [],
  "GET /api/update/status": {
    isGitRepo: false, branch: null, tracks: [], version: "0.0.0", currentSha: null, currentDate: null, behind: 0,
    latestSha: null, latestDate: null, changelog: [], lastCheckedAt: null, phase: "idle", step: null, restartPending: false, lastResult: null,
  },
});
/** The PATCHes of a screen the page sent, in order: the address each went to and what it said. */
const patches = () => net.sent("PATCH /api/outputs/:id").map((req) => ({ url: req.url, body: req.body }));

beforeEach(() => {
  outputs = [
    { id: "display-1", name: "Stage left", viewId: null },
    { id: "display-2", name: "Booth", viewId: null },
  ];
  messageGroups = [GREEN, STAGE];
  patchFails = false;
  patchGate = null;
  net.requests.length = 0;
});

/** The real Screens route, with a router that can tell where a click went. */
async function mountScreens() {
  const root = createRootRoute({ component: () => React.createElement(Outlet) });
  const screens = createRoute({ getParentRoute: () => root, path: "/screens", component: ScreensRoute });
  const messages = createRoute({
    getParentRoute: () => root,
    path: "/settings/messages",
    component: () => React.createElement("p", { "data-testid": "messages-page" }, "Messages settings"),
  });
  const router = createRouter({
    routeTree: root.addChildren([screens, messages]),
    history: createMemoryHistory({ initialEntries: ["/screens"] }),
  });
  // The client the app keeps its stage state in, as router.tsx hands over its own.
  shareStageState(client());
  render(React.createElement(RouterProvider, { router }));
  await act(async () => {
    await settle();
    await settle();
    await settle();
  });
  return router;
}

/** The overflow menu of the screen with this name (cards are in the outputs' order), then its Screen settings panel. */
async function openGroups(screenName: string): Promise<void> {
  // The cards draw once the screens have been read; waited for, not assumed
  // after a fixed number of ticks.
  const triggers = await eventually(() => {
    const found = screen.getAllByLabelText(/more actions/i);
    assert.equal(found.length, outputs.length, "the screen cards did not all draw");
    return found;
  });
  const index = outputs.findIndex((o) => o.name === screenName);
  await act(async () => {
    fireEvent.pointerDown(triggers[index], { button: 0, ctrlKey: false });
    fireEvent.click(triggers[index]);
    await settle();
  });
  const item = await eventually(() => screen.getByRole("menuitem", { name: "Screen settings…" }));
  await act(async () => {
    fireEvent.pointerDown(item, { button: 0, ctrlKey: false });
    fireEvent.pointerUp(item, { button: 0, ctrlKey: false });
    fireEvent.click(item);
    await settle();
  });
}

describe("ticking a group in a screen's settings panel", () => {
  test("PATCHes THAT screen with the whole new list, and the chip appears", async () => {
    await mountScreens();
    await openGroups("Booth");
    const stage = await eventually(() => screen.getByRole("checkbox", { name: "Stage" }));
    await act(async () => {
      fireEvent.click(stage);
      await settle();
    });
    await eventually(() => assert.ok(patches().length > 0, "the tick sent no PATCH"));
    assert.deepEqual(
      patches(),
      [{ url: "/api/outputs/display-2", body: { groups: [STAGE.id] } }],
      "the tick did not reach the server as a PATCH of the screen it was made on",
    );
    await eventually(() => {
      const chips = [...document.querySelectorAll('[data-testid="screen-groups"] li')].map((li) => li.textContent);
      assert.deepEqual(chips, ["Stage"]);
    });
  });

  test("a second tick before the first is answered is built on the first: the whole list, both groups", async () => {
    let release!: () => void;
    patchGate = new Promise<void>((r) => (release = r));
    await mountScreens();
    await openGroups("Booth");
    const green = await eventually(() => screen.getByRole("checkbox", { name: "Green room" }));
    await act(async () => {
      fireEvent.click(green);
      await settle();
    });
    await eventually(() => assert.equal(patches().length, 1, "the first tick sent no PATCH"));
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "Stage" }));
      await settle();
    });
    await eventually(() => assert.ok(patches().length > 1, "the second tick sent no PATCH"));
    assert.deepEqual(
      patches().map((p) => p.body),
      [{ groups: [GREEN.id] }, { groups: [GREEN.id, STAGE.id] }],
      "the second tick was built from the screen as the server last said it, and undid the first",
    );
    await act(async () => {
      release();
      await settle();
      await settle();
    });
  });

  test("offers the groups the server holds, not a made-up list", async () => {
    messageGroups = [{ id: "g-44444444", name: "Lobby crew" }];
    await mountScreens();
    await openGroups("Stage left");
    await eventually(() => {
      const boxes = screen.getAllByRole("checkbox").map((b) => b.closest("label")?.textContent);
      assert.deepEqual(boxes.filter((t) => t === "Lobby crew" || t === "Green room" || t === "Stage"), ["Lobby crew"]);
    });
  });

  test("a tick the server refuses is undone and says so", async () => {
    patchFails = true;
    await mountScreens();
    await openGroups("Booth");
    const green = await eventually(() => screen.getByRole("checkbox", { name: "Green room" }));
    await act(async () => {
      fireEvent.click(green);
      await settle();
    });
    // The toast is the refusal having been handled, so wait for it before
    // asserting what the refusal undid: an absence read earlier proves nothing.
    await eventually(() => assert.match(document.body.textContent ?? "", /Failed to update the screen's groups/));
    assert.equal(patches().length, 1, "no PATCH was sent");
    assert.equal(document.querySelector('[data-testid="screen-groups"]'), null, "the chip stayed after the server refused");
  });
});

describe("a screen with no groups to choose from", () => {
  test("'No groups yet' goes to Settings -> Messages", async () => {
    messageGroups = [];
    const router = await mountScreens();
    await openGroups("Stage left");
    const link = await eventually(() => screen.getByText(/No groups yet/));
    await act(async () => {
      fireEvent.click(link);
      await settle();
    });
    await eventually(() => assert.equal(router.state.location.pathname, "/settings/messages"));
  });

  test("/settings/messages is a page the app really has", () => {
    assert.ok(
      [...ALL_DESTINATIONS, ...NESTED_ROUTES].some((d) => d.path === "/settings/messages"),
      "the link goes to a path no route answers",
    );
  });
});
