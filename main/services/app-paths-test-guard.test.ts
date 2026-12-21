// A test must never resolve the machine's own data directory. A suite that did
// appended updater fixture lines to a developer's real update.log, and seven
// test files still did when this guard went in. Driven in a child process, as a
// test file is run: NODE_TEST_CONTEXT set, STAGE_UTILITY_DATA not. HOME is a
// scratch dir throughout, so even a broken guard touches nothing real.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const HOME = mkdtempSync(join(tmpdir(), "app-paths-guard-"));
after(() => rmSync(HOME, { recursive: true, force: true }));

const APP_PATHS = join(import.meta.dirname, "app-paths.ts");

/** getUserDataPath in a fresh process: what it answered or threw, and the exit code. */
function resolveIn(env: Record<string, string>): { out: string; status: number | null } {
  const { NODE_TEST_CONTEXT: _c, STAGE_UTILITY_DATA: _d, ...base } = process.env;
  const script = `import { getUserDataPath } from ${JSON.stringify(APP_PATHS)};
try { console.log("PATH " + getUserDataPath()); } catch (e) { console.log("THREW " + e.message); }`;
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    env: { ...base, HOME, ...env },
    encoding: "utf8",
  });
  return { out: run.stdout, status: run.status };
}

describe("the data directory under the test runner", () => {
  it("is refused when a test file would fall back to the home directory, and fails the file even if the throw is caught", () => {
    const { out, status } = resolveIn({ NODE_TEST_CONTEXT: "child-v8" });
    assert.match(out, /THREW .*resolved the real data directory/, out);
    assert.equal(status, 1, "the process must fail, since a caller can swallow the throw");
  });

  it("answers the directory a test names", () => {
    const { out, status } = resolveIn({ NODE_TEST_CONTEXT: "child-v8", STAGE_UTILITY_DATA: join(HOME, "named") });
    assert.equal(out.trim(), `PATH ${join(HOME, "named")}`);
    assert.equal(status, 0);
  });

  it("is untouched outside the test runner", () => {
    const { out, status } = resolveIn({});
    assert.equal(out.trim(), `PATH ${join(HOME, ".stage-utility")}`);
    assert.equal(status, 0);
  });
});
