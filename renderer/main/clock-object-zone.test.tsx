// The layout Clock object draws in the app's zone, with the object's own hour cycle.
//
// It read `getHours()`, the viewer's zone, while the projected-end readout in the
// same layout read the app's. A Pi kiosk running in UTC under a venue set to
// Chicago drew the wrong evening on the one object whose only job is the time.
//
// Two zones on opposite sides of UTC, so no host zone can satisfy both. Rendered
// through ObjectContent, the path a display takes.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { ObjectContent } = await import("./layout-renderer.js");
const { makeRenderCtx } = await import("./test-render-ctx.js");
const { setDisplayHourCycle, setDisplayTimeZone } = await import("../lib/clock-format.js");

after(() => {
  cleanup();
  teardown();
});
afterEach(() => {
  setDisplayHourCycle(null);
  setDisplayTimeZone(null);
});

/** 20:45:30 UTC on 14 Aug: 13:45:30 in Los Angeles (UTC-7), 08:45:30 the next morning in Auckland (UTC+12). */
const NOW = Date.parse("2026-08-14T20:45:30.000Z");

function draw(config: Record<string, unknown>): string {
  cleanup();
  const o = { id: "o1", x: 0, y: 0, w: 0.2, h: 0.1, z: 1, config: { type: "clock", ...config }, style: {} } as never;
  const { container } = render(React.createElement(ObjectContent as never, { o, ctx: makeRenderCtx({ now: NOW }) }));
  return (container.textContent ?? "").trim();
}

describe("the Clock object reads the app's zone", () => {
  test("24h, on either side of UTC", () => {
    setDisplayTimeZone({ timezone: "America/Los_Angeles" });
    assert.equal(draw({ format: "24h" }), "13:45:30");
    setDisplayTimeZone({ timezone: "Pacific/Auckland" });
    assert.equal(draw({ format: "24h" }), "08:45:30");
  });

  test("12h keeps its zero-padded hour and the meridiem toggle", () => {
    setDisplayTimeZone({ timezone: "America/Los_Angeles" });
    assert.equal(draw({ format: "12h" }), "01:45:30 PM");
    assert.equal(draw({ format: "12h", showMeridiem: false }), "01:45:30");
    assert.equal(draw({ format: "12h", showSeconds: false }), "01:45 PM");
    setDisplayTimeZone({ timezone: "Pacific/Auckland" });
    assert.equal(draw({ format: "12h" }), "08:45:30 AM");
  });

  test("unset zone follows the server's host zone, and an object with no format follows the app's cycle", () => {
    setDisplayTimeZone({ timezone: null, hostTimezone: "Pacific/Auckland" });
    setDisplayHourCycle("24h");
    assert.equal(draw({}), "08:45:30");
  });

  test("midnight in the zone is 00, not 24 and not 12", () => {
    setDisplayTimeZone({ timezone: "Pacific/Auckland" });
    const midnight = Date.parse("2026-08-14T12:00:05.000Z"); // 00:00:05 on the 15th in Auckland
    cleanup();
    const o = { id: "o1", x: 0, y: 0, w: 0.2, h: 0.1, z: 1, config: { type: "clock", format: "24h" }, style: {} } as never;
    const { container } = render(React.createElement(ObjectContent as never, { o, ctx: makeRenderCtx({ now: midnight }) }));
    assert.equal((container.textContent ?? "").trim(), "00:00:05");
  });
});
