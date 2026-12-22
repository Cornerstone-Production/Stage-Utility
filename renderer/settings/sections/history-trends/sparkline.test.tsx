// The sparkline's path, pinned exactly: the "does not move" cases in
// trends-card.test.tsx read only the y of each point, and the one-value path is
// built apart from the many-value one.
import assert from "node:assert/strict";
import { after, afterEach, describe, test } from "node:test";

import { installRenderDom } from "../../../test-dom.js";

const teardown = installRenderDom();

const { render, cleanup } = await import("@testing-library/react");
const React = (await import("react")).default;
const { Sparkline } = await import("./sparkline.js");

afterEach(cleanup);
after(() => {
  cleanup();
  teardown();
});

function draw(values: number[]) {
  const r = render(React.createElement(Sparkline, { values, width: 120, height: 28, label: "x" }));
  const d = r.container.querySelector("[data-sparkline]")?.getAttribute("d") ?? null;
  const dot = r.container.querySelector("circle");
  return { d, cx: dot?.getAttribute("cx") ?? null, cy: dot?.getAttribute("cy") ?? null, empty: r.container.innerHTML === "" };
}

describe("the sparkline's path", () => {
  test("one value is a flat rule across the whole box, the dot in the middle", () => {
    assert.deepEqual(draw([900]), { d: "M0,14.0L120,14.0", cx: "60", cy: "14", empty: false });
  });

  test("several values are one point each, the dot on the newest", () => {
    assert.deepEqual(draw([100, 200, 300]), {
      d: "M0.0,26.0L60.0,14.0L120.0,2.0",
      cx: "120",
      cy: "2",
      empty: false,
    });
  });

  test("nothing finite draws nothing", () => {
    assert.equal(draw([Number.NaN]).empty, true);
    assert.equal(draw([]).empty, true);
  });
});
