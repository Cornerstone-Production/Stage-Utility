// Two per-frame and per-retry costs in the SSE client.
//
// 1. Every frame on a subscribed hydrated channel was JSON.parsed and cached twice: once
//    by the cache listener every hydrated channel gets, once by the reader's wire
//    listener (dispatch -> fanOut -> cacheFrame). The cache listener now stands aside
//    for a channel a reader holds.
// 2. ensureWorker added a pagehide listener each time it built a worker, and a failing
//    worker is rebuilt on every retry, so they piled up for the life of the page.

import assert from "node:assert/strict";
import { after, afterEach, describe, mock, test } from "node:test";

import { recordConsole } from "../../main/services/fixtures/console-record.js";
import { fakeNetwork } from "../../main/services/fixtures/fake-network.js";
import { installDom } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

// Above installDom, whose teardown would take it out. What the client says is not what is tested.
recordConsole();
const teardown = installDom();

interface FakePort {
  onmessage: ((e: { data: unknown }) => void) | null;
  start: () => void;
  postMessage: (m: { type?: string }) => void;
}
const ports: FakePort[] = [];
const posted: string[] = [];
class FakeSharedWorker {
  port: FakePort;
  constructor() {
    const port: FakePort = {
      onmessage: null,
      start() {},
      postMessage(m) {
        if (m?.type) posted.push(m.type);
        if (m?.type === "ping") port.onmessage?.({ data: { type: "pong", streamOpen: true } });
      },
    };
    this.port = port;
    ports.push(port);
  }
}

// No SharedWorker at load: the first describe is the direct path. The second installs one
// before a second copy of api.ts would matter, so it uses its own file-level switch below.
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
// The client reports its channels to the server (answered by the network's plumbing); nothing else is asked.
fakeNetwork({});

const api = await import("./api.js");

after(() => {
  teardown();
});
afterEach(() => mock.restoreAll());

describe("a frame on a channel someone reads", () => {
  test("is parsed once", () => {
    // stage:state-changed is hydrated, so the cache listener is attached to it.
    const channel = "stage:state-changed";
    const off = api.onNotification(channel, () => {});
    const frame = JSON.stringify({ rev: 1 });
    const realParse = JSON.parse;
    let parses = 0;
    mock.method(JSON, "parse", (text: string, ...rest: unknown[]) => {
      if (text === frame) parses++;
      return (realParse as (t: string, ...r: unknown[]) => unknown)(text, ...rest);
    });
    FakeEventSource.last!.push(channel, { rev: 1 });
    assert.equal(parses, 1, "the frame was parsed once for the cache and again for the reader");
    off();
  });

  test("still reaches the reader, and is cached for the next one", async () => {
    const channel = "pco:live";
    const seen: unknown[] = [];
    const off = api.onNotification(channel, (p) => seen.push(p));
    FakeEventSource.last!.push(channel, { mode: "item" });
    assert.deepEqual(seen, [{ mode: "item" }]);
    const late: Array<[unknown, boolean]> = [];
    const offLate = api.onNotification(channel, (p, replayed) => late.push([p, replayed]));
    await Promise.resolve();
    assert.deepEqual(late, [[{ mode: "item" }, true]], "the frame was not cached");
    off();
    offLate();
  });

  test("a hydrated channel nobody reads is still cached", async () => {
    const channel = "obs:status";
    // Something else keeps the stream open.
    const keep = api.onNotification("automation:rules", () => {});
    FakeEventSource.last!.push(channel, { rev: 7 });
    const got: unknown[] = [];
    const off = api.onNotification(channel, (p) => got.push(p));
    await Promise.resolve();
    assert.deepEqual(got, [{ rev: 7 }], "a frame that arrived before its reader was dropped");
    off();
    keep();
  });
});

describe("the shared worker, retried", () => {
  test("a page hide says bye once, however many workers were built", async () => {
    (globalThis as unknown as { SharedWorker: unknown }).SharedWorker = FakeSharedWorker;
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      api.__sseFallback.setShared(true);
      const off = api.onNotification("stage:state", () => {});
      for (let i = 0; i < 3; i++) {
        api.__sseFallback.abandon("no pong");
        mock.timers.tick(10 * 60_000); // the retry builds a worker again
      }
      assert.ok(ports.length >= 3, `the case needs the worker rebuilt, built ${ports.length}`);
      posted.length = 0;
      window.dispatchEvent(new window.Event("pagehide"));
      assert.equal(posted.filter((t) => t === "bye").length, 1, "each worker built added its own pagehide listener, so bye went out more than once");
      off();
    } finally {
      mock.timers.reset();
      delete (globalThis as { SharedWorker?: unknown }).SharedWorker;
    }
  });
});
