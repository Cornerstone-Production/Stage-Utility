// The shared SSE worker's replay must be distinguishable from a live push.
//
// The bug: `replayTo()` posted `{ channel, data }` — the exact same shape
// `fanout()` posts for a genuine server push — with no `replay` field at all.
// api.ts's worker `onmessage` reads `msg.replay === true` to answer
// `onNotification`'s `replayed` argument, so every late subscriber's connect-
// time replay came through indistinguishable from a live frame. `sharedSse`
// defaults to true whenever `SharedWorker` exists (every desktop/laptop
// browser), so this is the DEFAULT transport in production — meaning every
// `replayed`-aware guard in the renderer (the update lock among them) never
// once saw `replayed === true` through it, silently.
//
// Exercises the worker module directly (not through api.ts, which only talks
// to a REAL SharedWorker's port — unavailable in Node/jsdom): fakes the two
// MessagePort halves `ctx.onconnect` touches, and a fake EventSource standing
// in for the one true upstream connection, recording every instance the
// module constructs so a test can drive it.

import { strict as assert } from "node:assert";
import { after, test } from "node:test";

import { ChannelReports } from "../../main/services/channel-reports.js";
import { recordConsole } from "../../main/services/fixtures/console-record.js";
import { fakeNetwork, reply } from "../../main/services/fixtures/fake-network.js";

import { installDom } from "../test-dom.js";
import { SUBSCRIBE_RETRY_MS } from "./subscribe-reporter.js";

// Above installDom, whose teardown would take it out. A warning is read at the case that expects one.
const said = recordConsole();
const teardown = installDom();
after(() => teardown());

/** Enough of EventSource for attach()/ensureEs(): a readyState, and
 *  addEventListener recording one handler per named channel so a test can
 *  fire it to simulate a genuine server push. Every instance the module
 *  constructs is recorded on the class, since the module keeps its own `es`
 *  private. */
