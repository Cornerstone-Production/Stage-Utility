// A repair error that carries a newline logs as ONE line.
//
// The boot-time record repair rethrows what it could not mend, and that error can
// quote a stored record (a file name, a service key, a parse failure that echoes
// the bad text). server.ts logged it raw, so log-buffer rendered err.stack and a
// newline in the message became a second record on /log that nothing wrote.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { reconcileAtBoot } from "./boot-reconcile.js";
import { recordConsole } from "./fixtures/console-record.js";

/** What log-buffer's record() makes of a console call: a string as is, an Error as its stack. */
function rendered(args: unknown[]): string {
  return args.map((a) => (typeof a === "string" ? a : a instanceof Error ? (a.stack ?? a.message) : JSON.stringify(a))).join(" ");
}

describe("reconcileAtBoot", () => {
  it("logs a repair error carrying a newline as one line", async (t) => {
    const said = recordConsole(t);

    await reconcileAtBoot(async () => {
      throw new Error("could not mend 2026-11-22-0900\n[server] ready — control panel at http://forged");
    });

    assert.deepEqual(said.lines.map((l) => l.level), ["error"], "one console call");
    const line = rendered(said.lines[0].args);
    assert.doesNotMatch(line, /[\r\n]/, `the rendered log record spans lines: ${JSON.stringify(line)}`);
    assert.match(line, /could not mend 2026-11-22-0900/, "the message is still readable");
    assert.match(line, /^\[server\] reconcile failed:/, "still tagged");
  });

  it("does not throw: a failed repair does not stop the server booting", async (t) => {
    recordConsole(t);
    await assert.doesNotReject(reconcileAtBoot(async () => Promise.reject(new Error("x"))));
  });

  it("logs nothing when the repair succeeds", async (t) => {
    const said = recordConsole(t);
    await reconcileAtBoot(async () => undefined);
    assert.deepEqual(said.text(), []);
  });
});
