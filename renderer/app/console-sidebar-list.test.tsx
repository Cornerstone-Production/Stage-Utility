// A console can be kept out of the sidebar and still be a page.
//
// `showInSidebar` is about the LIST, and one helper once answered two questions:
// "which consoles does the rail list" and "which URLs are console pages". Making
// it answer only the first would have meant a hidden console opened at
// /consoles/<id> with no title, the shell's gutter, and its chrome flag ignored —
// so the two are asserted separately here:
//
//   sidebarConsoleList    the rail's list: shown consoles only
//   consoleViewList       every console: pages, titles, full-bleed, chrome
//
// Both halves are run, and so is the real Rail against a hidden console, because
// a helper that filters correctly proves nothing if the rail reads the other one.
//
// The switch is optimistic: the Screens page and the rail read one state, kept in
// the operator app's query cache, so the row leaves the rail the moment it is
// flipped and comes back if the server refuses. The rail tests share the store with
// the test's own client; that the app shares it with its own (router.tsx) is the last test.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test, type TestContext } from "node:test";

import { fakeNetwork, reply, type Route } from "@main/services/fixtures/fake-network";
import { eventually, installDom, resetClientCaches } from "../test-dom.js";
import type { View } from "../../main/types/views.js";
import { idleReads } from "../test-fixtures/idle-reads.js";

const teardown = installDom(undefined, { intersectionObserver: true, matchMedia: true });

