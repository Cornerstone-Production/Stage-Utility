// Tests for the shared integration lifecycle.
//
// This class now sits under every LAN integration, so a regression here breaks
// all of them at once — and the failure mode is silent (an integration that
// stops retrying, or one that retries in a hot loop against gear that is simply
// powered off). The properties pinned below are the ones the services rely on.

import assert from "node:assert/strict";
import { test, describe, beforeEach, afterEach, type TestContext } from "node:test";

import { addBroadcastListener, setSubscriberCheck } from "./broadcaster.js";
import { StatusIntegration, type ConnState } from "./integration-base.js";
import { serviceWindow, DEFAULT_RECONNECT_SCHEDULE } from "./service-window.js";

interface Dto { connected: boolean; value: number }
const OFFLINE: Dto = { connected: false, value: 0 };

/** A StatusIntegration whose connect() succeeds or fails on command. */
class Fake extends StatusIntegration<Dto> {
  attempts = 0;
  shouldFail = false;
  ready = true;
  torn = 0;

  constructor(channel = "fake:status") { super("fake", channel, OFFLINE); }

  protected get configured(): boolean { return this.ready; }
  protected override teardown(): void { this.torn++; }

  protected async connect(): Promise<void> {
    this.attempts++;
    if (this.shouldFail) {
      this.report("error", "nope");
      this.goOffline();
      this.scheduleReconnect();
      return;
    }
    this.resetBackoff();
    this.report("connected", "ok");
    this.emit({ connected: true, value: this.attempts });
  }

  // Surface protected bits the tests need to observe.
  get runNow(): number { return this.run; }
  isCurrent(run: number): boolean { return this.current(run); }
  callRestart(): void { this.restart(); }
  say(line: string, kind?: string): void { this.noteOutage(line, kind); }
  healthy(): void { this.resetBackoff(); }
  retry(): void { this.scheduleReconnect(); }
  callScheduleIn(ms: number, run?: number): void { this.scheduleIn(ms, run); }
  retryFor(run: number): void { this.scheduleReconnect(run); }
  nextDelay(): number { return this.nextReconnectDelayMs(); }
  stopTimers(): void { this.clearReconnect(); }
}

