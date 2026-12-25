// view-surface-handler.test.tsx — the view card's "what this view is for",
// driven through the REAL settings hook: useStageSettings inside a query client,
// the real confirm dialog, the real api.ts, and a fake network that records
// every request.
//
// This replaces source-text assertions over the handler. Three faithful
// regressions passed those: sending the wrong surface, sending before asking,
// and asking about the wrong view, and a `while` loop over screens slipped past
// a regex written for `for`. Here each is what the fake network records or what the
// dialog shows, so each fails.
//
// Not here: that the handler reads the cache at click time rather than a
// snapshot the hook closed over. The server now refuses a stale list of screens
// (409 screens-changed, main/services/view-role.test.ts), and the re-ask is
// driven below, so a stale read is caught where it would do harm.
//
// The dialog is the real ConfirmHost and is answered with a click. jsdom loads
// no stylesheet, so nothing here proves how the dialog looks; that was driven in
// a browser.
//
// Every id and name is invented.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test, type TestContext } from "node:test";

import { fakeNetwork, reply, type FakeRequest } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, isPlumbing, resetClientCaches, settle } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";

const teardown = installRenderDom();

const { client, renderHook, screen, fireEvent, act } = await appProviders();
const { useStageSettings } = await import("./use-stage-settings.js");
const { shareStageState } = await import("../main/use-stage-state.js");

type StageState = import("@main/types/stage").StageState;

after(teardown);

const layout = { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] };

/** A view listed BEFORE the one under test, so the hook's default selection is
 *  not the view being changed: asking about the selected view instead of the
 *  one clicked is one of the regressions this file exists for. */
function seedState(): StageState {
  return {
    views: [
      { id: "first-a", name: "Welcome loop", kind: "custom", surface: "display", layout },
      { id: "wall-a", name: "Lobby loop", kind: "custom", surface: "display", layout },
      { id: "ctl-a", name: "Booth controls", kind: "custom", surface: "console", layout },
    ],
    outputs: [
      { id: "display-0", name: "Entry TV", viewId: "first-a" },
      { id: "display-1", name: "Lobby TV", viewId: "wall-a" },
      { id: "display-2", name: "Hallway TV", viewId: "wall-a" },
      { id: "display-3", name: "Booth panel", viewId: "ctl-a" },
      { id: "display-5", name: "Spare", viewId: null },
    ],
  } as unknown as StageState;
}

type Reply = { status: number; body: unknown };

const IDLE_STATUS: UpdateStatus = {
  isGitRepo: false,
  branch: null,
  tracks: ["beta", "main"],
  version: "9.9.9",
  currentSha: null,
  currentDate: null,
  behind: 0,
  latestSha: null,
  latestDate: null,
  changelog: [],
  lastCheckedAt: null,
  phase: "idle",
  step: null,
  restartPending: false,
  lastResult: null,
  error: null,
};

/** A write is any request that is not a read, nor the live-update subscription's. */
const isWrite = (r: FakeRequest) => r.method !== "GET" && !isPlumbing(r.url);

/** The server for one test: it answers the seeded state at /api/state. A write
 *  answers from `writes`, one per write in order; past the end, 200 and the state. */
function serve(t: TestContext, state: StageState, writes: Reply[] = []) {
  const net = fakeNetwork(
    {
      "GET /api/state": state,
      // What the settings hook reads as it mounts; none of it is under test, so each is empty or idle.
      "GET /api/integrations/wireless/channels": [],
      "GET /api/layout-templates": [],
      "GET /api/presets": [],
      "GET /api/update/status": IDLE_STATUS,
      "POST /api/views/:id/surface": () => {
        const n = net.requests.filter(isWrite).length - 1;
        const r = writes[n];
        return r ? reply(r.status, r.body) : state;
      },
    },
    t,
  );
  return {
    /** The writes the handler made, as they were sent. */
    writes: () => net.requests.filter(isWrite).map(({ method, url, body }) => ({ method, url, body })),
  };
}

function mountHook(state: StageState) {
  // The client the app keeps its stage state in, as router.tsx makes its own.
  shareStageState(client());
  client().setQueryData(["stage:getState"], state);
  return renderHook(() => useStageSettings());
}

/** Start the handler without awaiting it: it waits on the dialog. */
function start(hook: ReturnType<typeof mountHook>, id: string, surface: "display" | "console"): Promise<void> {
  let done!: Promise<void>;
  act(() => { done = hook.result.current.handlers.handleSetViewSurface(id, surface); });
  return done;
}

