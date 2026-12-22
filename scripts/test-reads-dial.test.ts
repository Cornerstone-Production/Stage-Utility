// scripts/test-reads.ts refuses a test's request to the real Planning Center API and
// names the test file in what it reports. Run for real: a child process loads the
// preload the way run-tests.ts does, makes the request, and leaves its report in the
// directory the runner would read. Nothing here reaches the network: the preload
// rejects the request before it is sent, and the control request goes to a closed
// loopback port.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const PRELOAD = pathToFileURL(path.join(import.meta.dirname, "test-reads.ts")).href;

/** What the preload reported for a child that runs `code`, as one text per report file. */
function reportOf(code: string): string[] {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "su-test-reads-dial-"));
  try {
    const run = spawnSync(process.execPath, ["--import", PRELOAD, "-e", code], {
      env: { ...process.env, STAGE_UTILITY_TEST_READS: out, STAGE_UTILITY_TEST_FILE: "main/services/example.test.ts" },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    return fs.readdirSync(out).map((f) => fs.readFileSync(path.join(out, f), "utf8"));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

test("a fetch of the Planning Center API fails the run, naming the test file", () => {
  const reports = reportOf(`fetch("https://api.planningcenteronline.com/services/v2/service_types").catch(() => {});`);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /^main\/services\/example\.test\.ts dialled api\.planningcenteronline\.com/);
});

test("a request through node:https is refused the same way", () => {
  const reports = reportOf(`try { require("node:https").get("https://api.planningcenteronline.com/people/v2/people"); } catch {}`);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /dialled api\.planningcenteronline\.com/);
});

test("a request to anywhere else is not reported", () => {
  assert.deepEqual(reportOf(`fetch("http://127.0.0.1:9/").catch(() => {});`), []);
});

test("fs.openAsBlob reads a file, and a docs file read through it is reported like any other read", () => {
  const reports = reportOf(`require("node:fs").openAsBlob(require("node:path").join(process.cwd(), "README.md"));`);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /^main\/services\/example\.test\.ts reads README\.md, which scripts\/ci-scope\.ts calls documentation/);
});
