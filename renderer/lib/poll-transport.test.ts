// The `?transport=poll` client transport.
//
// A panel opts in on its URL and api.ts collects frames with a small request
// every two seconds instead of holding /api/events open. The cases that matter
// are the ones a reader cannot see by inspection: that NO EventSource is opened
// (a page paying for both transports would be worse than either), that the
// client's position is carried on `since` and dropped on `resync`, and that a
// dead server is backed off from rather than asked every two seconds forever.
//
// Timers are replaced before api.ts is evaluated, so the poll loop is driven
// step by step rather than waited out — thirty seconds of backoff is not
// something to sleep through.

import assert from "node:assert/strict";
import { after, beforeEach, describe, mock, test } from "node:test";

import { fakeNetwork, reply } from "../../main/services/fixtures/fake-network.js";
import { installDom } from "../test-dom.js";

const teardown = installDom();

// api.ts reads `location.search` at module scope. installDom does not expose
// `location` (it is not something a React render reaches for), so this is where
// the opt-in comes from.
(globalThis as { location?: unknown }).location = { search: "?transport=poll" };

// Any construction at all is a failure here, so count rather than model.
let eventSourcesOpened = 0;
class FailEventSource {
  static CLOSED = 2;
  readyState = 1;
  constructor() {
    eventSourcesOpened++;
  }
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as { EventSource?: unknown }).EventSource = FailEventSource;

// ── a driveable clock ───────────────────────────────────────────────────────
interface Pending {
  ms: number;
  fn: () => void;
}
const pending: Pending[] = [];
let nextTimerId = 1;
const timerIds = new Map<number, Pending>();
(globalThis as { setTimeout?: unknown }).setTimeout = (fn: () => void, ms: number) => {
  const entry = { ms, fn };
  pending.push(entry);
  const id = nextTimerId++;
  timerIds.set(id, entry);
  return id;
};
(globalThis as { clearTimeout?: unknown }).clearTimeout = (id: number) => {
  const entry = timerIds.get(id);
  if (!entry) return;
  const i = pending.indexOf(entry);
  if (i >= 0) pending.splice(i, 1);
  timerIds.delete(id);
};

/** Fire the pending 200 ms channel report, if one is armed. Returns whether
 *  there was one. */
function fireReport(): boolean {
  const i = pending.findIndex((p) => p.ms === 200);
  if (i < 0) return false;
  const [entry] = pending.splice(i, 1);
  entry.fn();
  return true;
}

/** Fire the pending poll timer (the only one this module schedules besides the
 *  200 ms subscribe report). Returns the delay it had been given. */
function firePoll(): number {
  const i = pending.findIndex((p) => p.ms !== 200);
  assert.ok(i >= 0, `no poll timer pending; had: ${pending.map((p) => p.ms).join(", ")}`);
  const [entry] = pending.splice(i, 1);
  entry.fn();
  return entry.ms;
}

// ── a scripted server ───────────────────────────────────────────────────────
let answer: () => Promise<unknown> = async () => ({ seq: 0, resync: false, frames: [] });
/** Non-null when the next poll should be answered with a non-2xx rather than a body. */
let refusal: number | null = null;
/** True when the next poll should never be answered, as a connection a panel's network dropped mid-request. */
let hangNext = false;

// ── a driveable monotonic clock ─────────────────────────────────────────────
// The client measures its round trip with `performance.now()` and hands half of
// it to the page's clock, so a case that wants to assert on the correction has
// to be able to spend time on each leg. Installed before api.ts is imported for
// the same reason the timers are.
let perfNow = 1000;
(globalThis as { performance?: unknown }).performance = { now: () => perfNow };
/** Milliseconds each leg of a poll costs. Zero unless a case sets it. */
let legMs = 0;
/** Milliseconds PARSING the body costs, charged only by `json()` — which is what
 *  a real `Response.json()` does, and the reason the client does not use it. */
let parseMs = 0;

/** What a poll is answered with, as the scripted server stands. The first poll goes out when api.ts
 *  is imported, so the network is in place before that. */
async function polled(): Promise<unknown> {
  // A connection that is never answered: the network rejects it when the caller aborts its signal.
  if (hangNext) {
    hangNext = false;
    return new Promise(() => {});
  }
  if (refusal !== null) {
    const status = refusal;
    refusal = null;
    // A real non-2xx: `ok` is false and the body is NOT a frame list. The client
    // must reject it on the status, not discover it by parsing.
    return reply(status, { error: "unavailable" });
  }
  perfNow += legMs; // the request leg
  const body = await answer();
  const res = new Response(JSON.stringify(body));
  // Reading it costs what a browser's does: the leg, and for json() the parse as well.
  res.text = async () => {
    perfNow += legMs; // the response leg, and nothing else
    return JSON.stringify(body);
  };
  res.json = async () => {
    perfNow += legMs + parseMs; // the leg AND the parse, as a browser's does
    return body;
  };
  return res;
}
// The first poll asks for a snapshot; the ones after carry where the client got to.
const net = fakeNetwork({ "GET /api/events/poll?cid": polled, "GET /api/events/poll?cid&since": polled });

