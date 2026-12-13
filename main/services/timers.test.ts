import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";


import { captureConsole } from "./fixtures/capture-console.js";
import { MAX_TIMER_MS, armInterval, armTimeout, cleared, clearedInterval, trailing } from "./timers.js";

describe("trailing", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  test("a burst is one flush, at the end of the wait", () => {
    let flushed = 0;
    const t = trailing(250, () => (flushed += 1));
    assert.equal(t.schedule(), true, "the first call starts the wait");
    assert.equal(t.schedule(), false);
    assert.equal(t.schedule(), false);
    mock.timers.tick(249);
    assert.equal(flushed, 0);
    mock.timers.tick(1);
    assert.equal(flushed, 1);
  });

  test("nothing flushes with nothing scheduled, and a later call starts a new wait", () => {
    let flushed = 0;
    const t = trailing(100, () => (flushed += 1));
    mock.timers.tick(1000);
    assert.equal(flushed, 0);
    t.schedule();
    mock.timers.tick(100);
    assert.equal(t.schedule(), true);
    mock.timers.tick(100);
    assert.equal(flushed, 2);
  });

  test("cancel drops the wait and the pending work", () => {
    let flushed = 0;
    const t = trailing(100, () => (flushed += 1));
    t.schedule();
    t.cancel();
    mock.timers.tick(500);
    assert.equal(flushed, 0, "a cancelled wait must not flush");
    assert.equal(t.schedule(), true, "and the next call starts a fresh one");
  });

  test("a schedule made inside the flush starts the next wait", () => {
    let flushed = 0;
    const t: ReturnType<typeof trailing> = trailing(100, () => {
      flushed += 1;
      if (flushed === 1) t.schedule();
    });
    t.schedule();
    mock.timers.tick(100);
    mock.timers.tick(100);
    assert.equal(flushed, 2);
  });
});

describe("cleared and clearedInterval", () => {
  // Each kind goes through its own clear function, so a test that mocks only one of them still stops the other.
  test("each handle is cleared by its own function, and null comes back with or without one", (t) => {
    const clearTimeoutSpy = t.mock.method(globalThis, "clearTimeout", () => {});
    const clearIntervalSpy = t.mock.method(globalThis, "clearInterval", () => {});
    const timeout = { kind: "timeout" } as unknown as NodeJS.Timeout;
    const interval = { kind: "interval" } as unknown as NodeJS.Timeout;
    assert.equal(cleared(timeout), null);
    assert.equal(clearedInterval(interval), null);
    assert.deepEqual(clearTimeoutSpy.mock.calls.map((c) => c.arguments[0]), [timeout]);
    assert.deepEqual(clearIntervalSpy.mock.calls.map((c) => c.arguments[0]), [interval]);
    assert.equal(cleared(null), null);
    assert.equal(clearedInterval(null), null);
    assert.equal(clearTimeoutSpy.mock.calls.length, 1, "cleared(null) cleared something");
    assert.equal(clearIntervalSpy.mock.calls.length, 1, "clearedInterval(null) cleared something");
  });
});

// Node runs any delay over MAX_TIMER_MS as 1 ms. mock.timers does the same
// (3e9 fires after tick(1), measured on the Node this repo runs), so these
// fake-clock cases fail on a raw setTimeout or setInterval.
describe("armTimeout and armInterval", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval"] }));
  afterEach(() => mock.timers.reset());

  test("a one-shot longer than Node can hold fires once, at its deadline, and not before", () => {
    let fired = 0;
    armTimeout(() => (fired += 1), 3e9);
    mock.timers.tick(1);
    assert.equal(fired, 0, "fired at once: the delay overflowed to 1 ms");
    mock.timers.tick(3e9 - 2);
    assert.equal(fired, 0, "fired early");
    mock.timers.tick(1);
    assert.equal(fired, 1, "did not fire at its deadline");
    mock.timers.tick(10 * MAX_TIMER_MS);
    assert.equal(fired, 1, "fired again");
  });

  test("a long one-shot is stopped by cleared, like any timeout", () => {
    let fired = 0;
    const handle = armTimeout(() => (fired += 1), 5 * MAX_TIMER_MS);
    mock.timers.tick(2 * MAX_TIMER_MS);
    assert.equal(cleared(handle), null);
    mock.timers.tick(10 * MAX_TIMER_MS);
    assert.equal(fired, 0);
  });

  test("a negative delay runs on the next turn, and Infinity and NaN never, NaN with an error on /log", (t) => {
    const errors = captureConsole(t, "error");
    let past = 0;
    let never = 0;
    armTimeout(() => (past += 1), -5_000);
    const forever = armTimeout(() => (never += 1), Infinity);
    const broken = armTimeout(() => (never += 1), NaN);
    mock.timers.tick(0);
    assert.equal(past, 1, "a deadline already past did not run");
    mock.timers.tick(100 * MAX_TIMER_MS);
    assert.equal(never, 0, "an Infinity or NaN wait fired");
    cleared(forever);
    cleared(broken);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^\[timers\] a timeout was asked to wait NaN ms; it will not fire \(at .*timers\.test\.ts/);
  });

  test("a delay Node can hold is a plain timeout", () => {
    let fired = 0;
    armTimeout(() => (fired += 1), 250);
    mock.timers.tick(249);
    assert.equal(fired, 0);
    mock.timers.tick(1);
    assert.equal(fired, 1);
  });

  test("an interval outside its range runs at the nearer end, and says so", (t) => {
    const lines = captureConsole(t, "warn");
    let ticks = 0;
    const slow = armInterval(() => (ticks += 1), 3e9, { min: 100, max: 60_000, what: "test poll" });
    mock.timers.tick(1000);
    assert.equal(ticks, 0, "ran every millisecond: the cadence overflowed");
    mock.timers.tick(59_000);
    assert.equal(ticks, 1);
    clearedInterval(slow);
    const fast = armInterval(() => (ticks += 1), -1, { min: 100, max: 60_000, what: "test poll" });
    mock.timers.tick(1000);
    assert.equal(ticks, 11);
    clearedInterval(fast);
    assert.deepEqual(lines, [
      "[timers] test poll: every 3000000000 ms is outside 100..60000 ms; running every 60000 ms",
      "[timers] test poll: every -1 ms is outside 100..60000 ms; running every 100 ms",
    ]);
    lines.length = 0;
    for (const odd of [Infinity, NaN]) {
      const slowest = armInterval(() => (ticks += 1), odd, { min: 100, max: 5_000, what: "odd poll" });
      mock.timers.tick(5_000);
      clearedInterval(slowest);
    }
    assert.equal(ticks, 13, "Infinity and NaN each ran once in 5 s, at the slowest allowed");
    assert.deepEqual(lines, [
      "[timers] odd poll: every Infinity ms is outside 100..5000 ms; running every 5000 ms",
      "[timers] odd poll: every NaN ms is outside 100..5000 ms; running every 5000 ms",
    ]);
  });
});

