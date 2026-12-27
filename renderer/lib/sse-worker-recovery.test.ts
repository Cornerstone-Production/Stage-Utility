// A tab that fell back off the shared SSE worker gives its own stream back when the
// worker recovers.
//
// abandonWorker() moves a tab onto a direct EventSource, and the retry moves it back
// onto the worker and closes that stream, so the connection is returned rather than
// left open and idle. It closed it only once sseListeners had emptied, and it
// emptied it by finding each fallback wrapper there by IDENTITY, while abandonWorker
// had pushed two different objects for each wrapper, one into each list. Nothing
// was ever found, the list never emptied, and the direct stream stayed open beside
// the worker's for the rest of the session: per tab, the connection exhaustion the
// worker exists to prevent.
//
// A fake SharedWorker that answers every ping, so the retry really recovers, and a
// fake EventSource that records closing. Both installed before api.ts loads: it
// decides at load whether this browser has SharedWorker.

import { strict as assert } from "node:assert";
import { after, mock, test } from "node:test";

import { recordConsole } from "../../main/services/fixtures/console-record.js";
import { fakeNetwork } from "../../main/services/fixtures/fake-network.js";
import { installDom } from "../test-dom.js";

// Above installDom, whose teardown would take it out. What the client says is not what is tested.
recordConsole();
const teardown = installDom();

