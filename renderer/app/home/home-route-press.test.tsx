// Home's route wires a Button's tile to the Presses sheet: tapping an unset Button opens it, and
// the card menu's Presses… opens it too.
//
// Through the real HomeRoute over a stubbed server: home-grid.tsx hands a tile its way in only when
// the route gives the grid one, and nothing below the route can tell if that wiring is gone: a
// route that forgot it leaves a tile that reads "Choose what it presses" and does nothing.
//
// NOT unit-tested here: how the sheet looks. Driven in a browser.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network.js";
import { eventually, installRenderDom, mountInAct, resetClientCaches, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { buttonServer } from "../../test-fixtures/button-server.js";
import { idleReads, settingsHookReads } from "../../test-fixtures/idle-reads.js";
import { NoStream } from "../../test-fixtures/no-stream.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = NoStream;

const { render, screen, fireEvent, act } = await appProviders();
const React = await import("react");
const { RouterContextProvider, createRouter, createRootRoute, createMemoryHistory } = await import("@tanstack/react-router");
const { HomeRoute } = await import("./home-route.js");
const { DEFAULT_STAGE_STATE } = await import("../../main/test-render-ctx.js");

after(teardown);
afterEach(() => resetClientCaches());

const router = createRouter({ routeTree: createRootRoute({}), history: createMemoryHistory({ initialEntries: ["/"] }) });

const HOME = {
  id: "home",
  name: "Home",
  kind: "custom",
  createdAt: "2026-01-01T00:00:00.000Z",
  layoutRev: 1,
  layout: {
    version: 1,
    canvas: { width: 1920, height: 1080, background: null },
    objects: [{ id: "b1", x: 0, y: 0, w: 0.2, h: 0.2, z: 1, home: { size: "s", col: 1, row: 1 }, config: { type: "cue-button", cue: "", showDevice: true }, style: {} }],
  },
};

// The shared server answers the commands; the page's own state is on top of it.
fakeNetwork({
  ...buttonServer().routes,
  ...settingsHookReads(),
  ...idleReads("GET /api/pco/live"),
  "GET /api/state": () => ({ ...DEFAULT_STAGE_STATE, views: [HOME], onboardingDismissed: true }),
});

async function mountHome() {
  await mountInAct(render, React.createElement(RouterContextProvider as never, { router }, React.createElement(HomeRoute)));
  await act(async () => settle());
}

describe("Home's route and a Button tile", () => {
  test("tapping an unset Button opens the Presses sheet for it", async () => {
    await mountHome();
    const tile = await eventually(() => screen.getByText("Choose what it presses"));
    fireEvent.click(tile);
    await eventually(() => assert.ok(screen.getByText("What this tile presses")));
  });

  test("the card menu's Presses… opens it too", async () => {
    await mountHome();
    const tile = await eventually(() => screen.getByText("Choose what it presses"));
    fireEvent.contextMenu(tile.closest("[data-card-id]")!);
    fireEvent.click(await eventually(() => screen.getByRole("menuitem", { name: /Presses/ })));
    await eventually(() => assert.ok(screen.getByText("What this tile presses")));
  });
});
