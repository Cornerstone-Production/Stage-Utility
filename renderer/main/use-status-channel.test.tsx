// The read must never overwrite a newer push.
//
// Every integration status hook hydrates with a one-shot read and subscribes to
// a channel that broadcasts ONLY on change. When a push landed before the read
// resolved, the read's setState ran last and put the older value back — and
// nothing corrects it, because the next frame does not arrive until something
// else changes. On a quiet weekday that is hours of a wrong recording light.
//
// Driven through the REAL renderer/lib/api.ts, not a stub of it, over a fake
// EventSource. That matters for the second test: api.ts caches the last frame of
// a hydrated channel and replays it to every late subscriber, which is what made
// the obvious fix ("ignore the read once any push has arrived") wrong — a push
// always arrives, carrying the CONNECT-TIME value the read exists to correct. A
// stub of api.ts would not have that behaviour and the test would prove nothing.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { eventually, installDom, settle, unmountAndTeardown } from "../test-dom.js";
import { captureClientLog } from "../test-log-capture.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom();

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
(globalThis as unknown as { fetch: unknown }).fetch = async () => ({
  ok: true,
  status: 200,
  json: async () => ({}),
  text: async () => "{}",
});

const { render, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { useStatusChannel } = await import("./use-status-channel.js");
const { __resetReplayCacheForTests } = await import("../lib/api.js");

after(() => unmountAndTeardown(cleanup, teardown));
beforeEach(() => {
  cleanup();
  // api.ts's replay cache is module-level and outlives a case, so without this a
  // frame pushed by one test is replayed into the next test's first subscriber
  // and the cases pass or fail on ORDER. The two that want a populated cache
  // fill it themselves, inside the case.
  __resetReplayCacheForTests();
});
afterEach(async () => {
  cleanup();
  await settle();
});

interface Dto {
  connected: boolean;
  recording: boolean;
  rev?: number;
}

/** A promise the test resolves by hand, so the read can be made to land late. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Render the hook and expose what it currently reports. */
function mount(read: () => Promise<Dto | null>, channel: string) {
  const seen: { value: Dto | null; known: boolean; failed: boolean } = { value: null, known: false, failed: false };
  function Probe(): React.ReactElement {
    const { value: v, known, failed } = useStatusChannel<Dto>(read, channel);
    seen.value = v;
    seen.known = known;
    seen.failed = failed;
    return React.createElement("output", null, v ? String(v.recording) : "none");
  }
  render(React.createElement(Probe));
  return seen;
}

describe("useStatusChannel failed", () => {
  test("a failed read settles known but reports failed; a later push clears it", async () => {
    // known=true on a failed read is deliberate (the window settled), so a caller
    // that must not claim "none" from an empty value reads `failed` as well.
    const seen = mount(() => Promise.reject(new Error("timeout")), "obs:status");
    await settle();
    assert.equal(seen.known, true);
    assert.equal(seen.failed, true, "a failed read must be reported, not looked like an empty answer");

    await act(async () => FakeEventSource.last!.push("obs:status", { connected: true, recording: false, rev: 1 }));
    await settle();
    assert.equal(seen.failed, false, "a live push is an answer");
  });

  test("a failed read names its channel on /log", async () => {
    const log = captureClientLog();
    try {
      mount(() => Promise.reject(new Error("timeout")), "obs:status");
      await settle();
      await eventually(() => assert.deepEqual(log.lines, [{ tag: "status-channel", message: "could not read the obs:status channel: timeout" }]));
    } finally {
      log.restore();
    }
  });

  test("onReadFailure is told why the read failed, so a caller can say it on /log", async () => {
    const told: string[] = [];
    // Memoised as every caller's is; the callback need not be.
    const read = () => Promise.reject(new Error("timeout"));
    function Probe(): React.ReactElement {
      useStatusChannel<Dto>(read, "obs:status", true, { onReadFailure: (err) => told.push((err as Error).message) });
      return React.createElement("output");
    }
    // One line per failure: the generic [status-channel] line is for a caller with no
    // logger of its own, so this one's failure must not be said twice.
    const log = captureClientLog();
    try {
      render(React.createElement(Probe));
      await settle();
    } finally {
      log.restore();
    }
    assert.deepEqual(told, ["timeout"]);
    assert.deepEqual(log.lines, [], "the generic line was written beside the caller's own");
  });

  test("a read that succeeds is not failed", async () => {
    const seen = mount(async () => ({ connected: true, recording: false, rev: 1 }), "obs:status");
    await settle();
    assert.equal(seen.failed, false);
  });
});

describe("useStatusChannel publish ordering", () => {
  test("a push that lands before the read resolves is not overwritten by it", async () => {
    // The bug, exactly. The server published rev 7 (recording started) while the
    // hydrate read — taken at rev 6, before it started — was still in flight.
    const read = deferred<Dto | null>();
    const seen = mount(() => read.promise, "obs:status");
    await settle();

    await act(async () => FakeEventSource.last!.push("obs:status", { connected: true, recording: true, rev: 7 }));
    await settle();
    assert.equal(seen.value?.recording, true, "the push should have been applied");

    read.resolve({ connected: true, recording: false, rev: 6 });
    await settle();

    assert.equal(
      seen.value?.recording,
      true,
      "the older read must not put the stale value back — this channel broadcasts " +
        "only on change, so nothing would ever correct it",
    );
    assert.equal(seen.value?.rev, 7);
  });

  test("a read that is newer than the push still applies", async () => {
    // The other direction, and the case that makes an ignore-the-read flag wrong.
    const read = deferred<Dto | null>();
    const seen = mount(() => read.promise, "reaper:status");
    await settle();

    await act(async () => FakeEventSource.last!.push("reaper:status", { connected: true, recording: false, rev: 3 }));
    await settle();

    read.resolve({ connected: true, recording: true, rev: 4 });
    await settle();

    assert.equal(seen.value?.recording, true, "a read newer than the push must win");
    assert.equal(seen.value?.rev, 4);
  });

  test("an equal rev lets the read apply — Smaart's snapshot outruns its throttle", async () => {
    // Smaart keeps `last` current between throttled broadcasts, so at the same
    // rev the read can legitimately be the fresher of the two. The rule is
    // "drop it only if STRICTLY older", not "only if strictly newer".
    const read = deferred<Dto | null>();
    const seen = mount(() => read.promise, "spl:metrics");
    await settle();

    await act(async () => FakeEventSource.last!.push("spl:metrics", { connected: true, recording: false, rev: 5 }));
    await settle();

    read.resolve({ connected: true, recording: true, rev: 5 });
    await settle();

    assert.equal(seen.value?.recording, true, "an equal-rev read must still apply");
  });

  test("mounting into an already-open stream: the read beats the replayed hello burst", async () => {
    // The regression the naive fix would have shipped. A first subscriber makes
    // api.ts cache the connect-time frame; every later subscriber is handed that
    // cached frame in a microtask, so "a push has arrived" is true on every mount
    // and an ignore-the-read flag would pin the UI to the connect-time value for
    // as long as nothing changed.
    const { onNotification } = await import("../lib/api.js");

    // First subscriber, so the connect-time frame lands in api.ts's replay cache.
    const off = onNotification("youtube:status", () => {});
    await act(async () => FakeEventSource.last!.push("youtube:status", { connected: true, recording: false, rev: 2 }));
    await settle();

    // Now a component mounts into that already-open stream. Its read is current
    // (rev 9); the replay it is handed is the stale connect-time rev 2.
    const read = deferred<Dto | null>();
    const seen = mount(() => read.promise, "youtube:status");
    await settle();
    assert.equal(seen.value?.rev, 2, "the replayed connect-time frame arrives first");

    read.resolve({ connected: true, recording: true, rev: 9 });
    await settle();

    assert.equal(
      seen.value?.recording,
      true,
      "the read is what corrects a stale replay — it must not be discarded merely " +
        "because a (replayed) push arrived first",
    );
    off();
  });

  test("with no rev at all, a LIVE push still beats the older read", async () => {
    // Not every change-driven channel is a StatusIntegration, so not every one can
    // stamp a rev: OSC feedback, the baptism timer, wireless telemetry, the
    // transcript buffer, the integration list and the calendar grid carry none,
    // and the race is the same bug there — an OSC button showing the wrong lamp
    // until somebody touches the desk again.
    //
    // With nothing to compare, the fact that decides it is that the frame is LIVE:
    // the server sent it after this read went out, so it is the newer of the two.
    const read = deferred<Dto | null>();
    const seen = mount(() => read.promise, "osc:feedback");
    await settle();

    await act(async () => FakeEventSource.last!.push("osc:feedback", { connected: true, recording: true }));
    await settle();
    assert.equal(seen.value?.recording, true, "the push should have been applied");

    read.resolve({ connected: true, recording: false });
    await settle();

    assert.equal(
      seen.value?.recording,
      true,
      "a rev-less channel let the older read overwrite the live push — this channel " +
        "broadcasts only on change, so nothing would ever correct it",
    );
  });

  test("with no rev, a REPLAYED push does not veto the read", async () => {
    // The other half, and the reason this is not simply "any push wins". api.ts
    // replays its cached snapshot to a late subscriber, and the server stops
    // feeding that cache for a channel nobody is subscribed to — so a component
    // that mounts, unmounts and mounts again is handed a frame that can be hours
    // old. Correcting exactly that is what the read is for.
    const { onNotification } = await import("../lib/api.js");

    // A first subscriber, so the frame lands in api.ts's replay cache, then goes
    // away — which is when the server stops updating what is cached.
    const off = onNotification("baptism:state", () => {});
    await act(async () => FakeEventSource.last!.push("baptism:state", { connected: true, recording: false }));
    await settle();
    off();

    const read = deferred<Dto | null>();
    const seen = mount(() => read.promise, "baptism:state");
    await settle();
    assert.equal(seen.value?.recording, false, "the replayed frame arrives first");

    read.resolve({ connected: true, recording: true });
    await settle();

    assert.equal(
      seen.value?.recording,
      true,
      "the read is what corrects a stale replay — a replayed frame must not veto it",
    );
  });

  test("a read that genuinely resolves null still settles the window as known", async () => {
    // `known` is about whether the window has SETTLED, not about what it
    // settled to — a read resolving null (nothing configured) is every bit
    // as much an answer as one resolving a real value. Falling through the
    // `!s` guard without setting `known` first is how a channel that is
    // legitimately never configured would sit "unknown" forever: nothing
    // else would ever mark it answered, since the read is the only thing
    // that ever runs for a channel with no push coming.
    const read = deferred<Dto | null>();
    const seen = mount(() => read.promise, "wireless:connections-changed");
    await settle();
    assert.equal(seen.known, false, "not yet answered");

    read.resolve(null);
    await settle();

    assert.equal(seen.known, true, "a null read is still a settled answer, not a forever-pending one");
    assert.equal(seen.value, null, "and the null itself must still be exactly that — no value was ever set");
  });
});

describe("useStatusChannel while disabled", () => {
  /** Render the hook with `enabled` under the test's control. */
  function mountGated(read: () => Promise<Dto | null>, channel: string, enabled: boolean) {
    const seen: { value: Dto | null; known: boolean } = { value: null, known: false };
    function Probe({ on }: { on: boolean }): React.ReactElement {
      const { value: v, known } = useStatusChannel<Dto>(read, channel, on);
      seen.value = v;
      seen.known = known;
      return React.createElement("output", null, v ? String(v.recording) : "none");
    }
    const view = render(React.createElement(Probe, { on: enabled }));
    return { seen, setEnabled: (on: boolean) => view.rerender(React.createElement(Probe, { on })) };
  }

  test("an answered hook that is then disabled reports unknown, not its old answer", async () => {
    const read = async (): Promise<Dto | null> => ({ connected: true, recording: true, rev: 1 });
    const { seen, setEnabled } = mountGated(read, "obs:status", true);
    await settle();
    assert.equal(seen.known, true, "answered while enabled");
    assert.equal(seen.value?.recording, true);

    setEnabled(false);
    await settle();
    assert.equal(seen.known, false, "nothing is keeping the snapshot current, so it is not known");
    assert.equal(seen.value, null, "and its value is not reported as the present");
  });

  test("the first COMMITTED render after re-enabling is unknown, not the old window's answer", async () => {
    // `known` used to be cleared by a microtask after the effect, so the render
    // that flipped disabled to enabled still reported the previous window's
    // answer as known. Recorded in a layout effect, which sees only what React
    // committed: a render-phase state update discards the first execution of the
    // component body, and that discarded pass is not a frame anyone sees.
    let hang = false;
    const read = (): Promise<Dto | null> =>
      hang ? new Promise<Dto | null>(() => undefined) : Promise.resolve({ connected: true, recording: true, rev: 1 });
    const committed: boolean[] = [];
    function Probe({ on }: { on: boolean }): React.ReactElement {
      const { known } = useStatusChannel<Dto>(read, "obs:status", on);
      React.useLayoutEffect(() => {
        committed.push(known);
      });
      return React.createElement("output", null, String(known));
    }
    const view = render(React.createElement(Probe, { on: true }));
    await settle();
    assert.equal(committed.at(-1), true, "answered while enabled");

    view.rerender(React.createElement(Probe, { on: false }));
    await settle();
    assert.equal(committed.at(-1), false);

    // The next window's read never lands, and no frame is replayed into it.
    hang = true;
    __resetReplayCacheForTests();
    const before = committed.length;
    view.rerender(React.createElement(Probe, { on: true }));
    assert.equal(committed[before], false, "the first render of the new window claimed an answer it has not had");
    await settle();
    assert.equal(committed.at(-1), false, "and nothing has answered since");
  });

  test("a hook disabled from the start is unknown, and enabling it later answers", async () => {
    const read = async (): Promise<Dto | null> => ({ connected: true, recording: false, rev: 1 });
    const { seen, setEnabled } = mountGated(read, "reaper:status", false);
    await settle();
    assert.equal(seen.known, false);
    assert.equal(seen.value, null);

    setEnabled(true);
    await settle();
    assert.equal(seen.known, true);
    assert.equal((seen.value as Dto | null)?.connected, true);
  });
});

describe("useStatusChannel resubscribeKey", () => {
  test("a bump opens a fresh window: known resets until the new read answers", async () => {
    // The old shape re-identified `read`, which reset `known`; a key bump must do
    // the same, or a caller that gates a claim on `known` (Home's Needs attention,
    // Mic slots) keeps asserting on the previous window's answer.
    const second = deferred<Dto | null>();
    let reads = 0;
    const read = () => (++reads === 1 ? Promise.resolve({ connected: true, recording: false, rev: 1 }) : second.promise);
    let bump!: () => void;
    const seen = { known: false };
    function Probe(): React.ReactElement {
      const [key, setKey] = React.useState(0);
      bump = () => setKey((k) => k + 1);
      seen.known = useStatusChannel<Dto>(read, "obs:status", true, { resubscribeKey: key }).known;
      return React.createElement("output", null, String(key));
    }
    render(React.createElement(Probe));
    await settle();
    assert.equal(seen.known, true, "the first read answered");

    await act(async () => bump());
    assert.equal(reads, 2, "a bump reads again");
    assert.equal(seen.known, false, "the new window has not answered yet");

    await act(async () => second.resolve({ connected: true, recording: true, rev: 2 }));
    await settle();
    assert.equal(seen.known, true);
  });
});