class FakeUpstreamEventSource {
  static OPEN = 1;
  static CLOSED = 2;
  static instances: FakeUpstreamEventSource[] = [];
  readyState = FakeUpstreamEventSource.OPEN;
  listeners = new Map<string, (e: { data: string }) => void>();
  constructor() {
    FakeUpstreamEventSource.instances.push(this);
  }
  addEventListener(name: string, fn: (e: { data: string }) => void): void {
    this.listeners.set(name, fn);
  }
  close(): void {
    this.readyState = FakeUpstreamEventSource.CLOSED;
  }
  push(channel: string, payload: unknown): void {
    this.listeners.get(channel)?.({ data: JSON.stringify(payload) });
  }
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeUpstreamEventSource;

/** One subscribe report held until a case lets it go, so the case chooses the order they land in. */
interface Report {
  body: { cid: string; channels: string[] };
  signal: AbortSignal | undefined;
  respond: (answer?: unknown) => void;
  fail: (err: Error) => void;
}
/** Reports are answered at once, except in a case that holds them (`hold()`). */
let holding = false;
const outstanding: Report[] = [];
let maxConcurrent = 0;
const net = fakeNetwork({
  "POST /api/events/subscribe": (req) => {
    if (!holding) return { ok: true };
    return new Promise((resolve, reject) => {
      const report: Report = {
        body: req.body as Report["body"],
        signal: req.signal,
        respond: (answer = { ok: true }) => {
          leave();
          resolve(answer);
        },
        fail: (err) => {
          leave();
          reject(err);
        },
      };
      const leave = () => {
        assert.ok(outstanding.includes(report), "a report was answered twice, or after hold() forgot it");
        outstanding.splice(outstanding.indexOf(report), 1);
      };
      outstanding.push(report);
      maxConcurrent = Math.max(maxConcurrent, outstanding.length);
    });
  },
});
/** Hold every report from here on, counting from none; `release()` answers the next ones at once again. */
function hold(): void {
  holding = true;
  net.requests.length = 0;
  outstanding.length = 0;
  maxConcurrent = 0;
}
const release = () => void (holding = false);
const reports = () => net.sent("POST /api/events/subscribe");
/** Let promise continuations (the reporter's .finally) run. */
const turn = () => new Promise<void>((r) => setImmediate(r));

/** One tab's half of the MessageChannel `ctx.onconnect` receives. */
function fakePort() {
  // Channel frames only; the stream's own up/down notes are `all`, read by the
  // test that is about them.
  const posted: Record<string, unknown>[] = [];
  const all: Record<string, unknown>[] = [];
  const port = {
    postMessage: (m: Record<string, unknown>) => {
      all.push(m);
      if (m.type !== "stream") posted.push(m);
    },
    start: () => {},
    onmessage: null as null | ((e: { data: unknown }) => void),
  };
  return { port, posted, all };
}

test("a live push carries no replay flag; a late subscriber's replay does", async () => {
  await import("./sse-shared-worker.js");
  // The module sets `self.onconnect` — `self` is jsdom's window (installDom
  // exposes it as its own global, distinct from bare `globalThis`).
  const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self
    .onconnect;
  assert.equal(typeof onconnect, "function", "the worker must have installed onconnect");

  // Tab 1 connects and subscribes to pco:live before anything has ever been
  // pushed — nothing to replay yet.
  const tab1 = fakePort();
  onconnect({ ports: [tab1.port] });
  tab1.port.onmessage!({ data: { type: "subscribe", channels: ["pco:live"] } });
  assert.equal(tab1.posted.length, 0, "nothing cached yet, so no replay");

  assert.equal(FakeUpstreamEventSource.instances.length, 1, "ensureEs() should have constructed exactly one EventSource");
  // The upstream EventSource delivers a genuine server push — must reach tab1
  // as a live frame, with no `replay` field. The clock is pinned so the replay
  // below can be checked for WHEN the frame arrived, not just that it did.
  const realNow = Date.now;
  Date.now = () => 1_700_000_000_000;
  try {
    FakeUpstreamEventSource.instances[0]!.push("pco:live", { mode: "item" });
  } finally {
    Date.now = realNow;
  }

  assert.equal(tab1.posted.length, 1);
  assert.equal(tab1.posted[0]!.replay, undefined, "a live push must not read as a replay");
  assert.deepEqual(tab1.posted[0], { channel: "pco:live", data: { mode: "item" } });

  // Tab 2 connects AFTER the cache is warm — a late subscriber, the exact case
  // api.ts's replay comment describes. It must be told this is a replay.
  const tab2 = fakePort();
  onconnect({ ports: [tab2.port] });
  tab2.port.onmessage!({ data: { type: "subscribe", channels: ["pco:live"] } });

  assert.equal(tab2.posted.length, 1);
  assert.equal(tab2.posted[0]!.replay, true, "a late subscriber's connect-time frame must be flagged as a replay");
  // `at` is when the cached frame arrived, which a tab needs to tell a cached
  // snapshot newer than a read it joined from an older one ("Shared reads" in
  // api.ts). It is the push's arrival, not the replay's.
  assert.deepEqual(tab2.posted[0], { channel: "pco:live", data: { mode: "item" }, replay: true, at: 1_700_000_000_000 });
});

// A History record removed (deleted, merged, or an emptied arrival ramp) is
// announced on attendance:removed / service-timeline:removed, which are events
// and never replayed. The last attendance:history or service-timeline:history
// frame IS replayed, so left cached a page opened later was handed the removed
// record as current and listed it again. A removal for the cached frame's key
// drops that frame, and only that one: another key's removal, or the other
// list's, leaves it.
test("a removal drops the cached history frame for its key, and nothing else", async () => {
  await import("./sse-shared-worker.js");
  const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self
    .onconnect;
  const open = fakePort();
  onconnect({ ports: [open.port] });
  // A History page: both lists and both removal channels, as api.ts reports them.
  open.port.onmessage!({
    data: { type: "subscribe", channels: ["attendance:history", "attendance:removed", "service-timeline:history", "service-timeline:removed"] },
  });
  const upstream = FakeUpstreamEventSource.instances.at(-1)!;
  upstream.push("attendance:history", { serviceKey: "st:a" });
  upstream.push("service-timeline:history", { serviceKey: "st:a" });

  const ports = [open.port];
  const lateReplay = (channels: string[]) => {
    const late = fakePort();
    onconnect({ ports: [late.port] });
    ports.push(late.port);
    late.port.onmessage!({ data: { type: "subscribe", channels } });
    return late.posted.map((m) => `${String(m.channel)} ${(m.data as { serviceKey: string }).serviceKey}`).sort();
  };

  upstream.push("attendance:removed", { serviceKey: "st:other" });
  assert.deepEqual(lateReplay(["attendance:history"]), ["attendance:history st:a"], "another key's removal dropped the cached frame");

  upstream.push("attendance:removed", { serviceKey: "st:a" });
  assert.deepEqual(
    lateReplay(["attendance:history", "service-timeline:history"]),
    ["service-timeline:history st:a"],
    "a page opened after the removal was handed the removed record, or the attendance removal took the timeline frame",
  );

  upstream.push("service-timeline:removed", { serviceKey: "st:a" });
  assert.deepEqual(lateReplay(["service-timeline:history"]), [], "the timeline removal left its cached frame");
  for (const port of ports) port.onmessage!({ data: { type: "bye" } });
});

// With no tab holding attendance:history, no tab asks for attendance:removed,
// and the server sends a client only what it reported. The worker still holds
// the last frame and replays it, so it keeps asking for the removal channel
// for as long as that frame is cached.
test("the worker asks for a removal channel while it holds that list's frame, whoever is listening", async () => {
  hold();
  /** Answer every report in order; the channels of the last one sent. */
  const lastReport = async (): Promise<string[]> => {
    while (outstanding.length > 0) {
      outstanding[0]!.respond();
      await turn();
    }
    return (reports().at(-1)!.body as { channels: string[] }).channels;
  };
  try {
    const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self
      .onconnect;
    const home = fakePort();
    onconnect({ ports: [home.port] });
    home.port.onmessage!({ data: { type: "subscribe", channels: ["attendance:history", "attendance:removed"] } });
    FakeUpstreamEventSource.instances.at(-1)!.push("attendance:history", { serviceKey: "st:z" });
    home.port.onmessage!({ data: { type: "subscribe", channels: [] } }); // Home unmounts
    assert.ok((await lastReport()).includes("attendance:removed"), "the removal channel was dropped while its list's frame is still replayed");

    FakeUpstreamEventSource.instances.at(-1)!.push("attendance:removed", { serviceKey: "st:z" });
    const history = fakePort();
    onconnect({ ports: [history.port] });
    history.port.onmessage!({ data: { type: "subscribe", channels: ["attendance:history"] } });
    assert.deepEqual(history.posted, [], "a page opened after the removal was handed the removed record");
    history.port.onmessage!({ data: { type: "subscribe", channels: [] } });
    assert.ok(!(await lastReport()).includes("attendance:removed"), "the removal channel outlived the frame it clears");
    for (const port of [home.port, history.port]) port.onmessage!({ data: { type: "bye" } });
    await lastReport();
  } finally {
    release();
  }
});

// The subscribe report. The server overwrites a client's filter with whichever
// report it handles LAST, and parallel POSTs are handled in no fixed order, so a
// stale report landing last used to drop a channel added after it. `hold()` lets this test
// choose the order: it releases the newest request first and feeds each released body into a real ChannelReports, as the server route does.
test("a late-landing stale subscribe report cannot undo a newer one", async () => {
  hold();
  try {
    const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self
      .onconnect;
    const tab = fakePort();
    onconnect({ ports: [tab.port] });
    tab.port.onmessage!({ data: { type: "subscribe", channels: ["a"] } });
    tab.port.onmessage!({ data: { type: "subscribe", channels: ["a", "b"] } });

    const filters = new ChannelReports();
    let cid = "";
    while (outstanding.length > 0) {
      assert.ok(maxConcurrent <= 1, `${maxConcurrent} subscribe reports were in flight at once`);
      const req = outstanding[outstanding.length - 1]!; // newest first
      cid = req.body.cid;
      filters.report(req.body.cid, req.body.channels);
      req.respond();
      await turn();
    }
    assert.ok(reports().length >= 1, "no report was sent");
    assert.ok(maxConcurrent <= 1, `${maxConcurrent} subscribe reports were in flight at once`);
    assert.ok(filters.get(cid)?.has("b"), `the filter lost b: ${JSON.stringify([...(filters.get(cid) ?? [])])}`);
  } finally {
    release();
  }
});

test("a failed subscribe report still lets the trailing one go", async () => {
  hold();
  said.lines.length = 0;
  try {
    const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self
      .onconnect;
    const tab = fakePort();
    onconnect({ ports: [tab.port] });
    tab.port.onmessage!({ data: { type: "subscribe", channels: ["c"] } });
    tab.port.onmessage!({ data: { type: "subscribe", channels: ["c", "d"] } });
    assert.equal(outstanding.length, 1);
    outstanding[0]!.fail(new Error("network down"));
    await turn();
    assert.equal(outstanding.length, 1, "the trailing report did not go after a failure");
    assert.ok(outstanding[0]!.body.channels.includes("d"));
    assert.equal(said.text("warn").length, 1, "a failed report must be said, not swallowed");
    outstanding[0]!.respond();
    await turn();
  } finally {
    release();
  }
});

test("a report the server refuses is sent again, as one that never arrived is", async (t) => {
  hold();
  said.lines.length = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self
      .onconnect;
    const tab = fakePort();
    onconnect({ ports: [tab.port] });
    tab.port.onmessage!({ data: { type: "subscribe", channels: ["pvp:time"] } });
    outstanding[0]!.respond(reply(503, { error: "busy" }));
    await turn();
    assert.equal(said.text("warn").length, 1);
    t.mock.timers.tick(SUBSCRIBE_RETRY_MS);
    assert.equal(outstanding.length, 1, "the refused report was taken as delivered");
    assert.ok(outstanding[0]!.body.channels.includes("pvp:time"));
    outstanding[0]!.respond();
    await turn();
  } finally {
    release();
  }
});