const dialog = () => screen.queryByRole("alertdialog");

/** The confirm, once it is open and says `says`. Waited for rather than assumed
 *  after a fixed number of ticks: on a slow CI runner the ask, a 409 and the
 *  re-ask take more turns than on a laptop. */
async function opened(says?: RegExp): Promise<HTMLElement> {
  return eventually(() => {
    const d = dialog();
    assert.ok(d, "no confirm opened");
    if (says) assert.match(d.textContent!, says);
    return d;
  });
}

beforeEach(resetClientCaches);

describe("making a view a control surface", () => {
  test("the dialog names the screens showing the view, and nothing is sent while it is open", async (t) => {
    const f = serve(t, seedState());
    const hook = mountHook(seedState());
    await settle();
    const done = start(hook, "wall-a", "console");
    await opened(/Make "Lobby loop" a control surface\?/);
    assert.match(dialog()!.textContent!, /Buttons will work on "Lobby TV" and "Hallway TV"/);
    assert.deepEqual(f.writes(), [], "a write went out before the operator answered");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    await done;
  });

  test("declining sends nothing", async (t) => {
    const f = serve(t, seedState());
    const hook = mountHook(seedState());
    await settle();
    const done = start(hook, "wall-a", "console");
    await opened();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    await done;
    assert.deepEqual(f.writes(), []);
  });

  test("confirming sends exactly one POST to the view's surface route, with the surface and the screens named", async (t) => {
    const f = serve(t, seedState());
    const hook = mountHook(seedState());
    await settle();
    const done = start(hook, "wall-a", "console");
    await opened();
    fireEvent.click(screen.getByRole("button", { name: "Make it a control surface" }));
    await settle();
    await done;
    assert.deepEqual(f.writes(), [
      { method: "POST", url: "/api/views/wall-a/surface", body: { surface: "console", screens: ["display-1", "display-2"] } },
    ]);
  });
});

describe("making a view a wall display", () => {
  test("names its screens as wall displays, and sends display", async (t) => {
    const f = serve(t, seedState());
    const hook = mountHook(seedState());
    await settle();
    const done = start(hook, "ctl-a", "display");
    await opened(/"Booth panel" becomes read-only/);
    fireEvent.click(screen.getByRole("button", { name: "Make it a wall view" }));
    await settle();
    await done;
    assert.deepEqual(f.writes(), [
      { method: "POST", url: "/api/views/ctl-a/surface", body: { surface: "display", screens: ["display-3"] } },
    ]);
  });
});

describe("a view no screen shows", () => {
  test("asks nothing, and sends that it asked about no screens", async (t) => {
    const state = seedState();
    state.outputs = state.outputs.filter((o) => o.viewId !== "wall-a");
    const f = serve(t, state);
    const hook = mountHook(state);
    await settle();
    const done = start(hook, "wall-a", "console");
    await settle();
    await done;
    assert.equal(dialog(), null, "a confirm opened with nothing to confirm");
    assert.deepEqual(f.writes(), [
      { method: "POST", url: "/api/views/wall-a/surface", body: { surface: "console", screens: [] } },
    ]);
  });
});

describe("the screens changed while the dialog was open", () => {
  test("a 409 asks again, naming the screens as the server has them, and sends those", async (t) => {
    const f = serve(t, seedState(), [
      {
        status: 409,
        body: {
          error: "The screens showing this view changed while you were deciding.",
          code: "screens-changed",
          screens: [
            { id: "display-1", name: "Lobby TV" },
            { id: "display-2", name: "Hallway TV" },
            { id: "display-5", name: "Spare" },
          ],
        },
      },
    ]);
    const hook = mountHook(seedState());
    await settle();
    const done = start(hook, "wall-a", "console");
    await opened();
    fireEvent.click(screen.getByRole("button", { name: "Make it a control surface" }));
    const again = await opened(/changed while you were deciding/).catch(() => null);
    assert.ok(again, "no second confirm after the 409");
    assert.match(again.textContent!, /Buttons will work on "Lobby TV", "Hallway TV", "Spare"/);
    fireEvent.click(screen.getByRole("button", { name: "Make it a control surface" }));
    await settle();
    await done;
    assert.deepEqual(f.writes().map((c) => c.body), [
      { surface: "console", screens: ["display-1", "display-2"] },
      { surface: "console", screens: ["display-1", "display-2", "display-5"] },
    ]);
  });
});
