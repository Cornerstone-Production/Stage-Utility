// requestEditingTarget with two requests overlapping. A guard can be an unsaved-edits
// dialog, so a second click on the switcher can arrive while the first is still
// asking. The LAST click wins: the first request resolves false, as a refusal does,
// so its caller leaves the switcher where the later click put it.

import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

import { installRenderDom } from "../../test-dom.js";

const teardown = installRenderDom();
const { registerTargetGuard, requestEditingTarget, __setEditingTargetForTests } = await import("./editing-target.js");
after(() => teardown());

afterEach(() => {
  registerTargetGuard("slow", null);
  __setEditingTargetForTests(null);
});

const A = { serviceTypeId: "st-1", planId: "plan-a" };
const B = { serviceTypeId: "st-1", planId: "plan-b" };

test("a second request made while the first guard is still asking wins, and the first says no", async () => {
  let calls = 0;
  let release: () => void = () => {};
  // The first request's guard waits on a dialog; the second request's answers at once.
  registerTargetGuard("slow", () => {
    calls++;
    if (calls > 1) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      release = () => resolve(true);
    });
  });
  const first = requestEditingTarget(A);
  const second = requestEditingTarget(B);
  assert.equal(await second, true);
  release();
  assert.equal(await first, false, "the earlier click was told its target took effect after a later click replaced it");
});

test("a lone request still resolves true", async () => {
  registerTargetGuard("slow", async () => true);
  assert.equal(await requestEditingTarget(A), true);
});
