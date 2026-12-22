// A teardown kill must not reach a process the test did not start. The kernel
// reuses pids, so a stand-in that exited before teardown can leave its number to
// a stranger; killIfStillOurs signals only while the pid still names the process
// the test took.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";

import { killIfStillOurs, ownProcess } from "./own-process.js";

function sleeper() {
  const p = spawn("sleep", ["30"], { stdio: "ignore" });
  const exited = new Promise((r) => p.once("exit", r));
  return { pid: p.pid!, exited, child: p };
}

describe("killIfStillOurs", () => {
  it("ends the process the test took", async () => {
    const s = sleeper();
    assert.equal(killIfStillOurs(ownProcess(s.pid)), true);
    await s.exited;
  });

  it("leaves alone a pid that now names another process", async () => {
    const stranger = sleeper();
    // What the test recorded belonged to a process that has gone; the number now
    // names the stranger. Same pid, different identity.
    const stale = { ...ownProcess(stranger.pid), identity: "Mon Jan  1 00:00:00 2001 sleep 60" };
    assert.equal(killIfStillOurs(stale), false);
    assert.equal(stranger.child.exitCode, null);
    assert.doesNotThrow(() => process.kill(stranger.pid, 0), "the stranger was signalled");
    stranger.child.kill("SIGKILL");
    await stranger.exited;
  });

  it("does nothing for a process that was already gone when the test took it", async () => {
    const s = sleeper();
    s.child.kill("SIGKILL");
    await s.exited;
    assert.equal(killIfStillOurs(ownProcess(s.pid)), false);
  });
});
