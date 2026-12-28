// The retry schedule ConnectionLifecycle gives every LAN integration, pinned as
// it is: the delays a run of failures walks, where they stop, what puts them
// back to the start, that a stopped integration leaves nothing armed, that a
// second schedule replaces the first, and the lines an outage and its recovery
// write. integration-base.test.ts pins single steps; this walks whole runs.
//
// node:test's mock timers, Date included: the outage log and the service
// window both read the clock.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { setSubscriberCheck } from "./broadcaster.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { ConnectionLifecycle } from "./integration-base.js";
import { serviceWindow, DEFAULT_RECONNECT_SCHEDULE } from "./service-window.js";

const MIN = 60_000;

/** An integration whose connect() fails or answers on command, and which
 *  records every delay handed to scheduleIn. */
class Walker extends ConnectionLifecycle {
  connects = 0;
  failing = true;
  readonly delays: number[] = [];

  constructor() {
    super("walker", "walker:status");
  }

  protected override get configured(): boolean {
    return true;
  }

  protected async connect(): Promise<void> {
    this.connects++;
    if (this.failing) this.failAttempt(this.run, "the box did not answer", "Can't reach the box");
    else this.reachable("Connected");
  }

  protected override scheduleIn(delayMs: number, run?: number): void {
    this.delays.push(delayMs);
    super.scheduleIn(delayMs, run);
  }

  retry(): void {
    this.scheduleReconnect();
  }
}

/** Let the connect() a timer launched run to its end. */
const settle = () => new Promise<void>((r) => setImmediate(r));

/** Fire the pending retry (the last delay asked for) and let its connect() finish. */
async function fire(w: Walker): Promise<void> {
  mock.timers.tick(w.delays.at(-1)!);
  await settle();
}

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 20, 15) });
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  // Inside a service window: the active 2 minute cap applies.
  serviceWindow.setWindows([{ open: Date.now() - MIN, close: Date.now() + 24 * 60 * MIN }]);
  setSubscriberCheck(() => false);
});

afterEach(() => {
  mock.timers.reset();
  setSubscriberCheck(() => true);
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  serviceWindow.setWindows([]);
});

describe("an integration's reconnect back-off", () => {
  it("starts at 3 s, doubles per failure, and stops at the 2 minute active cap", async (t) => {
    captureConsole(t, "log", "warn");
    const w = new Walker();
    w.start();
    await settle();
    for (let i = 0; i < 7; i++) await fire(w);
    assert.deepEqual(w.delays, [3000, 6000, 12000, 24000, 48000, 96000, 120000, 120000]);
    assert.equal(w.connects, 8);
    w.stop();
  });

  it("stops at the dormant ceiling, not the active cap, when nothing is near and nobody watches", async (t) => {
    captureConsole(t, "log", "warn");
    serviceWindow.setWindows([{ open: Date.now() + 24 * 60 * MIN, close: Date.now() + 25 * 60 * MIN }]);
    const w = new Walker();
    w.start();
    await settle();
    for (let i = 0; i < 11; i++) await fire(w);
    assert.deepEqual(w.delays.slice(0, 4), [3000, 6000, 12000, 24000]);
    assert.deepEqual(w.delays.slice(-2), [30 * MIN, 30 * MIN]);
    w.stop();
  });

  it("is held to the active cap while its own channel is watched, though dormant", async (t) => {
    captureConsole(t, "log", "warn");
    serviceWindow.setWindows([{ open: Date.now() + 24 * 60 * MIN, close: Date.now() + 25 * 60 * MIN }]);
    setSubscriberCheck((channel) => channel === "walker:status");
    const w = new Walker();
    w.start();
    await settle();
    for (let i = 0; i < 8; i++) await fire(w);
    assert.deepEqual(w.delays.slice(-2), [120000, 120000]);
    w.stop();
  });

  it("goes back to 3 s after a good answer", async (t) => {
    captureConsole(t, "log", "warn");
    const w = new Walker();
    w.start();
    await settle();
    await fire(w);
    await fire(w);
    w.failing = false;
    await fire(w);
    w.failing = true;
    w.retry();
    assert.deepEqual(w.delays, [3000, 6000, 12000, 3000]);
    w.stop();
  });

  it("goes back to 3 s on a fresh start(), though stop() alone keeps the count", async (t) => {
    captureConsole(t, "log", "warn");
    const w = new Walker();
    w.start();
    await settle();
    await fire(w);
    w.stop();
    w.start();
    await settle();
    assert.deepEqual(w.delays, [3000, 6000, 3000]);
    w.stop();
  });

  it("leaves nothing armed once stopped", async (t) => {
    captureConsole(t, "log", "warn");
    const w = new Walker();
    w.start();
    await settle();
    await fire(w);
    const connects = w.connects;
    w.stop();
    mock.timers.tick(24 * 60 * MIN);
    await settle();
    assert.equal(w.connects, connects, "a retry fired after stop()");
    w.retry();
    mock.timers.tick(24 * 60 * MIN);
    await settle();
    assert.equal(w.connects, connects, "a stopped integration armed a retry");
  });

  it("replaces a pending retry with the later one, and counts both", async (t) => {
    captureConsole(t, "log", "warn");
    const w = new Walker();
    w.start();
    await settle();
    // One failure queued 3 s; a second schedule replaces it with 6 s.
    w.retry();
    assert.deepEqual(w.delays, [3000, 6000]);
    mock.timers.tick(3000);
    await settle();
    assert.equal(w.connects, 1, "the replaced 3 s retry still fired");
    mock.timers.tick(3000);
    await settle();
    assert.equal(w.connects, 2, "the replacing retry did not fire at 6 s");
    w.stop();
  });

  it("writes an outage once, then its recovery once it has held", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    const w = new Walker();
    w.start();
    await settle();
    for (let i = 0; i < 3; i++) await fire(w);
    w.failing = false;
    await fire(w);
    mock.timers.tick(2 * MIN);
    await settle();
    assert.deepEqual(lines, ["[walker] the box did not answer", "[walker] reachable again after 4 failed attempts (3 min)"]);
    w.stop();
  });
});
