// A ProPresenter group chip draws its colour only when it is a six-digit hex,
// the same gate chipText reads it by.
//
// The server builds colorHex from ProPresenter's numeric red, green and blue
// (propresenter-service.ts colorToHex), so today it is always `#rrggbb`. The
// field is typed `string`, though, and the chip put it into `background`
// unchecked while choosing its text colour through the check: anything else
// that ever fills it must not reach the style as CSS.
//
// What the chip looks like is not asserted (jsdom loads no stylesheet); this
// reads the inline style React writes.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, unmountAndTeardown } from "../test-dom.js";

const teardown = installRenderDom();

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { SectionChip } = await import("./stage-display-view.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

function background(colorHex: string): string {
  const { container } = render(React.createElement(SectionChip, { section: { name: "Chorus", colorHex } as ProSection }));
  return (container.querySelector("span") as HTMLElement).style.background;
}

test("a colour that is not a six-digit hex never reaches the chip's background", () => {
  for (const bad of ["url(http://example.invalid/x.png)", "red", "#abc", "rgb(1, 2, 3)"]) {
    const bg = background(bad);
    assert.ok(!bg.includes("url(") && !/^(red|#abc|rgb\(1, 2, 3\))$/.test(bg), `${bad} reached the style as ${JSON.stringify(bg)}`);
    cleanup();
  }
});

test("a six-digit hex is drawn, with or without its hash", () => {
  assert.equal(background("#1d9a8c"), "rgb(29, 154, 140)");
  cleanup();
  assert.equal(background("1d9a8c"), "rgb(29, 154, 140)");
});

test("black reads as the neutral outline, with or without its hash", () => {
  const neutral = background("#000000");
  cleanup();
  assert.equal(background("000000"), neutral);
  assert.ok(!neutral.includes("rgb(0, 0, 0)"), `black drew as black: ${neutral}`);
});
