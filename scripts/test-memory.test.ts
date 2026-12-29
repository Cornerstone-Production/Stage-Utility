// A test file that takes too much memory is stopped and named, and fails the run
// (test-memory.ts). Run for real: scripts/run-tests.ts, on two files of this test's own and
// with a low limit.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { scratchDir } from "../main/services/fixtures/scratch-dir.ts";

const LIMIT_MB = 300;

/** Holds `mb` of memory outside the heap for up to `ms`, never giving a timer a turn. */
const holds = (mb: number, ms: number): string => `import { test } from "node:test";
test("holds", () => {
  const kept = Array.from({ length: ${mb / 50} }, () => Buffer.alloc(50 * 1048576, 1));
  for (const end = Date.now() + ${ms}; Date.now() < end; ) if (kept.length === 0) return;
});
`;

function run(t: test.TestContext, body: string): { status: number | null; out: string; ms: number } {
  const dir = scratchDir(t);
  fs.writeFileSync(path.join(dir, "hungry.test.ts"), body);
  // A runner of its own, not a test file of this one.
  const env: NodeJS.ProcessEnv = { ...process.env, STAGE_UTILITY_TEST_MEMORY_MB: String(LIMIT_MB) };
  for (const k of ["NODE_TEST_CONTEXT", "STAGE_UTILITY_TEST_FILE", "STAGE_UTILITY_TEST_READS"]) delete env[k];
  const start = Date.now();
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, "run-tests.ts"), path.join(dir, "hungry.test.ts")], { encoding: "utf8", env });
  return { status: r.status, out: r.stdout + r.stderr, ms: Date.now() - start };
}

test("a test file past the limit is stopped where it stands, and the run fails naming it", (t) => {
  const r = run(t, holds(400, 60_000));
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /^test-reads: \S*hungry\.test\.ts passed 300 MB of memory and was stopped$/m);
  assert.ok(r.ms < 30_000, `it was left to run for ${r.ms} ms`);
});

test("a test file under the limit runs to its end and passes", (t) => {
  const r = run(t, holds(50, 1_000));
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^ℹ pass 1$/m);
  assert.doesNotMatch(r.out, /of memory/);
});

test("a file past the limit is ended even where its report cannot be written", (t) => {
  const dir = scratchDir(t);
  const file = path.join(dir, "hungry.mjs");
  fs.writeFileSync(file, holds(400, 20_000));
  const preload = pathToFileURL(path.join(import.meta.dirname, "test-reads.ts")).href;
  const r = spawnSync(process.execPath, ["--import", preload, file], {
    encoding: "utf8",
    env: { ...process.env, STAGE_UTILITY_TEST_MEMORY_MB: String(LIMIT_MB), STAGE_UTILITY_TEST_FILE: "hungry.test.ts", STAGE_UTILITY_TEST_READS: path.join(dir, "gone") },
  });
  assert.equal(r.signal, "SIGKILL", r.stdout + r.stderr);
});
