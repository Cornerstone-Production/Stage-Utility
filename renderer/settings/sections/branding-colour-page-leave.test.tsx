// The icon dialog's custom colours, and the tab closing inside their pause.
//
// A colour is written 350 ms after the wheel stops, and when the dialog closes. Closing
// or reloading the tab runs no unmount, so api.ts flushes what is pending on pagehide as
// a keepalive request (see notes-object.test.tsx). A keepalive body is capped at 64 KiB,
// and the icon is five PNGs, so:
//
//  - the TAB colour is drawn by the browser from the stored art and has nothing to do
//    with the PNGs, so it is sent alone ({iconTabBackground}), a few bytes, and lands;
//  - the HOME-SCREEN colour is baked into four PNGs the browser draws first (a canvas
//    that decodes the art), which cannot finish as the page goes. Only the colour is sent
//    ({iconBackground}); Branding redraws the images when it next opens and sees they do
//    not match it (branding-section.test.tsx).
//
// What is asserted is the request that left. NOT covered here: that a browser really
// sends a keepalive request after the page is gone (jsdom has no page lifecycle); that was
// driven in Chrome against a real server over plain HTTP.

import assert from "node:assert/strict";
import { after, afterEach, before, mock, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";

const teardown = installRenderDom();
const { render, screen, cleanup, fireEvent, act, within } = await import("@testing-library/react");
const React = (await import("react")).default;
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");
const { BrandingSection } = await import("./branding-section.js");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { setBranding } = await import("../../app/set-branding.js");
const { toast } = await import("../../components/ui/toast.js");

const g = globalThis as unknown as Record<string, unknown>;
const realEventSource = g.EventSource;
before(() => {
  g.EventSource = class {
    static readonly CLOSED = 2;
    readyState = 1;
    addEventListener() {}
    removeEventListener() {}
    close() {}
  };
});
after(async () => {
  g.EventSource = realEventSource;
  await unmountAndTeardown(cleanup, teardown);
});

/** `Image` and a 2D canvas that always succeed, for the redraw the home-screen colour makes. */
function fakeCanvas(): () => void {
  const saved = { Image: g.Image };
  const proto = window.HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
  const was = { getContext: proto.getContext, toDataURL: proto.toDataURL };
  g.Image = class {
    naturalWidth = 512;
    naturalHeight = 512;
    onload: (() => void) | null = null;
    set src(_: string) {
      queueMicrotask(() => this.onload?.());
    }
  };
  proto.getContext = () => ({ fillRect() {}, drawImage() {} });
  proto.toDataURL = () => "data:image/png;base64,AAAA";
  return () => {
    g.Image = saved.Image;
    proto.getContext = was.getContext;
    proto.toDataURL = was.toDataURL;
  };
}
let restoreCanvas = () => {};

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
afterEach(async () => {
  cleanup();
  mock.restoreAll();
  restoreCanvas();
  globalThis.fetch = realFetch;
  AbortSignal.timeout = realTimeout;
  // The page "came back", so one test's tab close does not make the next test's writes keepalive.
  window.dispatchEvent(new window.Event("pageshow"));
  await settle();
});

const BASE = {
  appName: "Stage Utility",
  accentColor: null,
  appLogo: null,
  appLogoMonochrome: true,
  emptySlotLogo: null,
  defaultAvatar: null,
  appIcon192: "/branding-images/aaaaaaaaaaaaaaaa.png",
  appIconMaskable: "/branding-images/bbbbbbbbbbbbbbbb.png",
  appIconArt: "/branding-images/cccccccccccccccc.png",
  appIconBackground: "#000000",
  appIconDrawnBackground: "#000000",
  appIconTabBackground: "none",
  showQr: true,
};

interface Sent {
  url: string;
  method: string | undefined;
  keepalive: boolean | undefined;
  body: unknown;
}

/** Every request the page sent; the answer to a branding write is the state it sent. */
function network(opts: { hold?: Promise<void> } = {}) {
  const sent: Sent[] = [];
  restoreCanvas = fakeCanvas();
  AbortSignal.timeout = () => new AbortController().signal;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url, method: init?.method, keepalive: init?.keepalive, body });
    if (url.includes("/api/branding/source")) {
      await opts.hold;
      return { ok: true, status: 200, json: async () => ({ original: null, crop: { scale: 1, x: 0, y: 0 }, art: BASE.appIconArt }) };
    }
    return { ok: true, status: 200, statusText: "OK", json: async () => ({ ...BASE, ...(body ?? {}) }), text: async () => "{}" };
  }) as unknown as typeof fetch;
  return {
    sent,
    brandingWrites: () => sent.filter((s) => s.url === "/api/branding" && s.method === "POST"),
    logs: () => sent.filter((s) => s.url.includes("/api/log/client")).map((s) => s.body as { tag: string; message: string }),
  };
}

const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const press = async (el: Element) => {
  await act(async () => {
    fireEvent.click(el);
    await settle();
  });
};
/** What the browser fires on a tab close, a reload or a navigation away. */
const pagehide = () => act(() => { window.dispatchEvent(new window.Event("pagehide")); });