class FakeEventSource {
  static CLOSED = 2;
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners: Array<[string, unknown]> = [];
  constructor(public url: string) {
    sources.push(this);
  }
  addEventListener(type: string, fn: unknown) {
    this.listeners.push([type, fn]);
  }
  removeEventListener(type: string, fn: unknown) {
    const i = this.listeners.findIndex(([t, f]) => t === type && f === fn);
    if (i >= 0) this.listeners.splice(i, 1);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}
const sources: FakeEventSource[] = [];

interface FakePort {
  onmessage: ((e: { data: unknown }) => void) | null;
  start: () => void;
  postMessage: (m: { type?: string }) => void;
}
const ports: FakePort[] = [];
class FakeSharedWorker {
  port: FakePort;
  constructor() {
    const port: FakePort = {
      onmessage: null,
      start() {},
      postMessage(m) {
        if (m?.type === "ping") port.onmessage?.({ data: { type: "pong", streamOpen: true } });
      },
    };
    this.port = port;
    ports.push(port);
  }
}

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
(globalThis as unknown as { SharedWorker: unknown }).SharedWorker = FakeSharedWorker;
// The client reports its channels to the server (answered by the network's plumbing); nothing else is asked.
fakeNetwork({});
mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

const { __sseFallback, onNotification } = await import("./api.js");

after(() => {
  mock.timers.reset();
  mock.restoreAll();
  teardown();
});

/** How long the first worker retry waits (WORKER_RETRY_MIN_MS in api.ts). */
const FIRST_RETRY_MS = 30_000;

test("recovering onto the worker closes the tab's own stream", () => {
  onNotification("stage:state", () => {});
  __sseFallback.abandon("no pong");
  const direct = sources.at(-1);
  assert.ok(direct, "abandoning the worker opened no direct stream");
  assert.ok(__sseFallback.wrapperCount() > 0, "no fallback wrappers, so this case tests nothing");
  mock.timers.tick(FIRST_RETRY_MS);
  assert.equal(direct.readyState, FakeEventSource.CLOSED, "the direct stream stayed open beside the recovered worker");
  assert.equal(__sseFallback.listenerCount(), 0, "the fallback wrappers were left on the direct path");
});

// The reviewer's case. With the direct stream now closed on recovery, its silence
// clock outlived it: armed when the direct stream opened, it fired 50 s later and
// marked the worker's healthy stream down, and the worker, which reports only
// changes, never said otherwise. A kept Screens preview then read Not live for good.
test("going back onto the worker stops the closed stream's silence clock", async () => {
  const { getStreamStatus } = await import("./api.js");
  const { SSE_SILENCE_MS } = await import("../../main/types/sse.js");
  onNotification("pco:live", () => {});
  __sseFallback.abandon("no pong");
  const direct = sources.at(-1)!;
  direct.onopen?.();
  mock.timers.tick(FIRST_RETRY_MS);
  assert.equal(direct.readyState, FakeEventSource.CLOSED, "the case needs the direct stream closed");
  ports.at(-1)?.onmessage?.({ data: { type: "stream", delivering: true } });
  mock.timers.tick(SSE_SILENCE_MS);
  assert.equal(getStreamStatus().up, true, "a closed stream's silence clock marked the worker's healthy stream down");
});

// On the direct stream this tab caches every hydrated channel, read or not.
// Back on the worker, only the channels it asks for are forwarded, so a frame
// it holds for no reader goes stale there; the next reader was handed it before
// the worker's own replay. Recovering drops it, as the last reader leaving does.
test("going back onto the worker drops a cached frame nobody in the tab reads", async () => {
  onNotification("pco:live", () => {});
  __sseFallback.abandon("no pong");
  const direct = sources.at(-1)!;
  direct.onopen?.();
  for (const [type, fn] of direct.listeners) {
    if (type === "attendance:history") (fn as (e: { data: string }) => void)({ data: JSON.stringify({ serviceKey: "st:before" }) });
  }
  mock.timers.tick(FIRST_RETRY_MS);
  assert.equal(direct.readyState, FakeEventSource.CLOSED, "precondition: the tab did not go back onto the worker");
  ports.at(-1)?.onmessage?.({ data: { type: "stream", delivering: true } });

  const late: unknown[] = [];
  const off = onNotification("attendance:history", (p) => late.push(p));
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  assert.deepEqual(late, [], "a reader joining after the tab went back onto the worker was handed the direct stream's stale frame");
  off();
});

// Every tab on every display retries together after a restart, so the waits are jittered
// (withJitter: never longer than the base, so a cap holds). Math.random is stubbed to
// pick the draw.
test("the worker retry is not the bare 30 s, and never later than it", (t) => {
  t.mock.method(Math, "random", () => 0.999_999);
  onNotification("stage:state", () => {});
  __sseFallback.abandon("no pong");
  const direct = sources.at(-1)!;
  mock.timers.tick(FIRST_RETRY_MS / 2 - 1);
  assert.notEqual(direct.readyState, FakeEventSource.CLOSED, "precondition: recovered before the jittered wait");
  mock.timers.tick(1 + 1); // the shortest jittered wait is 15001 ms
  assert.equal(direct.readyState, FakeEventSource.CLOSED, "the retry still waited the bare 30 s, so every tab retries in lockstep");
});

test("the direct stream's reconnect is jittered below the bare delay, and its cap holds", (t) => {
  // Opted out of the worker, so its retry timer cannot recover the tab mid-test.
  localStorage.setItem("stage:sharedSse", "0");
  t.after(() => localStorage.removeItem("stage:sharedSse"));
  t.mock.method(Math, "random", () => 0.999_999);
  onNotification("stage:state", () => {});
  __sseFallback.abandon("no pong");
  const reopened = (): FakeEventSource => {
    const es = sources.at(-1)!;
    es.readyState = FakeEventSource.CLOSED;
    es.onerror?.();
    return es;
  };
  const closed = reopened();
  mock.timers.tick(499);
  assert.equal(sources.at(-1), closed, "precondition: reopened before the shortest jittered wait");
  mock.timers.tick(2); // the shortest jittered 1 s wait is 501 ms
  assert.notEqual(sources.at(-1), closed, "the reconnect still waited the bare 1 s, so every display reconnects in lockstep");

  // No jitter: the doubling stops at 30 s and not a tick later.
  t.mock.method(Math, "random", () => 0);
  for (let i = 0; i < 8; i++) {
    reopened();
    mock.timers.tick(30_000);
  }
  const last = reopened();
  mock.timers.tick(29_999);
  assert.equal(sources.at(-1), last, "the backoff outgrew its 30 s cap");
  mock.timers.tick(1);
  assert.notEqual(sources.at(-1), last, "the reconnect never came at the cap");
});
