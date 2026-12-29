// A stage plot printed from the dark app is white paper in dark ink, live text is a
// dark green in the light app only, and a variant on a type-scale class exists in
// the stylesheet.
//
// All were silent. `.stageplots-paper` redefined `--su-fg-soft` and
// `--su-fg-subtle`, but the legend reads them through `text-fg-soft` and
// `text-fg-subtle`, which resolve `--color-fg-soft: var(--su-fg-soft)` on :root,
// where the dark theme's value wins: near-white text on white paper. And
// `sm:text-caption1` was never emitted, because `text-caption1` is a plain rule in
// `@layer utilities` and Tailwind v4 makes a variant only of a utility it knows.
//
// This compiles the REAL styles.css with Tailwind and reads the cascade out of
// jsdom, so it is the cascade that is tested, not the source text. Not covered
// here, because jsdom loads no layout and evaluates no media query: that the paper
// prints dark in a browser, and that the item popover is 12px from `sm` up. Both
// were checked in Chromium (print media, dark theme).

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
  css = compiler.build(["text-fg-soft", "text-fg-subtle", "text-footnote", "sm:text-caption1", "text-live-11", "text-green-11"]);
});

/** What `text-fg-soft` and the like finally read, on an element of this class under <html class>. */
function resolved(htmlClass: string, elementClass: string, property: string): string {
  const dom = new JSDOM(`<style>${css}</style><html class="${htmlClass}"><body><div id="x" class="${elementClass}"></div></body></html>`);
  return dom.window.getComputedStyle(dom.window.document.getElementById("x")!).getPropertyValue(property).trim();
}

describe("a printed stage plot's ink, whatever the app theme", () => {
  // The three the paper redefines, each as the utility reads it.
  for (const token of ["--color-fg-soft", "--color-fg-subtle", "--color-surface-raised"]) {
    for (const theme of ["", "dark"]) {
      it(`${token} on the paper does not follow the ${theme || "light"} theme`, () => {
        const onPaper = resolved(theme, "stageplots-paper", token);
        const onPage = resolved(theme, "", token);
        assert.notEqual(onPaper, "", `${token} is not declared on .stageplots-paper`);
        assert.notEqual(onPaper, onPage, `${token} on the paper is the theme's own value (${onPage})`);
      });
    }
  }
});

describe("live text", () => {
  const live = (htmlClass: string, elementClass = "") => resolved(htmlClass, elementClass, "--color-live-11");

  it("is the light theme's green in the light app: the pale one is 1.4:1 on white", () => {
    assert.equal(live(""), resolved("", "", "--color-green-11"));
    assert.notEqual(live(""), live("dark"));
  });

  it("is the pale green in the dark app, on a kiosk, and on a kiosk surface in the light app", () => {
    for (const [where, value] of [["dark", live("dark")], ["kiosk", live("dark kiosk")], ["a kiosk surface", live("", "kiosk-surface")]]) {
      assert.equal(value, "#86efac", where);
    }
  });
});

describe("a variant on a type-scale class", () => {
  it("sm:text-caption1 is in the stylesheet, after the text-footnote it overrides", () => {
    const variant = css.indexOf(".sm\\:text-caption1");
    const base = css.indexOf(".text-footnote");
    assert.ok(base >= 0, "text-footnote is not in the stylesheet");
    assert.ok(variant > base, "sm:text-caption1 is missing, or comes before the .text-footnote it overrides");
  });
});