/** The address of each request, in order. */
const requests = () => net.requests.map((r) => r.url);
/** The channels of each subscribe report, in order. */
const reported = () => net.sent("POST /api/events/subscribe").map((r) => (r.body as { channels: string[] }).channels);

function serves(body: unknown): void {
  answer = async () => body;
}
function fails(): void {
  answer = async () => {
    throw new Error("network down");
  };
}
function refuses(status: number): void {
  refusal = status;
}

/** Let every already-resolved promise settle. setImmediate is untouched. */
const flush = () => new Promise((r) => setImmediate(r));

/** An arbitrary epoch for "true server time", which the scripted server reports
 *  as `EPOCH + perfNow` — server time and the monotonic counter advance together,
 *  so the only thing that can put the client's clock wrong is the delivery delay. */
const EPOCH = Date.UTC(2026, 8, 20, 15, 0, 0);

// Imported AFTER the stubs: api.ts starts polling at module scope.
const { onNotification } = await import("./api.js");
const { serverClock } = await import("./server-clock.js");
await flush();

after(() => {
  mock.restoreAll();
  teardown();
});

// The failure backoff is jittered (withJitter); every case reads it exact, with no
// jitter, unless it sets its own draw.
let jitterDraw = 0;
beforeEach(() => {
  jitterDraw = 0;
  mock.method(Math, "random", () => jitterDraw);
});

/** Only the poll requests, in order. */
const polls = () => requests().filter((r) => r.startsWith("/api/events/poll"));