// One report in flight at a time: a request that never settles would hold every
// later report back, so the worker's own fetch must carry a timeout. (api.ts's
// `post` has its own.) The 15 s abort itself is the platform's; what this pins is
// that the worker hands one over.
test("the worker's subscribe report can time out", async () => {
  hold();
  try {
    const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self
      .onconnect;
    const tab = fakePort();
    onconnect({ ports: [tab.port] });
    tab.port.onmessage!({ data: { type: "subscribe", channels: ["e"] } });
    assert.equal(outstanding.length, 1);
    assert.ok(outstanding[0]!.signal instanceof AbortSignal, "a report with no timeout can hold back every later one");
    outstanding[0]!.respond();
    await turn();
  } finally {
    release();
  }
});

// Whether the shared stream is delivering, told to every tab: a Screens-card
// preview draws *Not live* from it, so a frozen frame does not pass for live
// (preview-messages.ts). Each tab hears the state as it connects and on every
// change, and a stream that goes quiet past SSE_SILENCE_MS is not delivering.
test("every tab hears the shared stream open, go quiet, come back and drop, a new tab hears where it stands, and a stall is reopened once", async (t) => {
  const { SSE_HEARTBEAT_EVENT, SSE_SILENCE_MS } = await import("../../main/types/sse.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self
    .onconnect;
  const es = FakeUpstreamEventSource.instances.at(-1) as unknown as {
    onopen: () => void;
    onerror: () => void;
    listeners: Map<string, (e: { data: string }) => void>;
  };
  const beat = () => es.listeners.get(SSE_HEARTBEAT_EVENT)?.({ data: "{}" });
  const streamMessages = (posted: Record<string, unknown>[]) => posted.filter((m) => m.type === "stream");
  const a = fakePort();
  onconnect({ ports: [a.port] });
  es.onerror();
  es.onopen();
  assert.deepEqual(streamMessages(a.all).at(-1), { type: "stream", delivering: true }, "the stream opened and the tab was not told");

  // Quiet, but the heartbeat keeps it delivering.
  t.mock.timers.tick(SSE_SILENCE_MS - 1);
  beat();
  t.mock.timers.tick(SSE_SILENCE_MS - 1);
  assert.deepEqual(streamMessages(a.all).at(-1), { type: "stream", delivering: true }, "a heartbeat did not re-arm the silence deadline");
  // Then nothing at all, the heartbeat included: a frozen server.
  t.mock.timers.tick(1);
  assert.deepEqual(streamMessages(a.all).at(-1), { type: "stream", delivering: false }, "a silent stream still read as delivering");
  beat();
  assert.deepEqual(streamMessages(a.all).at(-1), { type: "stream", delivering: true }, "a heartbeat after the silence did not bring it back");

  es.onerror();
  assert.deepEqual(streamMessages(a.all).at(-1), { type: "stream", delivering: false }, "the stream dropped and the tab was not told");
  const b = fakePort();
  onconnect({ ports: [b.port] });
  assert.deepEqual(streamMessages(b.all), [{ type: "stream", delivering: false }], "a tab joining a dropped stream was not told");
  es.onopen();
  assert.deepEqual(streamMessages(b.all).at(-1), { type: "stream", delivering: true });

  // A connection that dies without a reset never errors, so the deadline also
  // reopens it: once per stall, never on a timer of its own.
  const before = FakeUpstreamEventSource.instances.length;
  const stalled = FakeUpstreamEventSource.instances.at(-1) as unknown as typeof es & { readyState: number };
  stalled.onopen();
  t.mock.timers.tick(SSE_SILENCE_MS);
  assert.equal(stalled.readyState, FakeUpstreamEventSource.CLOSED, "the silent stream was left open");
  assert.equal(FakeUpstreamEventSource.instances.length, before + 1, "the silent stream was not replaced");
  // The replacement never opens: the server is unreachable.
  t.mock.timers.tick(SSE_SILENCE_MS * 3);
  assert.equal(FakeUpstreamEventSource.instances.length, before + 1, "a stream that never opened was reopened again and again");
  const fresh = FakeUpstreamEventSource.instances.at(-1) as unknown as typeof es;
  fresh.onopen();
  fresh.listeners.get(SSE_HEARTBEAT_EVENT)?.({ data: "{}" });
  t.mock.timers.tick(SSE_SILENCE_MS);
  assert.equal(FakeUpstreamEventSource.instances.length, before + 2, "a second stall was not reopened");
});

// The server re-sends every hydrated channel when a stream connects (the hello
// burst), but the worker listens only for the channels some port asked for. A
// frame it still held for replay with no reader (the History page closed) was
// neither refreshed by a new stream's burst nor cleared, so a page opened after
// the gap was handed the frame from before it: a record replaced or removed
// while the stream was down, the removal that said so never heard. Every
// reconnect passes through a new EventSource (the silence reopen, the backoff,
// a wake) or the browser's own retry of the same one. Only a new EventSource
// can miss the frame: listeners stay on one, so the retry half below pins the
// burst refreshing it (null included) but cannot fail on the bug itself.
test("a stream that comes back refreshes a cached frame nobody is reading", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await import("./sse-shared-worker.js");
  const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self
    .onconnect;
  const ch = "service-timeline:history";
  const page = fakePort();
  onconnect({ ports: [page.port] });
  page.port.onmessage!({ data: { type: "subscribe", channels: [ch] } });
  FakeUpstreamEventSource.instances.at(-1)!.push(ch, { serviceKey: "st:before" });
  page.port.onmessage!({ data: { type: "subscribe", channels: [] } }); // the page closes; the frame stays cached
  /** What a page opened now is replayed on the channel. */
  const late = (): unknown[] => {
    const p = fakePort();
    onconnect({ ports: [p.port] });
    p.port.onmessage!({ data: { type: "subscribe", channels: [ch] } });
    p.port.onmessage!({ data: { type: "bye" } });
    return p.posted.map((m) => (m.data as { serviceKey: string } | null)?.serviceKey ?? null);
  };
  type Upstream = FakeUpstreamEventSource & { onopen: () => void; onerror: () => void };

  // The stream is gone for good, and a tab coming back to the foreground reopens it.
  const first = FakeUpstreamEventSource.instances.at(-1)! as Upstream;
  first.close();
  page.port.onmessage!({ data: { type: "wake" } });
  const second = FakeUpstreamEventSource.instances.at(-1)! as Upstream;
  assert.notEqual(second, first, "precondition: the wake did not open a new stream");
  second.onopen();
  second.push(ch, { serviceKey: "st:after" }); // its hello burst
  assert.deepEqual(late(), ["st:after"], "a page opened after a new stream was handed the frame from before it");

  // The browser retries the same stream: an error, open again, a new burst.
  second.onerror();
  second.onopen();
  second.push(ch, null); // nothing recording now
  assert.deepEqual(late(), [null], "a page opened after the stream's own retry was handed the frame from before it");
  page.port.onmessage!({ data: { type: "bye" } });
});

