// A write's reply, read after a newer stage-state push, must not paint over it.
//
// The server pushes a change on stage:state-changed and then answers the write
// that made it, so on a fast LAN the push can be read first, and the reply's
// older document was then set over it. Every site that writes a StageState reply
// into the cache goes through lib/optimistic.ts installReply (applyReplyUnlessPushed
// underneath); one site per call shape is driven here, through the real hooks, the
// real api.ts, and the real stage-state store that writes a push into the cache.
//
// Sites NOT driven one by one: the rest are the same installReply call (the
// use-stage-settings handlers, set-sidebar, and the mic-slots page's sendState,
// whose latestViews bookkeeping is unchanged). The mic-slots page, whose state comes
// from the module store rather than this cache, is covered in mic-slots-page.test.tsx.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { renderHook, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { __resetReplayCacheForTests } = await import("../lib/api.js");
const { useStageSettings } = await import("./use-stage-settings.js");
const { shareStageState, __resetForTests: resetStageState } = await import("../main/use-stage-state.js");
const { setViewShowInSidebar } = await import("./set-view-show-in-sidebar.js");
const { saveBarSet } = await import("./set-bar-items.js");

type StageState = import("@main/types/stage").StageState;

after(() => unmountAndTeardown(cleanup, teardown));

const layout = { version: 1 as const, canvas: { width: 1920, height: 1080 }, objects: [] };
/** A state whose one view is named `name`: what a reply or a push is told apart by. */
const named = (name: string) => ({ views: [{ id: "v1", name, kind: "custom", surface: "display", layout }], outputs: [] }) as unknown as StageState;
const nameIn = (client: InstanceType<typeof QueryClient>) => client.getQueryData<StageState>(["stage:getState"])?.views[0]?.name;

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  resetStageState();
  __resetReplayCacheForTests();
  for (const c of clients.splice(0)) c.clear();
});

// Every write is held until a test releases it, then answered with what that test chose.
let held: Promise<void> = Promise.resolve();
let writeBody: unknown = {};
let writeStatus = 200;
const writeAnswer = async () => {
  await held;
  return reply(writeStatus, writeBody);
};
fakeNetwork({
  "GET /api/state": () => named("Before"),
  // What the settings hook reads on mount; none of it is under test, so each is empty.
  "GET /api/integrations/wireless/channels": [],
  "GET /api/layout-templates": [],
  "GET /api/presets": [],
  "GET /api/update/status": {
    isGitRepo: false, branch: null, tracks: [], version: "0.0.0", currentSha: null, currentDate: null, behind: 0,
    latestSha: null, latestDate: null, changelog: [], lastCheckedAt: null, phase: "idle", step: null, restartPending: false, lastResult: null,
  },
  "PATCH /api/views/:id": writeAnswer,
  "POST /api/bar-items": writeAnswer,
  "POST /api/views": writeAnswer,
  "POST /api/views/:id/duplicate": writeAnswer,
  "POST /api/outputs": writeAnswer,
});

/** Hold every write until `release`, then answer it with `body` and `status`. */
function holdWrites(body: unknown, status = 200) {
  let release = () => {};
  held = new Promise<void>((r) => (release = r));
  writeBody = body;
  writeStatus = status;
  return { release };
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: 0 } } });
  clients.push(client);
  shareStageState(client);
  client.setQueryData(["stage:getState"], named("Before"));
  const wrapper = ({ children }: { children: React.ReactNode }) => React.createElement(QueryClientProvider, { client }, children);
  const hook = renderHook(() => useStageSettings(), { wrapper });
  return { client, hook };
}

describe("a stage-state write's reply read after a newer push", () => {
  const sites: [string, (m: ReturnType<typeof mount>) => Promise<unknown>][] = [
    ["a handler writing through writeTo (rename)", (m) => m.hook.result.current.handlers.handleRenameView("v1", "Asked")],
    ["a handler writing the reply itself (set layout)", (m) => m.hook.result.current.handlers.handleSetViewLayout("v1", layout, 0)],
    ["an optimistic write (show in sidebar)", (m) => setViewShowInSidebar(m.client, "v1", false)],
    ["the bar's save", (m) => saveBarSet(m.client, "desktop", ["spacer"])],
  ];
  for (const [what, write] of sites) {
    test(`${what} does not paint over it`, async () => {
      const net = holdWrites(named("Replied"));
      try {
        const m = mount();
        await settle();
        await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
        let done!: Promise<unknown>;
        act(() => {
          done = write(m);
        });
        await settle();
        await act(async () => FakeEventSource.last!.push("stage:state-changed", named("Pushed")));
        await act(async () => net.release());
        await done;
        await settle();
        assert.equal(nameIn(m.client), "Pushed", "the reply's older state replaced the push");
      } finally {
        net.release();
      }
    });
  }

  test("a reply with no push in the window is installed", async () => {
    const net = holdWrites(named("Replied"));
    try {
      const m = mount();
      await settle();
      let done!: Promise<unknown>;
      act(() => {
        done = m.hook.result.current.handlers.handleRenameView("v1", "Asked");
      });
      await settle();
      await act(async () => net.release());
      await done;
      assert.equal(nameIn(m.client), "Replied");
    } finally {
      net.release();
    }
  });
});

