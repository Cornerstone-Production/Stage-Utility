// Which surfaces get a tile's action, through the real renderer.
//
// The same Recording and Timer cards are drawn on a wall, where a press does
// nothing and a button would be a lie painted for an audience. Only Home, for an
// operator, draws them; Streaming never does.

import assert from "node:assert/strict";
import { after, afterEach, describe, mock, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();
const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { ObjectContent } = await import("../../main/layout-renderer.js");
const { makeRenderCtx } = await import("../../main/test-render-ctx.js");
const { HomeGridView } = await import("./home-grid.js");
const { CONFIRM_GIVE_UP_MS } = await import("./card-actions.js");

after(() => unmountAndTeardown(cleanup, teardown));

fakeNetwork({
  "GET /api/reaper/status": { connected: true, recording: false, recordPaused: false, playing: false, positionSeconds: null, positionString: null },
  "GET /api/obs/status": { connected: false, recording: false },
  "POST /api/cues/:name": { ok: true, detail: "" },
  // The Streaming card reads both platforms; neither is connected.
  "GET /api/resi/status": { connected: false, live: false, startedAt: null, detail: null },
  "GET /api/youtube/status": { connected: false, live: false, startedAt: null, detail: null, viewers: null, scheduledStartAt: null },
});
afterEach(cleanup);

const obj = (config: unknown, home?: unknown) =>
  ({ id: "c", x: 0, y: 0, w: 1, h: 1, z: 1, config, style: {}, ...(home ? { home } : {}) }) as never;

const live = { mode: "item", currentItemId: "i", label: "Hold Fast", lengthSec: 300, liveStartAt: new Date(0).toISOString(), targetAt: null, serverNow: new Date(0).toISOString(), currentItemTitle: "Hold Fast", nextItemTitle: "Message", serviceTimeId: null, serviceTimeStartsAt: null } as never;

/** `live`, parked on the trailing item past SERVICE END. */
const PARKED = { ...(live as object), currentItemId: "buffer", serviceEnded: true } as never;

describe("Recording", () => {
  test("Start is on the tile on Home, for an operator", async () => {
    render(React.createElement(ObjectContent, { o: obj({ type: "home-recording" }), ctx: makeRenderCtx({ home: true, interactive: true }) }));
    await settle();
    await eventually(() => assert.ok(screen.getByRole("button", { name: "Start" })));
  });

  test("a wall draws no button", async () => {
    render(React.createElement(ObjectContent, { o: obj({ type: "home-recording" }), ctx: makeRenderCtx({ home: false, interactive: false }) }));
    await settle();
    await settle();
    assert.ok(screen.queryByRole("button") === null);
  });

  test("a Home that is not interactive (the editor's preview) draws no button", async () => {
    render(React.createElement(ObjectContent, { o: obj({ type: "home-recording" }), ctx: makeRenderCtx({ home: true, interactive: false }) }));
    await settle();
    await settle();
    assert.ok(screen.queryByRole("button") === null);
  });
});

describe("Start, then Edit before the recorder answers", () => {
  const card = obj({ type: "home-recording" }, { size: "m", col: 1, row: 1 });
  const grid = (chrome?: () => null) =>
    React.createElement(HomeGridView, {
      layout: { version: 1, canvas: { width: 1920, height: 1080, background: null, fit: "responsive" }, objects: [card] },
      cards: [card],
      chrome,
      ctx: makeRenderCtx({ home: true, interactive: true }),
    } as never);

  test("the tile draws no button while Home is arranged, and still says it did not confirm", async () => {
    const view = render(grid());
    const start = await eventually(() => screen.getByRole("button", { name: "Start" }));
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      fireEvent.click(start);
      view.rerender(grid(() => null));
      assert.ok(screen.queryByRole("button") === null, "a control was drawn under the editor");
      act(() => mock.timers.tick(CONFIRM_GIVE_UP_MS));
      assert.match(screen.queryByRole("alert")?.textContent ?? "", /Reaper did not confirm/);
    } finally {
      mock.timers.reset();
    }
  });
});

