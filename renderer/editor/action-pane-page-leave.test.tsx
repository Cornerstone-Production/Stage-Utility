// A Button's typed app-action field, and the tab closing inside its delay.
//
// A typed field is written 500 ms after the last keystroke, and at once when its pane
// unmounts. Closing or reloading the tab runs no unmount, so the field typed in the last
// moment was lost. api.ts flushes what is pending on pagehide as a keepalive request
// (see notes-object.test.tsx); this is the same for the action pane, whose write is the
// one request POST /api/automation/owned-press. What is asserted is the request that
// left: its path, its body and that it is a keepalive request.
//
// NOT covered here: that a browser really sends it after the page is gone (jsdom has no
// page lifecycle). That was driven in Chrome against a real server over plain HTTP.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test, type TestContext } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network.js";
import type { LayoutObjectConfig } from "@main/types/views.js";
import { eventually, installRenderDom } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { OWNER, actionPaneReads, buttonServer, manifest, owned } from "../test-fixtures/button-server.js";

// A render dom: the commands' option sources read the page's stage state, which opens the stream.
const teardown = installRenderDom();

const { render, cleanup, fireEvent, act } = await appProviders();
const React = await import("react");
const { ButtonInspector } = await import("./button-inspector.js");
const { timing } = await import("./action-pane.js");
type ButtonConfig = import("./button-inspector.js").ButtonConfig;

after(teardown);
afterEach(() => {
  // The page "came back", so one test's tab close does not make the next test's writes keepalive.
  window.dispatchEvent(new window.Event("pageshow"));
});
beforeEach(() => {
  timing.fieldWriteMs = 60_000;
});

/** What the fixture server was sent at owned-press, as fetch received it. */
interface Sent {
  keepalive: boolean | undefined;
  body: { owner: unknown; target: { action: { id: string; params: Record<string, unknown> } } };
}

function serve(t: TestContext, opts: Parameters<typeof buttonServer>[0] = {}) {
  const s = buttonServer(opts);
  const net = fakeNetwork({ ...actionPaneReads(), ...s.routes }, t);
  return {
    ...s,
    get sent(): Sent[] {
      return net.sent("POST /api/automation/owned-press").map((r) => ({ keepalive: r.init?.keepalive, body: r.body as Sent["body"] }));
    },
    /** Every request but the page's log lines, as "METHOD path?query". */
    get requests(): string[] {
      return net.requests.filter((r) => r.path !== "/api/log/client").map((r) => `${r.method} ${r.url}`);
    },
  };
}

function mount(initial: ButtonConfig) {
  const cues = manifest();
  function Harness() {
    const [c, setC] = React.useState<ButtonConfig>(initial);
    return React.createElement(ButtonInspector as never, {
      c, cues, viewId: OWNER.viewId, viewName: "Booth console", objectId: OWNER.objectId, draftObjects: [],
      onConfig: (next: LayoutObjectConfig) => setC(next as ButtonConfig),
    });
  }
  return render(React.createElement(Harness));
}

const LOG_RULE = () => owned("btn_log", { id: "log.message", params: { message: "a" } });
const message = (root: HTMLElement) => root.querySelector<HTMLElement>('[aria-label="Message"]')!;
const tick = async () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
/** What the browser fires on a tab close, a reload or a navigation away. */
const pagehide = () => act(() => { window.dispatchEvent(new window.Event("pagehide")); });

test("closing the tab inside a typed field's delay sends the field, once, as a keepalive request", async (t) => {
  const s = serve(t, { rules: [LOG_RULE()] });
  const { container } = mount({ type: "cue-button", cue: "btn_log", showDevice: true });
  await eventually(() => assert.ok(message(container)));
  fireEvent.change(message(container), { target: { value: "ab" } });
  await tick();
  assert.equal(s.sent.length, 0, "written before the delay was over");
  const before = s.requests.length;
  await pagehide();
  await eventually(() => assert.equal(s.sent.length, 1, "the field typed just before the tab closed was not sent"));
  assert.equal(s.sent[0]!.keepalive, true, "not a keepalive request: an ordinary one is cancelled with the page");
  assert.deepEqual(s.sent[0]!.body.target.action, { id: "log.message", params: { message: "ab" } });
  assert.deepEqual(s.sent[0]!.body.owner, OWNER);
  // The one request is the whole write: it rewrote the rule, and nothing else was needed.
  await tick();
  assert.deepEqual([s.patches.length, s.posts.length], [1, 0]);
  // ONE request is the whole write: a page that is closing sends only the first of a sequence.
  // Reads that follow the write's landing (a refresh) come after it; none may come before.
  assert.equal(s.requests[before], "POST /api/automation/owned-press", "a read went ahead of the write, and only the first request of a sequence leaves");
  cleanup();
  await tick();
  assert.equal(s.sent.length, 1, "the unmount sent it a second time");
});

test("a write still in flight does not hold back the one the closing tab sends", async (t) => {
  timing.fieldWriteMs = 0;
  let release: () => void = () => {};
  const hold = new Promise<void>((r) => (release = r));
  const s = serve(t, { rules: [LOG_RULE()], hold });
  const { container } = mount({ type: "cue-button", cue: "btn_log", showDevice: true });
  await eventually(() => assert.ok(message(container)));
  fireEvent.change(message(container), { target: { value: "first" } });
  await eventually(() => assert.equal(s.sent.length, 1, "the first write never left"));
  // It has not landed (held). The operator types again and the tab closes.
  timing.fieldWriteMs = 60_000;
  fireEvent.change(message(container), { target: { value: "second" } });
  await tick();
  await pagehide();
  await eventually(() => assert.equal(s.sent.length, 2, "the write queued behind the one in flight never left before the page did"));
  assert.equal(s.sent[1]!.keepalive, true);
  assert.deepEqual(s.sent[1]!.body.target.action.params, { message: "second" });
  release();
  await tick();
});

test("a field that was never filled in is not sent when the tab closes", async (t) => {
  const s = serve(t, { rules: [LOG_RULE()] });
  const { container } = mount({ type: "cue-button", cue: "btn_log", showDevice: true });
  await eventually(() => assert.ok(message(container)));
  fireEvent.change(message(container), { target: { value: "" } });
  await tick();
  await pagehide();
  await tick();
  assert.equal(s.sent.length, 0, "a command with a blank required field was sent; the server would refuse it");
});