describe("an optimistic write that is refused after a newer push", () => {
  // The rollback puts back what was on screen before the write. A push that arrived while it was
  // out replaced the optimistic value with the server's truth, so putting the old value back would
  // undo the push.
  for (const [what, pushed, name, showing] of [
    ["is rolled back when nothing newer arrived", false, "Before", undefined],
    ["leaves a push that arrived while it was out", true, "Pushed", undefined],
  ] as const) {
    test(`${what}`, async () => {
      const net = holdWrites({ error: "no" }, 500);
      try {
        const m = mount();
        await settle();
        let done!: Promise<unknown>;
        act(() => {
          done = setViewShowInSidebar(m.client, "v1", false);
        });
        await settle();
        if (pushed) await act(async () => FakeEventSource.last!.push("stage:state-changed", named("Pushed")));
        await act(async () => net.release());
        await done;
        await settle();
        const view = m.client.getQueryData<StageState>(["stage:getState"])!.views[0]!;
        assert.equal(view.name, name);
        assert.equal(view.showInSidebar, showing, "the optimistic value was left on screen");
      } finally {
        net.release();
      }
    });
  }
});

describe("an optimistic write that is refused after telemetry moved", () => {
  // slots:devices merges meters into the same entry several times a second while
  // the write is out. Putting the whole entry back would drop those readings until
  // the next one; only what the write changed goes back.
  test("puts back the field it changed and keeps the telemetry", async () => {
    const net = holdWrites({ error: "no" }, 500);
    try {
      const m = mount();
      const slot = { id: "slot-1", name: "Lead vocal", device: null };
      await settle(); // the store's first read is in, so it does not land over the slot below
      act(() => {
        m.client.setQueryData(["stage:getState"], { ...named("Before"), slotsByView: { v1: [slot] } });
      });
      await settle();
      let done!: Promise<unknown>;
      act(() => {
        done = setViewShowInSidebar(m.client, "v1", false);
      });
      await settle();
      await act(async () => FakeEventSource.last!.push("slots:devices", { "slot-1": { battery: 42 } }));
      await act(async () => net.release());
      await done;
      await settle();
      const state = m.client.getQueryData<StageState>(["stage:getState"])!;
      assert.equal(state.views[0]!.showInSidebar, undefined, "the refused change was left on screen");
      assert.equal((state.slotsByView.v1![0] as { device?: { battery?: number } }).device?.battery, 42, "the rollback dropped telemetry merged while the write was out");
    } finally {
      net.release();
    }
  });
});

describe("a write that makes a view or a screen, answered after a push that predates it", () => {
  // The id the handler returns is selected or opened at once. The push that skipped the reply does
  // not hold the new thing yet (its own push is still on the way: milliseconds on the stream, a poll
  // interval on ?transport=poll), and a selection the cache cannot resolve is reset to the first view.
  const made = (extra: object) => ({ views: [named("Before").views[0], { id: "v2", name: "New", kind: "custom", surface: "display", layout }], outputs: [{ id: "o1", name: "S", viewId: null }], ...extra }) as unknown as StageState;
  const sites: [string, object, (m: ReturnType<typeof mount>) => Promise<unknown>, (m: ReturnType<typeof mount>) => void][] = [
    ["views:add", made({}), (m) => m.hook.result.current.handlers.handleAddView("New", "custom"), (m) => assert.equal(m.hook.result.current.selectedViewId, "v2")],
    ["views:duplicate", made({ viewId: "v2" }), (m) => m.hook.result.current.handlers.handleDuplicateView("v1"), (m) => assert.equal(m.hook.result.current.selectedViewId, "v2")],
    ["outputs:add", made({ outputId: "o1" }), (m) => m.hook.result.current.handlers.handleCreateScreen({ name: "S" } as never), (m) => assert.ok(nameOutputs(m.client).includes("o1"), "the new screen is not in the cache")],
  ];
  const nameOutputs = (c: InstanceType<typeof QueryClient>) => (c.getQueryData<StageState>(["stage:getState"])?.outputs ?? []).map((o) => o.id);
  for (const [what, answer, write, check] of sites) {
    test(`${what}: what it made is in the cache and selected`, async () => {
      const net = holdWrites(answer);
      try {
        const m = mount();
        await settle();
        let done!: Promise<unknown>;
        act(() => {
          done = write(m);
        });
        await settle();
        await act(async () => FakeEventSource.last!.push("stage:state-changed", named("Pushed")));
        await act(async () => net.release());
        await done;
        await settle();
        const state = m.client.getQueryData<StageState>(["stage:getState"])!;
        assert.ok(state.views.some((v) => v.id === "v2") || what === "outputs:add", "the new view is not in the cache");
        check(m);
      } finally {
        net.release();
      }
    });
  }
});
