// Home's route wires a Button's tile to the Presses sheet: tapping an unset Button opens it, and
// the card menu's Presses… opens it too. And it hands a Resi card's menu the watched devices.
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
import { encoder } from "../../test-fixtures/resi-devices.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;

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
    objects: [{ id: "b1", x: 0, y: 0, w: 0.2, h: 0.2, z: 1, home: { size: "s", col: 1, row: 1 }, config: { type: "cue-button", cue: "", showDevice: true }, style: {} },
      { id: "r1", x: 0, y: 0, w: 0.2, h: 0.2, z: 1, home: { size: "s", col: 5, row: 1 }, config: { type: "home-streaming", platform: "resi" }, style: {} }],
  },
};

// The shared server answers the commands; the page's own state is on top of it.
const net = fakeNetwork({
  ...buttonServer().routes,
  ...settingsHookReads(),
  ...idleReads("GET /api/pco/live"),
  "GET /api/resi/status": { connected: true, live: false, startedAt: null, detail: null },
  "GET /api/youtube/status": { connected: false, live: false, startedAt: null, detail: null, viewers: null, scheduledStartAt: null },
  "GET /api/obs/status": { connected: false, recording: false },
  "GET /api/resi/devices": { rev: 1, connected: true, updatedAt: null, devices: [encoder()] },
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

test("a Resi card's menu lists the watched devices, which are read only while it is open", async () => {
  await mountHome();
  const tile = await eventually(() => screen.getByText("Off air"));
  assert.deepEqual(net.sent("GET /api/resi/devices"), []);
  fireEvent.contextMenu(tile.closest("[data-card-id]")!);
  fireEvent.click(await eventually(() => screen.getByRole("menuitem", { name: /Device/ })));
  await eventually(() => assert.ok(screen.getByText("Slate Encoder \u00b7 Larkspur Hall")));
});
