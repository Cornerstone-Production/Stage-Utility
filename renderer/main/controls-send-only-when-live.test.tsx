// A control sends when it is live and never when it is a picture: every layout
// object, on every surface that draws one.
//
// The layout editor, a preview, a read-only wall and Home while it is being
// arranged all draw the real controls. A cover over them stops a pointer and
// nothing else: Tab reached Previous, Next and a tile's Start underneath, and
// Enter sent them. So this presses the way a keyboard does, at the element, and
// reads what left the page.
//
// Each list is what sends when the surface IS live, found by drawing every type
// there is. A new control turns up in it by itself, and has then been pressed on
// the surfaces that must not send too.
//
// NOT tested here: focus order and what the overlays cover (jsdom has no layout; both
// were driven in a browser), and a control that is not a button or a field, or that
// opens in a menu or a panel outside its own box.

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { CAPABILITIES } from "@main/types/object-capabilities";
import { LAYOUT_OBJECT_TYPES } from "@main/types/layout-object-types";
import type { MessagesState } from "@main/types/messages";
import type { LayoutObject, LayoutObjectType, View } from "@main/types/views";
import { installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { manifest } from "../test-fixtures/button-server.js";
import { NoStream } from "../test-fixtures/no-stream.js";
import { routerAt } from "../test-fixtures/router.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = NoStream;

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { RouterContextProvider } = await import("@tanstack/react-router");
const { ConfirmHost, TooltipProvider } = await import("../components/ui/index.js");
const { EditorCanvas } = await import("../editor/layout-editor.js");
const { LiveControls } = await import("./live-controls.js");
const { ObjectContent } = await import("./layout-renderer.js");
const { HomeGridView } = await import("../app/home/home-grid.js");
const { defaultConfig } = await import("./layout-objects.js");
const { DEFAULT_STAGE_STATE, makeRenderCtx } = await import("./test-render-ctx.js");

after(() => unmountAndTeardown(cleanup, teardown));

/** A read these tests are not about: a card that could not read still draws its controls. */
const REFUSED = () => reply(503, { error: "not in this test" });
const net = fakeNetwork({
  "GET /api/home/snoozes": { rev: 0, snoozes: [] },
  "GET /api/obs/status": { connected: true, recording: false },
  "GET /api/reaper/status": { connected: true, recording: false },
  "GET /api/state": () => STATE,
  "GET /api/attendance/history?summary": REFUSED,
  "GET /api/displays/presence": REFUSED,
  "GET /api/integrations": REFUSED,
  "GET /api/integrations/wireless/chargers": REFUSED,
  "GET /api/integrations/wireless/statuses": REFUSED,
  "GET /api/pco/attachment?match": REFUSED,
  "GET /api/pco/live": REFUSED,
  "GET /api/pco/plan-items": REFUSED,
  "GET /api/prodcom/transcript": REFUSED,
  "GET /api/propresenter/status": REFUSED,
  "GET /api/pvp/status": REFUSED,
  "GET /api/resi/status": REFUSED,
  "GET /api/scores/status": REFUSED,
  "GET /api/service-timeline": REFUSED,
  "GET /api/service-timeline/current": REFUSED,
  "GET /api/servicecue/config": REFUSED,
  "GET /api/spl/metrics": REFUSED,
  "GET /api/video/state": REFUSED,
  "GET /api/youtube/status": REFUSED,
  // What a press sends. A write that is not here fails the test it was sent in.
  "POST /api/cues/:slug": {},
  "POST /api/home/snoozes": {},
  "POST /api/live/next": {},
  "POST /api/live/previous": {},
  "POST /api/messages": {},
  "POST /api/messages/:id/replies": {},
  "POST /api/notes": {},
  "POST /api/osc/send": {},
  "POST /api/rosstalk/send": {},
  "POST /api/service-timeline/current/reset-pacing": {},
});
/** Every write that left the page, as "METHOD /path": not which channels it listens to,
 *  nor its log lines, which are no command. */
const sent = () =>
  net.requests
    .filter((r) => r.method !== "GET" && !r.path.startsWith("/api/events/") && r.path !== "/api/log/client")
    .map((r) => `${r.method} ${r.url}`);
beforeEach(() => { net.requests.length = 0; });
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

const view = (id: string, kind: View["kind"]): View => ({ id, name: id, kind, createdAt: "2026-01-01T00:00:00.000Z" });

/** A custom view with a control on it, and another view inside it. */
const HOLDER = {
  ...view("holder", "custom"),
  layout: {
    version: 1,
    canvas: { width: 1920, height: 1080, background: null },
    objects: [
      { id: "h1", x: 0, y: 0, w: 1, h: 0.5, z: 1, style: {}, config: { type: "live-controls" } },
      { id: "h2", x: 0, y: 0.5, w: 1, h: 0.5, z: 2, style: {}, config: { type: "view-embed", viewId: "dash" } },
    ],
  },
} as unknown as View;

const STATE = {
  ...DEFAULT_STAGE_STATE,
  pcoConfigured: true,
  views: [view("home", "custom"), view("dash", "dashboard"), view("stage", "stage"), HOLDER],
  outputs: [{ id: "out-1", name: "Stage left", viewId: "stage" }],
  // The object under test is always "o1".
  notesByObject: { o1: { text: "", items: [{ id: "row", text: "Batteries", done: false }] } },
} as unknown as StageState;

const MESSAGES: MessagesState = {
  rev: 1,
  serverNow: 0,
  groups: [{ id: "band", name: "Band" }],
  quickMessages: ["Wrap up"],
  quickReplies: ["Got it"],
  messages: [
    { id: "0123456789abcdef", at: 0, to: ["band"], text: "Two minutes", alert: false, alertUntil: null, clearedAt: null, from: "Booth", replies: [] },
  ],
  alerts: [],
};

const LIVE = {
  mode: "item", currentItemId: "i", label: "Song", lengthSec: 300, liveStartAt: new Date(0).toISOString(), targetAt: null,
  serverNow: new Date(0).toISOString(), currentItemTitle: "Song", nextItemTitle: "Message", serviceTimeId: null, serviceTimeStartsAt: null,
};

/** What a type needs set before a press could send anything. The rest draw as they are added. */
const SET_UP: Partial<Record<LayoutObjectType, object>> = {
  "cue-button": { cue: "stage_reset" },
  messages: { groups: ["band"] },
  "osc-button": { targetId: "desk", address: "/go" },
  "rosstalk-button": { targetId: "switcher", commandId: "cut" },
  "screen-embed": { outputId: "out-1" },
  "view-embed": { viewId: "holder" },
};

const objectOf = (type: LayoutObjectType) =>
  ({
    id: "o1", x: 0, y: 0, w: 0.5, h: 0.5, z: 1, style: {},
    home: { size: "xl", col: 1, row: 1 },
    config: { ...defaultConfig(type), ...SET_UP[type] },
  }) as unknown as LayoutObject;

const ctxFor = (surface: { home: boolean; interactive: boolean }) =>
  makeRenderCtx({
    ...surface,
    state: STATE,
    pcoLive: LIVE as never,
    now: 1000,
    cues: manifest(),
    messages: MESSAGES,
    onlineOutputIds: [],
  });

const inApp = (child: React.ReactElement) =>
  React.createElement(RouterContextProvider, {
    router: routerAt("/", "/", "/screens", "/plan", "/history/manage", "/mic-slots", "/settings/integrations", "/patch"),
    children: React.createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) },
      React.createElement(TooltipProvider, null, child),
    ),
  });

