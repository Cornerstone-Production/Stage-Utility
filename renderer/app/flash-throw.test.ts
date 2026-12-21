// A highlight that throws must not leave the flash target pending.
//
// Its own file because `pending` is module state: the loops other flash tests
// leave running give up and clear it, which hides a throw that does not.

import { strict as assert } from "node:assert";
import { after, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();

const { flashTarget, pendingFlashTarget } = await import("./flash.js");

after(() => teardown());

test("a highlight that throws still clears the pending target", async () => {
  const el = document.createElement("div");
  el.setAttribute("data-flash-id", "throws");
  (el as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {
    throw new Error("scroll refused");
  };
  document.body.appendChild(el);
  // The throw escapes the animation frame by design (nothing here swallows it);
  // keep it from being reported as the test's own failure.
  window.addEventListener("error", (e) => e.preventDefault());
  flashTarget("throws");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(pendingFlashTarget(), null, "a throw left the next mounting listener revealing a stale target");
});
