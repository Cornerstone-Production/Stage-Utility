// A repair error that carries a newline logs as ONE line.
//
// The boot-time record repair rethrows what it could not mend, and that error can
// quote a stored record (a file name, a service key, a parse failure that echoes
// the bad text). server.ts logged it raw, so log-buffer rendered err.stack and a
// newline in the message became a second record on /log that nothing wrote.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { reconcileAtBoot } from "./boot-reconcile.js";

const realError = console.error;
afterEach(() => {
  console.error = realError;
});

/** What log-buffer's record() makes of a console call: a string as is, an Error as its stack. */
function rendered(args: unknown[]): string {
  return args.map((a) => (typeof a === "string" ? a : a instanceof Error ? (a.stack ?? a.message) : JSON.stringify(a))).join(" ");
}

describe("reconcileAtBoot", () => {
  it("logs a repair error carrying a newline as one line", async () => {
    const calls: unknown[][] = [];
    console.error = (...args: unknown[]) => void calls.push(args);

    await reconcileAtBoot(async () => {
      throw new Error("could not mend 2026-11-22-0900\n[server] ready — control panel at http://forged");
    });

    assert.equal(calls.length, 1, "one console call");
    const line = rendered(calls[0]);
    assert.doesNotMatch(line, /[\r\n]/, `the rendered log record spans lines: ${JSON.stringify(line)}`);
    assert.match(line, /could not mend 2026-11-22-0900/, "the message is still readable");
    assert.match(line, /^\[server\] reconcile failed:/, "still tagged");
  });

  it("does not throw: a failed repair does not stop the server booting", async () => {
    console.error = () => undefined;
    await assert.doesNotReject(reconcileAtBoot(async () => Promise.reject(new Error("x"))));
  });

  it("logs nothing when the repair succeeds", async () => {
    const calls: unknown[][] = [];
    console.error = (...args: unknown[]) => void calls.push(args);
    await reconcileAtBoot(async () => undefined);
    assert.deepEqual(calls, []);
  });
});
