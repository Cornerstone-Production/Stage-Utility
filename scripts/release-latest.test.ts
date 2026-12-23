// scripts/release-latest.ts, run for real: the release workflow's answer to "is this stable
// release the one marked Latest". The workflow step's own shell is tested in
// release-workflow-helper.test.ts; these are the edges it does not reach.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "release-latest.ts");

function run(version: string, tags: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-release-latest-"));
  try {
    const output = path.join(dir, "output");
    fs.writeFileSync(output, "");
    const r = spawnSync(process.execPath, ["--no-warnings", SCRIPT, version], { input: tags.join("\n"), encoding: "utf8", env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: output } });
    return { status: r.status, out: r.stdout + r.stderr, outputs: fs.readFileSync(output, "utf8").split("\n").filter(Boolean) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("release-latest.ts", () => {
  it("marks the first stable release Latest when none is published, prereleases and stray lines aside", () => {
    const r = run("1.0.0", ["v1.1.0-beta.3", "not-a-tag", ""]);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.outputs, ["latest=true"]);
    assert.match(r.out, /\[release\] v1\.0\.0 is newer than every published stable release; marking it Latest/);
  });

  for (const version of ["1.2.0-beta.1", "", "v1.2.0", "1.2"]) {
    it(`refuses '${version}', which is not a stable release version, deciding nothing`, () => {
      const r = run(version, ["v1.1.0"]);
      assert.equal(r.status, 1, r.out);
      assert.deepEqual(r.outputs, []);
      assert.match(r.out, /::error title=Latest release::\[release\] '.*' is not a stable release version/);
    });
  }
});
