// The Date widget: which words it draws, in the app's zone, and which face they take.
//
// Rendered through ObjectContent, the path a display takes. The two zones sit either
// side of UTC, so no host zone can satisfy both.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { ObjectContent } = await import("./layout-renderer.js");
const { makeRenderCtx } = await import("./test-render-ctx.js");
const { setDisplayTimeZone } = await import("../lib/clock-format.js");

after(() => {
  cleanup();
  teardown();
});
afterEach(() => setDisplayTimeZone(null));

/** 20:45:30 UTC on Fri 14 Aug: still Friday in Los Angeles, already Saturday the 15th in Auckland. */
const NOW = Date.parse("2026-08-14T20:45:30.000Z");

/** The lines drawn, and the text set in the numerals' face. */
function draw(config: Record<string, unknown>, now = NOW): { lines: string[]; mono: string | null } {
  cleanup();
  const o = { id: "o1", x: 0, y: 0, w: 0.2, h: 0.1, z: 1, config: { type: "date", ...config }, style: {} } as never;
  const { container } = render(React.createElement(ObjectContent as never, { o, ctx: makeRenderCtx({ now }) }));
  const blocks = [...container.querySelectorAll<HTMLElement>("[data-readout-value] > span > span")];
  return {
    lines: blocks.length ? blocks.map((b) => b.textContent ?? "") : [(container.textContent ?? "").trim()],
    mono: container.querySelector<HTMLElement>("span[style*='--font-mono']")?.textContent ?? null,
  };
}

describe("the Date object", () => {
  test("reads the app's zone, on either side of UTC", () => {
    setDisplayTimeZone({ timezone: "America/Los_Angeles" });
    assert.deepEqual(draw({}).lines, ["Friday", "Aug 14"]);
    setDisplayTimeZone({ timezone: "Pacific/Auckland" });
    assert.deepEqual(draw({}).lines, ["Saturday", "Aug 15"]);
  });

  test("turns over at midnight in the zone", () => {
    setDisplayTimeZone({ timezone: "Pacific/Auckland" });
    const midnight = Date.parse("2026-08-14T12:00:00.000Z");
    assert.deepEqual(draw({}, midnight - 1000).lines, ["Friday", "Aug 14"]);
    assert.deepEqual(draw({}, midnight).lines, ["Saturday", "Aug 15"]);
  });

  test("draws each choice, and only a date that is digits alone takes the numerals' face", () => {
    setDisplayTimeZone({ timezone: "America/Los_Angeles" });
    const cases: [Record<string, unknown>, string[], string | null][] = [
      [{ weekday: "short", month: "long", showYear: true }, ["Fri", "August 14, 2026"], null],
      [{ month: "numeric" }, ["Friday", "8/14"], "8/14"],
      [{ weekday: "off" }, ["Aug 14"], null],
      [{ weekday: "off", month: "numeric", showYear: true }, ["8/14/2026"], "8/14/2026"],
      [{ lines: "one" }, ["Friday, Aug 14"], null],
      [{ lines: "one", weekday: "short", month: "numeric" }, ["Fri, 8/14"], null],
      [{ lines: "one", weekday: "off", month: "numeric" }, ["8/14"], "8/14"],
    ];
    for (const [config, lines, mono] of cases) assert.deepEqual(draw(config), { lines, mono }, JSON.stringify(config));
  });

  test("a hand-edited word it does not know draws the default instead of throwing", () => {
    setDisplayTimeZone({ timezone: "America/Los_Angeles" });
    assert.deepEqual(draw({ lines: "three", weekday: "loud", month: 12 }).lines, ["Friday", "Aug 14"]);
  });
});