/** api.ts opens an SSE stream on first use; nothing here pushes on it. */
class FakeEventSource {
  readyState = 1;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const {
  consoleHidesChrome, consolePages, consoleViewList, isConsolePath, isFullBleedPath, resolvePage, sidebarConsoleList,
} = await import("./active-page.js");
const { appProviders } = await import("../test-fixtures/app-providers.js");
const { client, render, act } = await appProviders();
const React = (await import("react")).default;
const { createRootRoute, createRouter, createMemoryHistory, RouterProvider } = await import("@tanstack/react-router");
const { Rail } = await import("./rail.js");
const { reloadStageState, shareStageState, STAGE_STATE_KEY } = await import("../main/use-stage-state.js");
const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");
const { setViewShowInSidebar } = await import("./set-view-show-in-sidebar.js");

afterEach(resetClientCaches);
after(teardown);

/** Invented, as everything in this repo's fixtures is. */
const SHOWN = { id: "view-booth", name: "Booth", kind: "custom", surface: "console", createdAt: "2026-01-01T00:00:00.000Z" };
const HIDDEN = {
  id: "view-stage-left", name: "Stage left controls", kind: "custom", surface: "console", showInSidebar: false, hideChrome: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};
const EXPLICIT = { id: "view-monitor", name: "Monitor World", kind: "custom", surface: "console", showInSidebar: true, createdAt: "2026-01-01T00:00:00.000Z" };
const WALL = { id: "view-lobby", name: "Lobby", kind: "slots", surface: "display", showInSidebar: false, createdAt: "2026-01-01T00:00:00.000Z" };
const HOME = { id: "home", name: "Home", kind: "custom", surface: "console", createdAt: "2026-01-01T00:00:00.000Z" };
const VIEWS = [HOME, SHOWN, HIDDEN, EXPLICIT, WALL] as unknown as View[];

const ids = (vs: View[]) => vs.map((v) => v.id);

describe("which consoles the sidebar lists", () => {
  test("a console with the field absent is listed, so every existing console stays", () => {
    assert.ok(ids(sidebarConsoleList(VIEWS)).includes("view-booth"), "an existing console fell out of the sidebar");
  });

  test("an explicit true is listed, and false is not", () => {
    assert.deepEqual(ids(sidebarConsoleList(VIEWS)), ["view-booth", "view-monitor"]);
  });

  test("turning it back on lists it again", () => {
    const back = VIEWS.map((v) => (v.id === HIDDEN.id ? { ...v, showInSidebar: true } : v));
    assert.ok(ids(sidebarConsoleList(back)).includes(HIDDEN.id));
  });

  test("a display View is never listed, whatever its flag says", () => {
    assert.ok(!ids(sidebarConsoleList(VIEWS)).includes(WALL.id));
  });
});

describe("a hidden console is still a page", () => {
  test("it stays in the full console list", () => {
    assert.deepEqual(ids(consoleViewList(VIEWS)), ["view-booth", "view-stage-left", "view-monitor"]);
  });

  test("its URL resolves and the shell titles it with its name", () => {
    const active = resolvePage(`/consoles/${HIDDEN.id}`, consolePages(VIEWS));
    assert.equal(active?.page.label, "Stage left controls", "a hidden console opens with no title");
    assert.equal(active?.exact, true);
  });

  test("the shell still knows it is a console: full-bleed, and its own chrome setting", () => {
    assert.equal(isConsolePath(`/consoles/${HIDDEN.id}`, VIEWS), true);
    assert.equal(isFullBleedPath(`/consoles/${HIDDEN.id}`, VIEWS), true);
    assert.equal(consoleHidesChrome(`/consoles/${HIDDEN.id}`, VIEWS), true, "a hidden console lost its chrome setting");
  });

  test("an unknown console id still resolves to nothing", () => {
    assert.equal(resolvePage("/consoles/view-nope", consolePages(VIEWS)), null);
  });
});

describe("the real rail", () => {
  const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

  /** The rail's name for the app, which it takes from the state it has read: the
   *  one thing on screen that says the views have arrived, even when no console
   *  is drawn, which is what the hidden-console case is asserting. */
  const STATE_ARRIVED = "Rail test app";

  /** The state as the server sends it, holding `views`. */
  const stateOf = (views: unknown[]) => ({ ...DEFAULT_STAGE_STATE, views, outputs: [], appName: STATE_ARRIVED });

  async function renderRailAt(t: TestContext, views: unknown[], url: string, write?: Route): Promise<{ container: HTMLElement }> {
    fakeNetwork(
      {
        "GET /api/state": () => stateOf(views),
        // What the rail reads beside the state; none of it is under test, so each is idle.
        ...idleReads("GET /api/security/host-names", "GET /api/update/status"),
        "GET /api/devices": { scanning: false, bound: [], seen: [], health: [], updates: [], updatesListeningFor: null, matches: {} },
        ...(write ? { "PATCH /api/views/:id": write } : {}),
      },
      t,
    );
    // The stage state lives in the client, as router.tsx makes it so for the app.
    shareStageState(client());
    const rootRoute = createRootRoute({
      component: () => React.createElement(Rail, { onToggleCollapsed() {}, dragging: false, onStartResize() {}, onResetWidth() {} }),
    });
    const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: [url] }) });
    const { container } = render(React.createElement(RouterProvider, { router }));
    await eventually(() => assert.ok(text(container).includes(STATE_ARRIVED), "the rail never read the state"));
    return { container };
  }

  test("lists a shown console and leaves a hidden one out", async (t) => {
    const { container: c } = await renderRailAt(t, VIEWS, "/");
    const rail = text(c);
    assert.ok(rail.includes("Consoles"), `the Consoles group is missing: ${rail.slice(0, 200)}`);
    assert.ok(rail.includes("Booth"), "a console with the field absent is not in the rail");
    assert.ok(rail.includes("Monitor World"), "a console with the field true is not in the rail");
    assert.ok(!rail.includes("Stage left controls"), "a hidden console is in the rail");
  });

  test("the Consoles group goes away when every console is hidden", async (t) => {
    const { container: c } = await renderRailAt(t, [HIDDEN], "/");
    assert.ok(!text(c).includes("Consoles"), "an empty Consoles group is drawn");
  });

  for (const [what, status, after] of [
    ["a switch that saves takes the console out at once, before the server answers", 200, false],
    ["a switch the server refuses puts the console back", 500, true],
  ] as const) {
    test(what, async (t) => {
      let answer!: () => void;
      const held = new Promise<void>((r) => (answer = r));
      const { container } = await renderRailAt(t, VIEWS, "/", async () => {
        await held;
        return status === 200 ? stateOf(VIEWS.map((v) => (v.id === SHOWN.id ? { ...v, showInSidebar: false } : v))) : reply(status, { error: "no" });
      });
      try {
        let saved!: Promise<boolean>;
        await act(async () => {
          saved = setViewShowInSidebar(client(), SHOWN.id, false);
        });
        assert.ok(!text(container).includes("Booth"), "the rail still lists the console while its write is out");
        await act(async () => {
          answer();
          await saved;
        });
        assert.equal(text(container).includes("Booth"), after, after ? "a refused switch left the console out of the rail" : "the saved switch put the console back");
      } finally {
        answer();
      }
    });
  }
});

test("the app keeps the stage state in its own query cache, where an optimistic switch writes it", async (t) => {
  fakeNetwork({ "GET /api/state": () => ({ ...DEFAULT_STAGE_STATE, views: VIEWS }) }, t);
  const { queryClient } = await import("./router.js");
  // Emptied at the end: a client that still holds an entry keeps the file open.
  t.after(() => queryClient.clear());
  await reloadStageState();
  assert.equal(queryClient.getQueryData(STAGE_STATE_KEY) !== undefined, true, "the store keeps its state somewhere the app's switches do not write");
});
