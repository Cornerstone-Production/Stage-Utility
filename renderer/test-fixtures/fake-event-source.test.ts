// The shared EventSource stand-in, held to what fake-event-source.ts says it does:
// the real interface, a record of everything done to it, and the browser's rule that
// a closed stream delivers nothing.

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import { FakeEventSource } from "./fake-event-source.js";

beforeEach(() => FakeEventSource.reset());

describe("the real interface", () => {
  test("carries the constants api.ts reads off the global, with the browser's values", () => {
    assert.deepEqual([FakeEventSource.CONNECTING, FakeEventSource.OPEN, FakeEventSource.CLOSED], [0, 1, 2]);
  });

  test("starts open, and close() makes it CLOSED", () => {
    const es = new FakeEventSource("/api/events?cid=a");
    assert.equal(es.readyState, FakeEventSource.OPEN);
    es.close();
    assert.equal(es.readyState, FakeEventSource.CLOSED);
  });

  test("a handler added twice runs once, and one removed no longer runs", () => {
    const es = new FakeEventSource();
    const seen: string[] = [];
    const handler = (e: MessageEvent) => seen.push(String(e.data));
    es.addEventListener("a", handler);
    es.addEventListener("a", handler);
    es.push("a", 1);
    es.removeEventListener("a", handler);
    es.push("a", 2);
    assert.deepEqual(seen, ["1"]);
  });

  test("delivers the payload as JSON text on its channel only", () => {
    const es = new FakeEventSource();
    const seen: string[] = [];
    es.addEventListener("a", (e) => seen.push(`a:${e.data}`));
    es.addEventListener("b", (e) => seen.push(`b:${e.data}`));
    es.push("b", { n: 1 });
    es.push("c", "nobody listens");
    assert.deepEqual(seen, ['b:{"n":1}']);
  });

  test("open() and drop() call onopen and onerror, and a drop is a retry: CONNECTING, not CLOSED", () => {
    const es = new FakeEventSource();
    const calls: string[] = [];
    es.onopen = () => calls.push("open");
    es.onerror = () => calls.push("error");
    es.drop();
    assert.equal(es.readyState, FakeEventSource.CONNECTING);
    es.open();
    assert.equal(es.readyState, FakeEventSource.OPEN);
    assert.deepEqual(calls, ["error", "open"]);
  });

  test("a drop does not reopen a stream that was closed", () => {
    const es = new FakeEventSource();
    es.close();
    es.drop();
    assert.equal(es.readyState, FakeEventSource.CLOSED);
  });
});

describe("what it keeps", () => {
  test("every stream built, oldest first, and the newest as `last`", () => {
    const first = new FakeEventSource("/one");
    const second = new FakeEventSource("/two");
    assert.deepEqual(
      FakeEventSource.instances.map((s) => s.url),
      ["/one", "/two"],
    );
    assert.equal(FakeEventSource.last, second);
    assert.equal(first.index, 0);
    assert.equal(second.index, 1);
  });

  test("every construction, listener, open, close and message, in the order they happened", () => {
    const a = new FakeEventSource("/a");
    const handler = () => {};
    a.addEventListener("x", handler);
    a.open();
    a.push("x", { n: 1 });
    a.removeEventListener("x", handler);
    a.close();
    const b = new FakeEventSource("/b");
    b.addEventListener("y", handler);
    assert.deepEqual(FakeEventSource.events, [
      { type: "construct", stream: 0, url: "/a" },
      { type: "listen", stream: 0, channel: "x" },
      { type: "open", stream: 0 },
      { type: "message", stream: 0, channel: "x", payload: { n: 1 }, delivered: 1 },
      { type: "unlisten", stream: 0, channel: "x" },
      { type: "close", stream: 0 },
      { type: "construct", stream: 1, url: "/b" },
      { type: "listen", stream: 1, channel: "y" },
    ]);
  });

  test("a message nobody listens for is recorded, with none delivered", () => {
    const es = new FakeEventSource();
    es.push("nobody", 7);
    assert.deepEqual(FakeEventSource.events.at(-1), { type: "message", stream: 0, channel: "nobody", payload: 7, delivered: 0 });
  });

  test("reads who is listening: a count for a channel and the channels, sorted", () => {
    const es = new FakeEventSource();
    const handler = () => {};
    es.addEventListener("b", handler);
    es.addEventListener("a", handler);
    es.addEventListener("a", () => {});
    es.removeEventListener("b", handler);
    assert.equal(es.listenerCount("a"), 2);
    assert.equal(es.listenerCount("b"), 0);
    assert.deepEqual(es.channels(), ["a"]);
  });

  test("reset() forgets the streams and the record", () => {
    new FakeEventSource("/a").push("x", 1);
    FakeEventSource.reset();
    assert.deepEqual([FakeEventSource.last, FakeEventSource.instances.length, FakeEventSource.events.length], [null, 0, 0]);
    assert.equal(new FakeEventSource().index, 0);
  });
});

describe("a closed stream", () => {
  test("delivers nothing, and the message is recorded as not delivered", () => {
    const es = new FakeEventSource();
    const seen: string[] = [];
    es.addEventListener("x", (e) => seen.push(String(e.data)));
    es.close();
    es.push("x", 1);
    assert.deepEqual(seen, []);
    assert.deepEqual(FakeEventSource.events.at(-1), { type: "message", stream: 0, channel: "x", payload: 1, delivered: 0 });
  });

  test("keeps its listeners, and open() reconnects it so it delivers again", () => {
    const es = new FakeEventSource();
    const seen: string[] = [];
    es.addEventListener("x", (e) => seen.push(String(e.data)));
    es.close();
    assert.deepEqual(es.channels(), ["x"]);
    es.open();
    es.push("x", 2);
    assert.deepEqual(seen, ["2"]);
  });
});