const onLayout = (type: LayoutObjectType, interactive: boolean) =>
  inApp(React.createElement(ObjectContent, { o: objectOf(type), ctx: ctxFor({ home: false, interactive }) }));

const onHome = (type: LayoutObjectType, arranging: boolean) => {
  const card = objectOf(type);
  return inApp(
    React.createElement(HomeGridView, {
      layout: { version: 1, canvas: { width: 1920, height: 1080, background: null, fit: "responsive" }, objects: [card] },
      cards: [card],
      chrome: arranging ? () => null : undefined,
      ctx: ctxFor({ home: true, interactive: true }),
    } as never),
  );
};

/** The layout editor's own canvas, over a context that would let everything send. */
const inEditor = (type: LayoutObjectType) =>
  inApp(
    React.createElement(EditorCanvas as never, {
      canvas: { width: 1920, height: 1080, background: null },
      objects: [objectOf(type)],
      selectedId: null,
      selectedIds: new Set<string>(),
      gridOn: false,
      alignOn: false,
      locked: false,
      ctx: ctxFor({ home: false, interactive: true }),
      ndiSource: null,
      onSelect: () => {},
      onMarqueeSelect: () => {},
      onGeom: () => {},
      onGeomMany: () => {},
      onCommitStart: () => {},
      onReparent: () => {},
    }),
  );

/** Type in every field and press every control, in order, at the element. */
async function pressEverything(root: HTMLElement) {
  const seen = new Set<Element>();
  for (;;) {
    const next = [...root.querySelectorAll<HTMLElement>("button, input, textarea, select")].find((el) => !seen.has(el));
    if (!next) return;
    seen.add(next);
    await act(async () => {
      if (next instanceof window.HTMLTextAreaElement) fireEvent.change(next, { target: { value: "Typed" } });
      else fireEvent.click(next);
      await settle();
    });
  }
}

