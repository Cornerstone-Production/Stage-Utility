// useServerNow and useNow tick ON the second of their clock, not on the instant the page mounted.
//
// A setInterval counts from mount, so a clock that was exactly right changed its second up to a
// second late, by a different amount on every page load and every client. The poll transport's
// panels were the visible case: layout, dashboard, stage display and the rundown clocks all read
// useServerNow.
//
// Driven on node's mock timers, which move setTimeout and Date.now together, so a tick's value is
// the instant it fired at. With no server reading the page's clock is the host's, which is the
// mocked Date. NOT unit-tested: how the digits look, which needs a layout engine jsdom lacks.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test, mock } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup, act } = await import("@testing-library/react");
const { serverClock, useServerNow } = await import("./server-clock.js");
const { TICK_MARGIN_MS, tickOnBoundary, useNow } = await import("./use-now.js");

after(() => teardown());
afterEach(() => {
  cleanup();
  mock.timers.reset();
});

const SECOND = Date.UTC(2026, 8, 20, 15, 0, 0);

/** Every value a probe rendered, in order. */
function Probe({ seen, hook }: { seen: number[]; hook: () => number }) {
  const now = hook();
  seen.push(now);
  return null;
}

/** Move the mocked time on a millisecond at a time, so a timer a tick schedules is itself due inside
 *  the span, and let React render what the ticks set. */
const advance = (ms: number) =>
  act(async () => {
    for (let i = 0; i < ms; i++) mock.timers.tick(1);
  });

/** Offset of an instant past the second boundary before it. */
const pastBoundary = (ms: number) => ms % 1000;

describe("ticks land just after the boundary", () => {
  test("tickOnBoundary: first tick after the next boundary, and no creep over 60 ticks", () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: SECOND + 900 });
    const fired: number[] = [];
    const cancel = tickOnBoundary(Date.now, 1000, () => fired.push(Date.now()));
    for (let i = 0; i < 61_000; i++) mock.timers.tick(1);
    cancel();
    assert.ok(fired.length >= 60, `expected 60+ ticks, got ${fired.length}`);
    for (const [i, at] of fired.slice(0, 60).entries()) {
      const late = pastBoundary(at);
      assert.ok(
        late >= TICK_MARGIN_MS && late <= TICK_MARGIN_MS + 5,
        `tick ${i} fired ${late} ms past the second (aimed at ${TICK_MARGIN_MS})`,
      );
    }
  });

  test("tickOnBoundary: cancel stops the chain", () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: SECOND });
    let n = 0;
    const cancel = tickOnBoundary(Date.now, 1000, () => n++);
    mock.timers.tick(2500);
    cancel();
    const at = n;
    mock.timers.tick(5000);
    assert.equal(n, at, "a cancelled chain kept ticking");
  });

  test("useServerNow reads a new second within the margin of the server's second", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: SECOND + 900 });
    serverClock.reset();
    const seen: number[] = [];
    render(<Probe seen={seen} hook={() => useServerNow(1000)} />);
    for (let i = 0; i < 60; i++) await advance(1000);
    const ticks = seen.slice(1);
    assert.ok(ticks.length >= 59, `expected a render per second, got ${ticks.length}`);
    for (const [i, v] of ticks.entries()) {
      const late = pastBoundary(v);
      assert.ok(late < 2 * TICK_MARGIN_MS, `render ${i} read ${late} ms past the second; mounted at 900 it would read 900 on an interval`);
    }
  });

  test("useNow ticks on the boundary too", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: SECOND + 400 });
    const seen: number[] = [];
    render(<Probe seen={seen} hook={() => useNow(1000, Date.now)} />);
    for (let i = 0; i < 10; i++) await advance(1000);
    assert.ok(seen.length >= 10, `expected a render per second, got ${seen.length - 1}`);
    for (const v of seen.slice(1)) assert.ok(pastBoundary(v) < 2 * TICK_MARGIN_MS, `useNow read ${pastBoundary(v)} ms past the second`);
  });
});