// After a server restart every tab on every display has a stream the browser gave up on,
// and each one reopens it. The wait is jittered (withJitter: never longer than the base,
// so the cap holds) or they all come back in the same second. The delay is read off the
// setTimeout call rather than ticked out: the worker's timers are module state that
// earlier cases leave armed, and a mocked clock cannot be told apart from theirs.
test("a closed stream reopens after a jittered wait, never later than the cap", async (t) => {
  await import("./sse-shared-worker.js");
  const realSetTimeout = globalThis.setTimeout;
  const asked: number[] = [];
  const fire: Array<() => void> = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    asked.push(ms ?? 0);
    fire.push(fn);
    return fire.length as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
  });
  let draw = 0.999_999;
  t.mock.method(Math, "random", () => draw);

  // Start from the short delay with no wait pending, whatever an earlier case left behind.
  const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self.onconnect;
  const tab = fakePort();
  onconnect({ ports: [tab.port] });
  FakeUpstreamEventSource.instances.at(-1)!.close();
  tab.port.onmessage!({ data: { type: "wake" } });

  type Upstream = FakeUpstreamEventSource & { onerror: () => void };
  /** The stream gives up; the wait it schedules, run. */
  const giveUp = (): number => {
    const es = FakeUpstreamEventSource.instances.at(-1)! as Upstream;
    es.close();
    const before = asked.length;
    es.onerror();
    assert.equal(asked.length, before + 1, "giving up scheduled no reconnect");
    fire[fire.length - 1]!();
    return asked[asked.length - 1]!;
  };
  assert.equal(giveUp(), 501, "the first reconnect waited the bare 1 s, so every display reconnects in lockstep");

  draw = 0;
  const waits = Array.from({ length: 8 }, giveUp);
  assert.deepEqual(waits, [2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000, 30_000], "the backoff did not double to its 30 s cap and stay there");
});

// The listener's try used to wrap fanout() too, so a tab whose port refused a message made the
// frame vanish with no trace. Only the parse is guarded now.
test("a malformed frame is dropped quietly, but a failure handing a frame to a tab is not swallowed", async () => {
  await import("./sse-shared-worker.js");
  const onconnect = (globalThis as unknown as { self: { onconnect: (e: { ports: unknown[] }) => void } }).self.onconnect;
  const ch = "x:fanout-failure";
  const tab = fakePort();
  onconnect({ ports: [tab.port] });
  tab.port.onmessage!({ data: { type: "subscribe", channels: [ch] } });
  const es = FakeUpstreamEventSource.instances.at(-1)!;

  assert.doesNotThrow(() => es.listeners.get(ch)!({ data: "{not json" }), "a malformed frame must be ignored");
  assert.equal(tab.posted.length, 0);

  tab.port.postMessage = () => {
    throw new Error("port is gone");
  };
  assert.throws(() => es.push(ch, { n: 1 }), /port is gone/, "a failing postMessage was swallowed as a malformed frame");
  tab.port.onmessage!({ data: { type: "bye" } });
});
