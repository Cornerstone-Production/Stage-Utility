// Home's card list through the real HomeRoute and a stubbed server: two cards stored
// under one id stay two cards.
//
// NOT unit-tested here: how the editor looks while a save is out. Driven in a browser.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown, mountInAct } from "../../test-dom.js";
import { NoStream } from "../../test-fixtures/no-stream.js";
import { serve } from "../../test-fixtures/button-server.js";
import { reply } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = NoStream;

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { RouterContextProvider, createRouter, createRootRoute, createMemoryHistory } = await import("@tanstack/react-router");
const { TooltipProvider } = await import("../../components/ui/index.js");
const { HomeRoute } = await import("./home-route.js");
const { PageActionsProvider, PageActionsSlot } = await import("../page-actions.js");
const { DEFAULT_STAGE_STATE } = await import("../../main/test-render-ctx.js");
const { __resetForTests: resetStageState } = await import("../../main/use-stage-state.js");
const { __resetReplayCacheForTests: resetReplayCache } = await import("../../lib/api.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => {
  cleanup();
  resetStageState();
  resetReplayCache();
});

const router = createRouter({ routeTree: createRootRoute({}), history: createMemoryHistory({ initialEntries: ["/"] }) });

type Obj = { id: string; [k: string]: unknown };

const button = (id: string, col: number): Obj => ({
  id, x: 0, y: 0, w: 0.2, h: 0.2, z: 1, home: { size: "s", col, row: 1 }, config: { type: "cue-button", cue: "", showDevice: true }, style: {},
});

const homeView = (objects: Obj[], layoutRev: number) => ({
  id: "home",
  name: "Home",
  kind: "custom",
  createdAt: "2026-01-01T00:00:00.000Z",
  layoutRev,
  layout: { version: 1, canvas: { width: 1920, height: 1080, background: null }, objects },
});

/** A server holding Home, that stores each layout PATCHed to it. */
async function mountHome(objects: Obj[]) {
  let stored = homeView(objects, 1);
  const saves: Obj[][] = [];
  const state = () => ({ ...DEFAULT_STAGE_STATE, views: [stored], onboardingDismissed: true });
  const server = serve({
    extra: (url, init) => {
      if (url.endsWith("/api/state")) return reply(200, state());
      if (url.endsWith("/api/views/home") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { layout: { objects: Obj[] } };
        saves.push(body.layout.objects);
        stored = homeView(body.layout.objects, stored.layoutRev + 1);
        return reply(200, state());
      }
      return undefined;
    },
  });
  // logToServer writes the same line to the console; the fixture keeps its /log posts to itself.
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void warned.push(a.map(String).join(" "));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  await mountInAct(render,
    React.createElement(
      RouterContextProvider as never,
      { router },
      React.createElement(QueryClientProvider, { client: qc }, React.createElement(TooltipProvider, null, React.createElement(PageActionsProvider, null, React.createElement(PageActionsSlot), React.createElement(HomeRoute)))),
    ),
  );
  await act(async () => settle());
  return {
    saves,
    warned,
    restore: () => {
      console.warn = warn;
      server.restore();
    },
  };
}

const removeButtons = () => screen.queryAllByRole("button", { name: /^Remove / });

test("two cards stored under one id are two cards: Remove on one keeps the other", async () => {
  const home = await mountHome([button("dup", 1), button("dup", 2)]);
  try {
    await eventually(() => assert.ok(screen.queryByRole("button", { name: "Edit widgets" }), "Home did not load"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Edit widgets" })));
    await eventually(() => assert.equal(removeButtons().length, 2, "both cards must be drawn"));
    await act(async () => fireEvent.click(removeButtons()[0]!));
    await eventually(() => assert.equal(home.saves.length, 1, "the remove was not saved"));
    assert.deepEqual(home.saves[0]!.map((o) => o.id), ["dup-2"], "Remove on one card removed both");
    assert.equal(home.warned.filter((l) => /^\[home\] .*repeats 1 card id/.test(l)).length, 1, `expected one [home] line, got ${JSON.stringify(home.warned)}`);
  } finally {
    home.restore();
  }
});
