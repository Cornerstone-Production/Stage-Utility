// `.touch-target` must not override a position utility on the same element.
//
// Its `position: relative` (the anchor for the coarse-pointer ::after) lives in
// a utilities block that comes after the generated ones, so at equal
// specificity it beat `absolute`: the bar editor's remove badge
// (`touch-target absolute -right-2 -top-2`) rendered in flow instead of on the
// pill's corner.
//
// This compiles the REAL styles.css with Tailwind and reads the cascade out of
// jsdom, so it is the cascade that is tested, not the source text. Not covered
// here, because jsdom has no layout and no `(pointer: coarse)`: that the ::after
// hit area is still 44px. That was checked in a browser.

import assert from "node:assert/strict";
import { describe, it, before } from "node:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@tailwindcss/node";
import { JSDOM } from "jsdom";

const BASE = path.dirname(fileURLToPath(import.meta.url));

let css = "";

before(async () => {
  const compiler = await compile(readFileSync(path.join(BASE, "styles.css"), "utf8"), {
    base: BASE,
    onDependency() {},
  });
  css = compiler.build(["absolute", "fixed", "sticky", "relative"]);
});

function positionOf(classes: string): string {
  const dom = new JSDOM(`<style>${css}</style><div id="x" class="${classes}"></div>`);
  return dom.window.getComputedStyle(dom.window.document.getElementById("x")!).position;
}

describe("touch-target and position utilities", () => {
  for (const variant of ["touch-target", "touch-target-y", "touch-target-x"]) {
    for (const utility of ["absolute", "fixed", "sticky"]) {
      it(`${variant} keeps ${utility}`, () => {
        assert.equal(positionOf(`${variant} ${utility}`), utility);
      });
    }
    it(`${variant} alone is relative, the ::after's anchor`, () => {
      assert.equal(positionOf(variant), "relative");
    });
  }
});