describe("ConnectionLifecycle", () => {
  beforeEach(() => {
    serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
    // An active window keeps delays at the 2-min cap — long enough that no
    // retry fires during a test, so these assertions never race a timer.
    const now = Date.now();
    serviceWindow.setWindows([{ open: now - 60_000, close: now + 600_000 }]);
  });

  test("start() connects when configured", async () => {
    const f = new Fake();
    f.start();
    await Promise.resolve();
    assert.equal(f.attempts, 1);
    f.stop();
  });

  test("start() is a no-op when not configured", async () => {
    const f = new Fake();
    f.ready = false;
    f.start();
    await Promise.resolve();
    assert.equal(f.attempts, 0, "an unconfigured integration must not dial out");
  });

  test("start() is idempotent — a second call does not double-connect", async () => {
    const f = new Fake();
    f.start();
    f.start();
    await Promise.resolve();
    assert.equal(f.attempts, 1);
    f.stop();
  });

  test("stop() runs the subclass teardown", () => {
    const f = new Fake();
    f.start();
    f.stop();
    assert.equal(f.torn, 1);
  });

  test("scheduleReconnect does nothing once stopped", async () => {
    const f = new Fake();
    f.shouldFail = true;
    f.start();
    await Promise.resolve();
    const after = f.attempts;
    f.stop();
    f.callScheduleIn(1); // must be ignored — not running
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.attempts, after, "a stopped integration must never reconnect");
  });

  test("a replaced run cannot arm the timer of the run that replaced it", async () => {
    // A connect() that awaits and then schedules without checking current(run)
    // itself: the base refuses for it.
    const f = new Fake();
    f.start();
    await Promise.resolve();
    const old = f.runNow;
    f.callRestart();
    await Promise.resolve();
    const after = f.attempts;
    f.retryFor(old);
    f.callScheduleIn(1, old);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.attempts, after, "a replaced run armed a retry on the new run");
    f.stop();
  });

  test("scheduleIn replaces the pending timer rather than stacking one", async () => {
    const f = new Fake();
    f.start();
    await Promise.resolve();
    f.callScheduleIn(5);
    f.callScheduleIn(5);
    f.callScheduleIn(5);
    await new Promise((r) => setTimeout(r, 40));
    // Exactly one further connect, not three — this is what keeps REAPER's poll
    // from multiplying every time it reconnects.
    assert.equal(f.attempts, 2, `expected one queued retry, got ${f.attempts - 1}`);
    f.stop();
  });

  test("a successful connect resets the back-off", async () => {
    const f = new Fake();
    f.shouldFail = true;
    f.start();
    await Promise.resolve();
    // The delay is how the counter shows: 3 s doubled once for one failure.
    assert.equal(f.nextDelay(), 6000, "one failure recorded");

    f.shouldFail = false;
    f.stopTimers();
    f.callScheduleIn(1);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(f.nextDelay(), 3000, "a success must clear the back-off counter");
    f.stop();
  });

  test("a run captured before a restart is not current after it, though `running` is", () => {
    // restart() is stop() then start() in one tick, so `running` cannot tell a
    // read started before it from one started after. The run can.
    const f = new Fake();
    f.shouldFail = true;
    try {
      f.start();
      const before = f.runNow;
      assert.equal(f.isCurrent(before), true);
      f.callRestart();
      assert.equal(f.isCurrent(before), false, "a read from before the restart still counted as current");
      assert.equal(f.isCurrent(f.runNow), true);
    } finally {
      f.stop();
    }
    assert.equal(f.isCurrent(f.runNow), false, "a stopped integration has no current run");
  });

  test("repeat reports of the same state are suppressed", async () => {
    const seen: ConnState[] = [];
    const f = new Fake();
    f.setConnectionListener((s) => seen.push(s));
    f.start();
    await Promise.resolve();
    f.stopTimers();
    f.callScheduleIn(1);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(seen, ["connected"], "a quiet retry loop must not spam the panel");
    f.stop();
  });

  test("a state change is reported", async () => {
    const seen: ConnState[] = [];
    const f = new Fake();
    f.setConnectionListener((s) => seen.push(s));
    f.start();
    await Promise.resolve();
    f.shouldFail = true;
    f.stopTimers();
    f.callScheduleIn(1);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(seen, ["connected", "error"]);
    f.stop();
  });
});

// What every integration's retries grow to, through the real scheduler, with no
// browser watching: the path a ProdCom box at an event Planning Center does not
// know about takes after it drops.
describe("the reconnect back-off an integration settles at", () => {
  beforeEach(() => {
    serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
    // Nobody watching. Unset, the check assumes a browser is, which forces the
    // 2-minute cap and would pass every case below for the wrong reason.
    setSubscriberCheck(() => false);
  });
  afterEach(() => setSubscriberCheck(() => true));

  /** The delay after forty failures in a row, long past any ramp. */
  const settled = (f: Fake) => {
    let d = 0;
    for (let i = 0; i < 40; i++) d = f.nextDelay();
    return d;
  };

  test("is 2 minutes with no service window known", () => {
    serviceWindow.setWindows([]);
    assert.equal(settled(new Fake()), 120_000);
  });

  test("is the idle ceiling when the next service is a day off", () => {
    const now = Date.now();
    serviceWindow.setWindows([{ open: now + 24 * 3600_000, close: now + 25 * 3600_000 }]);
    assert.equal(settled(new Fake()), 30 * 60_000);
  });

  test("is 2 minutes when the next service is a day off but a browser is watching", () => {
    const now = Date.now();
    serviceWindow.setWindows([{ open: now + 24 * 3600_000, close: now + 25 * 3600_000 }]);
    setSubscriberCheck((channel) => channel === "fake:status");
    assert.equal(settled(new Fake()), 120_000);
  });
});