/** The types, of every one there is, whose controls sent something. */
async function sendersAmong(draw: (type: LayoutObjectType) => React.ReactElement, look: (drawn: HTMLElement) => void = () => {}): Promise<LayoutObjectType[]> {
  const senders: LayoutObjectType[] = [];
  for (const type of LAYOUT_OBJECT_TYPES) {
    net.requests.length = 0;
    const { container, unmount } = render(draw(type));
    await act(async () => settle());
    look(container);
    await pressEverything(container);
    // Leaving flushes what a field was still waiting to save.
    await act(async () => unmount());
    if (sent().length > 0) senders.push(type);
  }
  return senders;
}

/** An embed sends what the view inside it sends: here a stage display, and a custom
 *  view with controls of its own and a dashboard in it. */
const EMBEDS: LayoutObjectType[] = ["screen-embed", "view-embed"];

describe("every layout object", () => {
  test("on a control surface, the ones that send are the ones declared to", async () => {
    const declared = LAYOUT_OBJECT_TYPES.filter((t) => CAPABILITIES[t].some((c) => c === "control" || c === "editable"));
    assert.deepEqual(await sendersAmong((t) => onLayout(t, true)), [...declared, ...EMBEDS].sort());
  });

  test("in a preview and on a read-only wall, none sends", async () => {
    assert.deepEqual(await sendersAmong((t) => onLayout(t, false)), []);
  });

  test("on the layout editor's canvas, none sends", async (t) => {
    // jsdom lays nothing out, and the canvas draws nothing until it has a size.
    t.mock.method(Element.prototype, "getBoundingClientRect", () => ({ width: 1200, height: 700, top: 0, left: 0, right: 1200, bottom: 700, x: 0, y: 0 }));
    let drew = 0;
    const senders = await sendersAmong((type) => inEditor(type), (c) => (drew += c.querySelectorAll('button[aria-label="Next timer item"]').length));
    // Live controls, a stage display in a tile, and the custom view's two.
    assert.equal(drew, 4, "the canvas did not draw the controls this presses");
    assert.deepEqual(senders, []);
  });
});

describe("every card on Home", () => {
  test("in use, these send", async () => {
    assert.deepEqual(await sendersAmong((t) => onHome(t, false)), [
      "checklist",
      "cue-button",
      "home-attention",
      "home-live-status",
      "home-recording",
      "home-recording-obs",
      "home-recording-reaper",
      "live-controls",
      "message-composer",
      "messages",
      "notes",
      "osc-button",
      "rosstalk-button",
      "screen-embed",
      "timer",
      "view-embed",
    ]);
  });

  test("while the page is being arranged, none sends", async () => {
    assert.deepEqual(await sendersAmong((t) => onHome(t, true)), []);
  });

  test("a message written before Arrange was pressed is not sent from under the editor", async () => {
    const { container, rerender } = render(onHome("message-composer", false));
    const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name)!;
    fireEvent.click(button("Band"));
    fireEvent.click(button("Wrap up"));
    rerender(onHome("message-composer", true));
    fireEvent.click(button("Send"));
    await act(async () => settle());
    assert.deepEqual(sent(), []);
    rerender(onHome("message-composer", false));
    fireEvent.click(button("Send"));
    await act(async () => settle());
    assert.deepEqual(sent(), ["POST /api/messages"], "the message is still there to send once arranging is done");
  });
});

describe("Reset pacing, which asks first", () => {
  const draw = (interactive: boolean) =>
    React.createElement(React.Fragment, null, React.createElement(LiveControls, { live: true, interactive }), React.createElement(ConfirmHost));
  const reset = () => screen.getByRole("button", { name: "Reset pacing", hidden: true });
  const answer = async () => {
    const dialog = await screen.findByRole("alertdialog");
    await act(async () => {
      fireEvent.click([...dialog.querySelectorAll("button")].find((b) => b.textContent === "Reset pacing")!);
      await settle();
    });
  };

  test("sends once it is confirmed", async () => {
    render(draw(true));
    fireEvent.click(reset());
    await answer();
    assert.deepEqual(sent(), ["POST /api/service-timeline/current/reset-pacing"]);
  });

  test("does not ask where controls are not live", async () => {
    render(draw(false));
    fireEvent.click(reset());
    await act(async () => settle());
    assert.ok(screen.queryByRole("alertdialog") === null);
  });

  test("does not send when they stopped being live while it asked", async () => {
    const { rerender } = render(draw(true));
    fireEvent.click(reset());
    await screen.findByRole("alertdialog");
    rerender(draw(false));
    await answer();
    assert.deepEqual(sent(), []);
  });
});
