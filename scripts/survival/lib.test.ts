// lib.sh's wait_for_finish, run for real, and the runners' use of it.
//
// The survival runners used to `sleep 14` and then read the log, so a slow runner
// that needed 15 seconds reported FAILED for a worker still working. wait_for_finish
// waits for the condition instead. Run here with real processes: a worker that
// finishes late, one that is killed (the stopfirst case), one that never says it
// started, and one that never ends.
//
// Proved red before the fix: the runners held `sleep 14` (the scan below found both
// shell runners and the PowerShell one), and a worker that needed 3 seconds, which
// no fixed wait shorter than that can see, is the first case. wait_for_finish did
// not exist, so every case failed with "command not found".

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(HERE, "lib.sh");

/** Run `body` in bash with lib.sh sourced and a log in a fresh folder; the seconds it took, its status and stdout. */
function bash(body: string): { status: number | null; seconds: number; stdout: string; stderr: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-survival-lib-"));
  try {
    const started = Date.now();
    const r = spawnSync("bash", ["-c", `set -euo pipefail; . "${LIB}"; LOG="${dir}/log"; : >"$LOG"; ${body}`], { encoding: "utf8", timeout: 30_000 });
    return { status: r.status, seconds: (Date.now() - started) / 1000, stdout: r.stdout, stderr: r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("wait_for_finish", () => {
  it("waits as long as the worker needs, then returns the moment it says FINISHED", () => {
    // Three seconds is longer than any wait shorter than that could see, and far
    // shorter than the 14 the runners used to burn.
    const r = bash(`
      ( sleep 3; echo FINISHED >>"$LOG" ) & bg=$!
      echo "START pid=$bg ppid=1" >>"$LOG"
      wait_for_finish "$LOG"; echo "status=$?"; grep -c FINISHED "$LOG" || true; wait`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /status=0\n1\n/);
    assert.ok(r.seconds >= 2.9 && r.seconds < 8, `took ${r.seconds}s`);
  });

  it("returns when the worker is gone without FINISHED, as a torn-down worker is", () => {
    const r = bash(`
      sleep 1 & bg=$!
      echo "START pid=$bg ppid=1" >>"$LOG"
      wait_for_finish "$LOG"; echo "status=$?"; grep -c FINISHED "$LOG" || true; wait`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /status=0\n0\n/);
    assert.ok(r.seconds < 8, `took ${r.seconds}s`);
  });

  it("gives a worker that never wrote START only the grace, not the deadline", () => {
    const r = bash(`START_GRACE_SECONDS=2; wait_for_finish "$LOG"; echo "status=$?"`);
    assert.match(r.stdout, /status=0/);
    assert.ok(r.seconds >= 0.9 && r.seconds < 6, `took ${r.seconds}s`);
  });

  it("gives up at the deadline on a worker that is still running, and says so", () => {
    const r = bash(`
      sleep 20 & bg=$!
      echo "START pid=$bg ppid=1" >>"$LOG"
      FINISH_DEADLINE_SECONDS=2
      rc=0; wait_for_finish "$LOG" || rc=$?; echo "status=$rc"; kill "$bg"; wait "$bg" 2>/dev/null || true`);
    assert.match(r.stdout, /status=1/);
    assert.ok(r.seconds >= 1 && r.seconds < 8, `took ${r.seconds}s`);
  });
});

describe("the survival runners", () => {
  // A fixed sleep after the teardown is the defect: a runner that needs longer than
  // the guess reports a survival failure that is not one.
  const FIXED_WAIT = /^\s*(sleep\s+\d+|Start-Sleep\s+-Seconds\s+\d+)\s*$/;
  const RUNNERS = ["run-linux.sh", "run-macos.sh", "run-windows.ps1"];

  it("sleep for no fixed number of seconds", () => {
    const found = RUNNERS.flatMap((name) =>
      fs
        .readFileSync(path.join(HERE, name), "utf8")
        .split("\n")
        .map((line, i) => ({ line: line.trim(), at: `${name}:${i + 1}` }))
        .filter(({ line }) => FIXED_WAIT.test(line))
        .map(({ at, line }) => `${at} ${line}`),
    );
    assert.deepEqual(found, []);
  });

  it("the shell runners wait with wait_for_finish after the teardown", () => {
    for (const name of ["run-linux.sh", "run-macos.sh"]) {
      const code = fs
        .readFileSync(path.join(HERE, name), "utf8")
        .split("\n")
        .filter((l) => !l.trim().startsWith("#"));
      assert.ok(code.some((l) => /^\s*wait_for_finish "\$(log|LOG)"/.test(l)), `${name} never calls wait_for_finish`);
    }
  });

  it("run-macos.sh leaves nothing behind: one private folder, removed whole", () => {
    const code = fs
      .readFileSync(path.join(HERE, "run-macos.sh"), "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
    assert.match(code, /^WORK="\$\(mktemp -d\)"$/m);
    assert.match(code, /^\s*rm -rf "\$WORK"$/m);
    assert.doesNotMatch(code, /mktemp(?! -d)/, "a bare mktemp makes a file the trap does not remove");
  });
});