/** The dialog open, with the named row's custom colour panel open. */
async function openCustom(row: "Tab background" | "Home-screen background", state: Record<string, unknown> = BASE) {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  // The page's own writer: set-branding.ts is what the real handler calls.
  const handlers = {
    handleSetBranding: (p: Record<string, unknown>, quiet?: boolean) => setBranding(client, p as never, quiet),
    handleShowQrChange: () => {},
  };
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(TooltipProvider, null, React.createElement(BrandingSection, { stageState: state, handlers } as never)),
    ),
  );
  await press(screen.getByRole("button", { name: /Tab and home-screen icon/ }));
  const d = within(await screen.findByRole("dialog", { name: "Tab and home-screen icon" }));
  await press(d.getByRole("button", { name: `${row}, custom colour` }));
  return d;
}
const type = (row: string, value: string) =>
  act(async () => {
    fireEvent.change(screen.getByLabelText(`${row}, custom colour value`), { target: { value } });
  });

test("a tab colour pending when the tab closes is sent alone, as a keepalive request", async () => {
  const net = network();
  await openCustom("Tab background");
  await type("Tab background", "#123456");
  assert.equal(net.brandingWrites().length, 0, "written before the pause was over");
  await pagehide();
  await wait(20);
  const writes = net.brandingWrites();
  assert.equal(writes.length, 1, "the tab colour picked just before the tab closed was not sent");
  assert.equal(writes[0]!.keepalive, true, "not a keepalive request: an ordinary one is cancelled with the page");
  assert.deepEqual(writes[0]!.body, { iconTabBackground: "#123456" }, "the request carried more than the colour");
  assert.deepEqual(net.logs().filter((l) => /keepalive/.test(l.message)), [], "a body over the keepalive limit was sent");
  cleanup();
  await wait(500);
  assert.equal(net.brandingWrites().length, 1, "the timer or the unmount sent it a second time");
});

test("a tab colour picked from a swatch is the same small write, with no icon redrawn", async () => {
  const net = network();
  const d = await openCustom("Tab background");
  await press(d.getByRole("button", { name: "Tab background black" }));
  await wait(20);
  assert.deepEqual(net.brandingWrites().map((w) => w.body), [{ iconTabBackground: "#000000" }]);
});

test("a tab colour pending while an icon is being drawn still leaves with the page", async () => {
  let release: () => void = () => {};
  const hold = new Promise<void>((r) => (release = r));
  const net = network({ hold });
  const d = await openCustom("Tab background");
  // A home-screen swatch starts a redraw, which waits on the held source read.
  await press(d.getByRole("button", { name: "Home-screen background white" }));
  await type("Tab background", "#123456");
  await pagehide();
  await wait(20);
  assert.deepEqual(net.brandingWrites().map((w) => w.body), [{ iconTabBackground: "#123456" }], "the tab colour waited behind the redraw and never left");
  assert.equal(net.brandingWrites()[0]!.keepalive, true);
  release();
  await wait(20);
});

test("a home-screen colour pending when the tab closes is sent alone, as a keepalive request", async () => {
  const net = network();
  await openCustom("Home-screen background");
  await type("Home-screen background", "#123456");
  assert.equal(net.brandingWrites().length, 0, "written before the pause was over");
  await pagehide();
  await wait(20);
  const writes = net.brandingWrites();
  assert.equal(writes.length, 1, "the home-screen colour picked just before the tab closed was not sent");
  assert.equal(writes[0]!.keepalive, true, "not a keepalive request: an ordinary one is cancelled with the page");
  assert.deepEqual(writes[0]!.body, { iconBackground: "#123456" }, "the request carried more than the colour: an icon redraw cannot leave with the page");
  assert.deepEqual(net.logs().filter((l) => /keepalive|not saved/.test(l.message)), [], "a body over the keepalive limit was sent, or the colour was logged as lost");
  cleanup();
  await wait(500);
  assert.equal(net.brandingWrites().length, 1, "the timer or the unmount sent it a second time");
});

// The redraw Branding makes on opening is not something the operator did, so it says nothing;
// a save they made does.
test("the redraw on opening Branding shows no toast, and a swatch the operator picks still does", async () => {
  const net = network();
  const success = mock.method(toast, "success", () => "");
  const d = await openCustom("Home-screen background", { ...BASE, appIconBackground: "#123456" });
  await wait(50);
  assert.equal(net.brandingWrites().filter((w) => (w.body as { icon?: unknown }).icon).length, 1, "the icons were not redrawn on open");
  assert.deepEqual(success.mock.calls.map((c) => c.arguments[0]), [], "the open-redraw toasted");
  await press(d.getByRole("button", { name: "Home-screen background white" }));
  await wait(50);
  assert.deepEqual(success.mock.calls.map((c) => c.arguments[0]), ["Branding updated."], "a save the operator made no longer toasts");
});
