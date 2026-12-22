// A teardown kill must not reach a process the test did not start. The kernel
// reuses pids, so a stand-in that exited before teardown can leave its number to
// a stranger; killIfStillOurs signals only while the pid still names the process
// the test took.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { killIfStillOurs, ownProcess, pidOrThrow, readPidFile } from "./own-process.js";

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

// process.kill(0) and process.kill(-0) signal the caller's own process group: a
// pid read as 0 from an empty pid file once SIGKILLed the whole test runner.
describe("a pid that is not one", () => {
  for (const bad of [0, Number.NaN, -5, 1, 2.5]) {
    it(`is refused before anything is signalled or remembered: ${bad}`, () => {
      assert.throws(() => ownProcess(bad), /not a pid a test may signal/);
      assert.throws(() => pidOrThrow(bad), /not a pid a test may signal/);
    });
  }
});

describe("readPidFile", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "own-process-"));

  // What `echo $$ > file` does under load: the file exists, empty, before the
  // number is written. A read as soon as it exists finds "" and makes it 0.
  it("waits past a pid file that exists but is still empty, and reads the pid written to it", async () => {
    const file = path.join(dir(), "stand-in.pid");
    const p = spawn("bash", ["-c", `: > "${file}"; sleep 0.2; echo $$ > "${file}"; sleep 30`], { stdio: "ignore" });
    const exited = new Promise((r) => p.once("exit", r));
    try {
      assert.equal(await readPidFile(file, 10_000), p.pid);
    } finally {
      p.kill("SIGKILL");
      await exited;
    }
  });

  it("does not take a number the writer has not finished", async () => {
    const file = path.join(dir(), "half.pid");
    fs.writeFileSync(file, "12");
    await assert.rejects(readPidFile(file, 100), /timed out waiting for a whole pid/);
  });

  it("throws on a whole number that is not a pid", async () => {
    const file = path.join(dir(), "zero.pid");
    fs.writeFileSync(file, "0\n");
    await assert.rejects(readPidFile(file, 100), /not a pid a test may signal: 0/);
  });
});