describe("Streaming has no action, on purpose", () => {
  test("not even on Home", async () => {
    render(React.createElement(ObjectContent, { o: obj({ type: "home-streaming" }), ctx: makeRenderCtx({ home: true, interactive: true }) }));
    await settle();
    await settle();
    assert.ok(screen.queryByRole("button") === null);
  });
});

describe("the service Timer", () => {
  const timer = { type: "timer", source: "service", nextItem: true };

  test("carries Next, and Prev from medium up", async () => {
    render(React.createElement(ObjectContent, { o: obj(timer, { size: "xl", when: "live" }), ctx: makeRenderCtx({ home: true, interactive: true, pcoLive: live, now: 1000 }) }));
    assert.ok(screen.getByRole("button", { name: /Next/ }));
    assert.ok(screen.getByRole("button", { name: /Prev/ }));
  });

  test("a small tile carries Next alone", () => {
    render(React.createElement(ObjectContent, { o: obj(timer, { size: "s", when: "live" }), ctx: makeRenderCtx({ home: true, interactive: true, pcoLive: live, now: 1000 }) }));
    assert.ok(screen.getByRole("button", { name: /Next/ }));
    assert.ok(screen.queryByRole("button", { name: /Prev/ }) === null);
  });

  test("parked past SERVICE END, Prev and Next are still there to step back", () => {
    // The service has ended (live-service-gate.ts serviceRunning), but Live still
    // sits on the trailing item, and stepping back from it is a real press.
    render(React.createElement(ObjectContent, { o: obj(timer, { size: "xl", when: "live" }), ctx: makeRenderCtx({ home: true, interactive: true, pcoLive: PARKED, now: 1000 }) }));
    assert.ok(screen.getByRole("button", { name: /Prev/ }));
  });

  test("the layout's Live controls keep Reset pacing past SERVICE END", () => {
    render(React.createElement(ObjectContent, { o: obj({ type: "live-controls" }), ctx: makeRenderCtx({ interactive: true, pcoLive: PARKED, now: 1000 }) }));
    assert.ok(screen.getByRole("button", { name: /Reset pacing/ }));
  });

  test("with no service live there is nothing to step", () => {
    render(React.createElement(ObjectContent, { o: obj(timer, { size: "xl", when: "live" }), ctx: makeRenderCtx({ home: true, interactive: true, pcoLive: null }) }));
    assert.ok(screen.queryByRole("button") === null);
  });

  test("a wall draws no buttons, even for the retired live-status card that draws this Stat there", () => {
    // `home-live-status` is the one Timer that draws Home's Stat OFF Home; a
    // plain Timer on a wall is a readout and never reaches this branch.
    render(React.createElement(ObjectContent, { o: obj({ type: "home-live-status" }), ctx: makeRenderCtx({ home: false, interactive: false, pcoLive: live, now: 1000 }) }));
    assert.ok(screen.queryByRole("button") === null);
  });

  test("a Home that is not interactive (the editor's preview) draws no buttons", () => {
    render(React.createElement(ObjectContent, { o: obj(timer, { size: "xl", when: "live" }), ctx: makeRenderCtx({ home: true, interactive: false, pcoLive: live, now: 1000 }) }));
    assert.ok(screen.queryByRole("button") === null);
  });
});

describe("Screens is a plain tile wherever it draws", () => {
  const screens = { type: "home-screens" };
  async function mountScreens(home: boolean) {
    const { RouterContextProvider } = await import("@tanstack/react-router");
    const { routerAt } = await import("../../test-fixtures/router.js");
    render(
      React.createElement(RouterContextProvider, {
        router: routerAt("/", "/", "/screens"),
        children: React.createElement(ObjectContent, { o: obj(screens), ctx: makeRenderCtx({ home, interactive: true }) }),
      }),
    );
    await settle();
  }

  // A console wraps the card in pointer-events-none, so a link there could never
  // be pressed; the card does not draw one.
  test("on a console it draws no link", async () => {
    await mountScreens(false);
    assert.ok(screen.queryByRole("link") === null);
  });

  test("on Home it does not: the tile expands and the panel carries Open Screens", async () => {
    await mountScreens(true);
    assert.ok(screen.queryByRole("link") === null);
  });
});
