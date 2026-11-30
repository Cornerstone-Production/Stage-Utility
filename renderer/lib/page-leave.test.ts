// flushOnPageLeave: every flusher runs when the page hides, even if one throws; the
// failure is rethrown, not eaten; and an unregistered flusher is never called.

import assert from "node:assert/strict";
import { after, test } from "node:test";

import { installDom } from "../test-dom.js";

const teardown = installDom();
after(() => teardown());

(globalThis as { fetch?: unknown }).fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
const { flushOnPageLeave } = await import("./api.js");

/** Fire pagehide and collect what the listener rethrew (jsdom reports it on window "error"). */
function hide(): unknown[] {
  const errors: unknown[] = [];
  const on = (e: Event) => { errors.push((e as ErrorEvent).error); e.preventDefault(); };
  window.addEventListener("error", on);
  window.dispatchEvent(new window.Event("pagehide"));
  window.removeEventListener("error", on);
  window.dispatchEvent(new window.Event("pageshow"));
  return errors;
}

test("a flusher that throws does not stop the others, and the failure still surfaces", () => {
  const ran: string[] = [];
  const offA = flushOnPageLeave(() => { ran.push("a"); throw new Error("a failed"); });
  const offB = flushOnPageLeave(() => { ran.push("b"); });
  const errors = hide();
  assert.deepEqual(ran, ["a", "b"], "the second flusher was skipped");
  assert.equal((errors[0] as Error | undefined)?.message, "a failed", "the failure was swallowed");
  offA();
  offB();
});

test("an unregistered flusher is not called", () => {
  let calls = 0;
  const off = flushOnPageLeave(() => { calls++; });
  off();
  hide();
  assert.equal(calls, 0);
});