describe("?transport=poll", () => {
  test("opens no EventSource, even once something subscribes", () => {
    const off = onNotification("pco:live", () => {});
    assert.equal(
      eventSourcesOpened,
      0,
      "a page on the polling transport that also holds a stream pays for both and is a minute behind on one",
    );
    off();
  });

  test("the first poll asks for a snapshot, with this client's id", () => {
    const first = polls()[0];
    assert.ok(first?.includes("cid="), `expected a cid on the first poll, got: ${first}`);
    assert.ok(!first.includes("since="), `the first poll must ask for a snapshot, got: ${first}`);
  });

  test("delivers a frame to a subscriber and carries the position forward", async () => {
    const seen: unknown[] = [];
    const off = onNotification("pco:live", (payload) => seen.push(payload));

    serves({ seq: 7, resync: false, frames: [{ channel: "pco:live", data: { mode: "item", label: "Welcome" } }] });
    firePoll();
    await flush();

    assert.deepEqual(seen, [{ mode: "item", label: "Welcome" }]);

    serves({ seq: 9, resync: false, frames: [] });
    firePoll();
    await flush();
    const last = polls().at(-1) ?? "";
    assert.ok(last.includes("since=7"), `the client must resume from where it got to, got: ${last}`);
    off();
  });

  test("drops its position when the server says it has rotated past us", async () => {
    serves({ seq: 40, resync: true, frames: [{ channel: "server:hello", data: { version: "9.9.9" } }] });
    firePoll();
    await flush();

    serves({ seq: 41, resync: false, frames: [] });
    firePoll();
    await flush();
    const last = polls().at(-1) ?? "";
    assert.ok(
      !last.includes("since="),
      `after a resync the client must ask for a fresh snapshot, not resume from a seq whose predecessors it never saw: ${last}`,
    );
  });

  test("caches a hydrated channel from a snapshot frame, for a subscriber that mounts later", async () => {
    serves({ seq: 50, resync: false, frames: [{ channel: "obs:status", data: { recording: true } }] });
    firePoll();
    await flush();

    const seen: Array<[unknown, boolean]> = [];
    const off = onNotification("obs:status", (payload, replayed) => seen.push([payload, replayed]));
    await flush();
    assert.deepEqual(
      seen,
      [[{ recording: true }, true]],
      "a poll frame must seed the replay cache the same way a stream hydrate does",
    );
    off();
  });

  test("delivers one copy per subscriber, not one per listener", async () => {
    const a: unknown[] = [];
    const b: unknown[] = [];
    const offA = onNotification("spl:metrics", (p) => a.push(p));
    const offB = onNotification("spl:metrics", (p) => b.push(p));

    serves({ seq: 60, resync: false, frames: [{ channel: "spl:metrics", data: { db: 72 } }] });
    firePoll();
    await flush();

    assert.equal(a.length, 1, "two subscribers on one channel must not each see the frame twice");
    assert.equal(b.length, 1);
    offA();
    offB();
  });

  test("an unsubscribed handler stops receiving", async () => {
    const seen: unknown[] = [];
    const off = onNotification("reaper:status", (p) => seen.push(p));
    off();
    serves({ seq: 70, resync: false, frames: [{ channel: "reaper:status", data: { recording: false } }] });
    firePoll();
    await flush();
    assert.deepEqual(seen, [], "an unsubscribed handler that keeps firing is a leak and a double render");
  });

  test("backs off a failing server and recovers", async () => {
    // Steady state first, so the doubling below starts from a known delay.
    serves({ seq: 80, resync: false, frames: [] });
    firePoll();
    await flush();
    const baseline = pending.find((p) => p.ms !== 200)?.ms;
    assert.equal(baseline, 2000, "a healthy poll asks again in two seconds");

    fails();
    firePoll();
    await flush();
    assert.equal(
      pending.find((p) => p.ms !== 200)?.ms,
      4000,
      "a display left against a stopped server must not ask every two seconds for as long as it is down",
    );

    fails();
    firePoll();
    await flush();
    assert.equal(pending.find((p) => p.ms !== 200)?.ms, 8000);

    refuses(503);
    firePoll();
    await flush();
    assert.equal(
      pending.find((p) => p.ms !== 200)?.ms,
      16_000,
      "a non-2xx answer is a failure too — a 503 body is not a frame list",
    );

    serves({ seq: 81, resync: false, frames: [] });
    firePoll();
    await flush();
    assert.equal(
      pending.find((p) => p.ms !== 200)?.ms,
      2000,
      "a recovered server must be polled at the normal cadence again, not left on a 16 s delay",
    );
  });

  test("caps the backoff below the server's 30 s client expiry", async () => {
    for (let i = 0; i < 12; i++) {
      fails();
      firePoll();
      await flush();
    }
    assert.equal(
      pending.find((p) => p.ms !== 200)?.ms,
      20_000,
      "a ceiling at or above the server's 30 s TTL expires the client every cycle, " +
        "discarding the channel filter with nothing to re-report it",
    );
    serves({ seq: 90, resync: false, frames: [] });
    firePoll();
    await flush();
  });

  test("a failing server's first retry is jittered below the bare delay, and the cap still holds", async () => {
    serves({ seq: 85, resync: false, frames: [] });
    firePoll();
    await flush();
    jitterDraw = 0.5;
    fails();
    firePoll();
    await flush();
    const first = pending.find((p) => p.ms !== 200)?.ms ?? 0;
    assert.equal(first, 3000, "a failed poll was retried at the bare 4 s delay, so every display retries in lockstep");

    jitterDraw = 0.999_999;
    for (let i = 0; i < 12; i++) {
      fails();
      firePoll();
      await flush();
    }
    const capped = pending.find((p) => p.ms !== 200)?.ms ?? 0;
    assert.ok(capped <= 20_000 && capped >= 10_000, `the jittered backoff left the 10-20 s band: ${capped}`);

    jitterDraw = 0.5;
    serves({ seq: 86, resync: false, frames: [] });
    firePoll();
    await flush();
    assert.equal(pending.find((p) => p.ms !== 200)?.ms, 2000, "a healthy poll must keep its exact cadence, not be jittered");
  });

  test("becoming visible polls at once, but does not undo a running backoff", async () => {
    // A kiosk tab that flips on a screensaver would otherwise drop a 20 s
    // backoff to 2 s on every flip, hammering a server that is still down —
    // which is what the backoff exists to prevent. Becoming visible says
    // nothing about whether the server came back; one immediate attempt is the
    // right amount of optimism.
    fails();
    firePoll();
    await flush();
    fails();
    firePoll();
    await flush();
    const backedOff = pending.find((p) => p.ms !== 200)?.ms ?? 0;
    assert.equal(backedOff, 8000, "premise: two failures have backed the loop off");

    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(firePoll(), 0, "a visible tab must collect immediately rather than wait out its interval");
    fails();
    await flush();

    // Carried on from where it was, not restarted: 8 s doubles to 16 s. A reset
    // would show 4 s here, having gone back to the 2 s base.
    assert.equal(
      pending.find((p) => p.ms !== 200)?.ms,
      16_000,
      "the backoff restarted on a visibility flip, so a screensaver would hammer a server that is still down",
    );

    serves({ seq: 200, resync: false, frames: [] });
    firePoll();
    await flush();
    fireReport();
  });

  test("re-reports the channel set on a resync", async () => {
    // One cause of a resync is the server having expired this cid, which
    // discards the channel filter it was holding. Nothing else sends it again:
    // reportChannels fires only when a subscription changes, and none has.
    const off = onNotification("pco:live", () => {});
    fireReport(); // drain the report this subscribe armed
    // Reports go one at a time, so let it settle (and any trailing one it was
    // holding back go out) before counting.
    await flush();
    const before = net.sent("POST /api/events/subscribe").length;

    serves({ seq: 300, resync: true, frames: [] });
    firePoll();
    await flush();

    assert.ok(fireReport(), "a resync must arm a fresh channel report");
    await flush();
    assert.equal(
      net.sent("POST /api/events/subscribe").length,
      before + 1,
      "without this the client silently receives every channel on the box, metrics firehose included",
    );
    off();
    fireReport();
  });

  test("asks for a history list's removal channel once a frame of it is cached, though nothing reads that list", async () => {
    // A snapshot is not a resync and changes no subscription, so nothing else
    // would report again: the panel would never hear the removal that makes
    // the cached frame stale, and would replay the removed record.
    const off = onNotification("pco:live", () => {});
    fireReport();
    await flush();
    serves({ seq: 400, resync: false, frames: [{ channel: "attendance:history", data: { serviceKey: "st:p" } }] });
    firePoll();
    await flush();
    assert.ok(fireReport(), "no report was armed when a frame a removal can clear was cached");
    await flush();
    assert.ok(reported().at(-1)?.includes("attendance:removed"), `the panel did not ask for the removal channel: ${JSON.stringify(reported().at(-1))}`);

    serves({ seq: 401, resync: false, frames: [{ channel: "attendance:removed", data: { serviceKey: "st:p" } }] });
    firePoll();
    await flush();
    const seen: unknown[] = [];
    const offLate = onNotification("attendance:history", (p) => seen.push(p));
    await flush();
    assert.deepEqual(seen, [], "a subscriber mounting after the removal was handed the removed record");
    off();
    offLate();
    fireReport();
  });

  test("subtracts half the round trip, so the panel's clock is not a delivery behind", async () => {
    // THE bug this transport had. `pco:live` carries a `serverNow` stamped when
    // the frame was BROADCAST, and on this transport a frame can sit in the
    // server's buffer for the whole two-second interval before anyone collects
    // it — so a client reading its offset off a frame ran that far behind, for
    // ever. The Ultritouch panel measured exactly two seconds. `now` on the poll
    // response is stamped as the answer is sent, and the client knows what the
    // round trip cost because it issued the request.
    serverClock.reset();
    legMs = 400; // 800 ms round trip, split evenly
    // And a slow parse, which is what a resync costs: the whole StageState. It is
    // charged by `json()` only — the client reads the body as text and stamps the
    // arrival before parsing, so this must not reach the measurement at all.
    parseMs = 600;
    answer = async () => ({ now: EPOCH + perfNow, seq: 400, resync: false, frames: [] });
    firePoll();
    await flush();

    const offBy = serverClock.now() - (EPOCH + perfNow);
    assert.ok(
      serverClock.synced(),
      "the poll answer carried a server timestamp and the client ignored it",
    );
    assert.ok(
      Math.abs(offBy) <= 5,
      `the clock is ${offBy}ms off the server. Without the round-trip correction it sits ${-legMs}ms behind; ` +
        `with the body read by res.json() it sits ${-parseMs / 2}ms behind, because the parse lands in both the ` +
        `measured round trip and the arrival instant and the two do not cancel`,
    );

    legMs = 0;
    parseMs = 0;
    serves({ seq: 401, resync: false, frames: [] });
    firePoll();
    await flush();
  });

  test("a poll that never answers is aborted after the bound and the next one is scheduled", async () => {
    // Without a deadline the awaited fetch never settles: pollInFlight stays set, the finally
    // never schedules again, and the panel is frozen on its last frame until someone reloads it.
    // This is the transport for browsers that drop connections, so it is not a theory.
    const before = polls().length;
    hangNext = true;
    firePoll();
    await flush();
    assert.equal(polls().length, before + 1, "premise: the poll went out");
    const i = pending.findIndex((p) => p.ms === 15_000);
    assert.ok(i >= 0, `no 15 s deadline armed on the poll; pending: ${pending.map((p) => p.ms).join(", ")}`);
    const [deadline] = pending.splice(i, 1);
    deadline.fn();
    await flush();
    assert.ok(
      pending.some((p) => p.ms !== 200 && p.ms !== 15_000),
      "the aborted poll did not schedule the next one",
    );
    assert.ok(!pending.some((p) => p.ms === 15_000), "the deadline timer was left armed after the poll finished");
    // A timeout is a failure like any other: it backs off rather than asking at once.
    assert.equal(pending.find((p) => p.ms !== 200)?.ms, 4000);

    serves({ seq: 500, resync: false, frames: [] });
    firePoll();
    await flush();
    assert.equal(pending.find((p) => p.ms !== 200)?.ms, 2000, "the loop did not recover after a timed-out poll");
  });
});