describe("StatusIntegration", () => {
  beforeEach(() => {
    serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
    const now = Date.now();
    serviceWindow.setWindows([{ open: now - 60_000, close: now + 600_000 }]);
  });

  // getLatest() stamps the published version onto the snapshot it answers, so
  // these compare against the DTO plus its `rev`. See "publish ordering" below
  // for what the counter is for.
  test("getLatest starts at the OFFLINE snapshot", () => {
    assert.deepEqual(new Fake().getLatest(), { ...OFFLINE, rev: 0 });
  });

  test("getLatest reflects the last emit, so a new display hydrates immediately", async () => {
    const f = new Fake();
    f.start();
    await Promise.resolve();
    assert.deepEqual(f.getLatest(), { connected: true, value: 1, rev: 1 });
    f.stop();
  });

  test("stop() drops the snapshot back to OFFLINE", async () => {
    const f = new Fake();
    f.start();
    await Promise.resolve();
    f.stop();
    assert.deepEqual(
      f.getLatest(),
      { ...OFFLINE, rev: 2 },
      "a stopped integration must not look connected",
    );
  });

  test("goOffline does not re-broadcast when already offline", async () => {
    // Guards against spraying an identical offline snapshot onto the SSE channel
    // on every failed retry while gear is powered down all week. Counting the
    // broadcasts is the only way to see this — the snapshot itself is unchanged
    // either way, so comparing getLatest() would pass even when it regressed.
    const sent: unknown[] = [];
    addBroadcastListener((channel, payload) => {
      if (channel === "fake:status") sent.push(payload);
    });

    const f = new Fake();
    f.shouldFail = true;
    f.start();
    await Promise.resolve(); // one failed connect -> goOffline, already offline
    f.stop(); // stop() -> goOffline again, still offline

    assert.deepEqual(sent, [], "an already-offline integration must broadcast nothing");
  });

  test("a connected integration does broadcast when it drops offline", async () => {
    const sent: unknown[] = [];
    addBroadcastListener((channel, payload) => {
      if (channel === "drop:status") sent.push(payload);
    });

    const f = new Fake("drop:status");
    f.start();
    await Promise.resolve(); // connects -> emits connected
    f.stop(); // -> goOffline emits OFFLINE

    assert.equal(sent.length, 2, "expected a connected snapshot then an offline one");
    assert.deepEqual(sent[1], { ...OFFLINE, rev: 2 });
  });
});

describe("the outage log the base keeps", () => {
  /** A started Fake whose own connect() stays out of the way, and its [fake] lines. */
  function started(t: TestContext): { f: Fake; lines: string[] } {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const lines: string[] = [];
    const { warn, log } = console;
    const keep = (...a: unknown[]) => {
      const line = a.map(String).join(" ");
      if (line.startsWith("[fake]")) lines.push(line);
    };
    console.warn = keep;
    console.log = keep;
    const f = new Fake();
    f.start();
    t.after(() => {
      console.warn = warn;
      console.log = log;
      f.stop();
    });
    lines.length = 0;
    return { f, lines };
  }

  test("a different failure inside one outage is news; the same one again is not", (t) => {
    const { f, lines } = started(t);
    f.say("refused", "refused");
    f.say("refused", "refused");
    f.say("timed out", "timeout");
    f.say("refused", "refused");
    assert.deepEqual(lines, ["[fake] refused", "[fake] timed out"]);
  });

  test("stop() cancels a recovery that has not been said yet", (t) => {
    const { f, lines } = started(t);
    f.say("refused");
    f.healthy(); // arms the settle check
    f.stop();
    t.mock.timers.tick(10 * 60_000);
    assert.deepEqual(lines, ["[fake] refused"], "a stopped integration announced a recovery");
  });

  test("a success after a retry gap as long as the window is not a recovery until it has held", (t) => {
    const { f, lines } = started(t);
    f.say("refused");
    t.mock.timers.tick(10 * 60_000); // a long back-off
    f.healthy();
    f.say("refused"); // and down again before it held
    assert.deepEqual(lines, ["[fake] refused"], "a flap after a long back-off was a recovery and a new outage");
  });

  test("a retry cancels a pending recovery, though no failure was said", (t) => {
    // A socket the far end closes cleanly says no failure; it just retries.
    const { f, lines } = started(t);
    f.shouldFail = true; // the retries fail quietly from here
    f.say("refused");
    f.healthy();
    f.retry();
    t.mock.timers.tick(3 * 60_000);
    assert.deepEqual(lines, ["[fake] refused"], "a connection that dropped was announced as recovered");
  });

  test("start() forgets the outage, so the first failure after a restart is said again", (t) => {
    const { f, lines } = started(t);
    f.say("refused");
    f.say("refused");
    f.callRestart();
    f.say("refused");
    assert.deepEqual(lines, ["[fake] refused", "[fake] refused"]);
  });
});
