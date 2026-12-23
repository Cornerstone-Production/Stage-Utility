// dialog-close-touch-target.test.tsx — the shared dialog's X has a hit area bigger than the 16px it draws.
//
// Every DialogContent carries one close X. It drew 16px with no padding, so on a touch console it was a 16px
// target. It now has a 28px ::before hit area: the button's own box plus 12px up and 12px right, into the dialog's
// padding. A pseudo-element, so the drawn X, its focus ring and the layout do not move. Deliberately NOT the app's
// `touch-target`: that is a 44px box centred on the host, which reaches left and down over whatever sits under the X
// (the Companion button picker's Refresh button, the Enable switch in an integration's header) and would turn a tap
// on the corner of those into a close.
//
// NOT UNIT-TESTED, because jsdom loads no stylesheet and reports every box as 0: that the area really is 28px, that
// the ring still hugs the 16px icon, and that no neighbouring control in a dialog header loses a click. Those were
// driven in a browser, on beta's build and on this one (see the commit).
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, test } from "node:test";
import { compile } from "@tailwindcss/node";

import { installRenderDom, unmountAndTeardown } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, screen, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { DialogRoot, DialogContent, DialogTitle } = await import("./dialog.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

function closeClasses(): string[] {
  render(
    React.createElement(
      DialogRoot,
      { open: true },
      React.createElement(DialogContent, { "aria-describedby": undefined }, React.createElement(DialogTitle, null, "T")),
    ),
  );
  // The overlay and content portal to <body>; the X is the button named Close.
  return screen.getByRole("button", { name: "Close" }).className.split(/\s+/);
}

const HIT_AREA = ["before:absolute", "before:bottom-0", "before:left-0", "before:-right-3", "before:-top-3"];

test("the close X carries a 28px hit area, the button's box plus 12px up and 12px right", () => {
  const classes = closeClasses();
  for (const c of HIT_AREA) {
    assert.ok(classes.includes(c), `the close X lost \`${c}\`, part of its 28px hit area: ${classes.join(" ")}`);
  }
});

test("the close X does not take the centred touch-target, whose corners would steal a neighbour's taps", () => {
  assert.equal(closeClasses().includes("touch-target"), false, "`touch-target` is centred and 44px: it reaches over the Refresh button of the Companion picker and the Enable switch of an integration");
});

test("the hit area is a pseudo-element, never padding or a bigger button, so the focus ring and the icon stay put", () => {
  const classes = closeClasses();
  // Any chain of variant prefixes counts (`hover:p-2`, `sm:px-3`, `focus-visible:size-8`), except one naming the
  // pseudo-element: `before:`/`after:` classes size the ::before hit area, not the button. Split on the last `:`
  // outside brackets, so an arbitrary variant such as `[&:hover]:p-2` keeps its utility.
  const growsTheBox = classes.filter((c) => {
    const utility = c.split(/:(?![^[]*\])/).pop() ?? c;
    const variants = c.slice(0, c.length - utility.length);
    return /^!?(p[xytrbl]?-|size-|w-|h-|min-[wh]-|max-[wh]-|-?m[xytrbl]?-)/.test(utility) && !/(^|:)(before|after):/.test(variants);
  });
  assert.deepEqual(growsTheBox, [], "a class that resizes the button itself would redraw the focus ring around a bigger box");
});

test("every class of the hit area is one Tailwind emits, so a typo cannot pass as a style", async () => {
  const base = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const compiler = await compile(readFileSync(path.join(base, "styles.css"), "utf8"), { base, onDependency() {} });
  const built = compiler.build(closeClasses());
  for (const rule of [".before\\:absolute", ".before\\:bottom-0", ".before\\:left-0", ".before\\:-right-3", ".before\\:-top-3"]) {
    assert.ok(built.includes(rule), `Tailwind emitted no rule for ${rule}`);
  }
});

test("the pseudo-element keeps rendering: Tailwind's `before:` content is emitted and nothing sets it to none", async () => {
  const base = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const compiler = await compile(readFileSync(path.join(base, "styles.css"), "utf8"), { base, onDependency() {} });
  const built = compiler.build(closeClasses());
  // Only the button's own `.before\:*::before` utility rules: base and preflight rules elsewhere may say `content: none`.
  const rules = [...built.matchAll(/^\s*\.before\\:[^{}]*::before\s*\{([^{}]*)\}/gm)].map((m) => m[1]);
  assert.ok(rules.length >= HIT_AREA.length, `expected a ::before rule for each of ${HIT_AREA.length} classes, found ${rules.length}`);
  const css = rules.join("\n");
  assert.ok(css.includes("content: var(--tw-content)"), "the ::before rules no longer set `content: var(--tw-content)`, so the hit area is not generated");
  assert.equal(/--tw-content:\s*none|content:\s*none/.test(css), false, "a class on the close X sets the ::before content to none (`before:content-none`?), which stops the 28px hit area from rendering");
});
