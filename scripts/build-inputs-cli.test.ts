// build-inputs.ts as update.sh runs it: a list on stdin, true or false out. Apart from
// build-inputs.test.ts, which runs every build at load to hold the list to what they read.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./build-inputs.ts", import.meta.url));
const answer = (input: string) => spawnSync(process.execPath, ["--no-warnings", SCRIPT], { input, encoding: "utf8" }).stdout;

describe("build-inputs.ts on stdin", () => {
  it("answers false for a list of files no build reads, true for one that does", () => {
    assert.equal(answer("README.md\ndocs/x.md\n"), "false");
    assert.equal(answer("README.md\nrenderer/app/x.tsx\n"), "true");
  });

  it("answers true for an empty list: update.sh passes nothing when its git diff failed", () => {
    assert.equal(answer(""), "true");
    assert.equal(answer("\n  \n"), "true");
  });
});

describe("build-inputs.ts --newer-than, which build-artifacts.sh runs before it archives a build", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-inputs-cli-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, secondsAgo: number) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "x");
    const t = new Date(Date.now() - secondsAgo * 1000);
    fs.utimesSync(path.join(dir, file), t, t);
  };
  const run = (...outputs: string[]) => spawnSync(process.execPath, ["--no-warnings", SCRIPT, "--newer-than", ...outputs], { cwd: dir, encoding: "utf8" });

  it("names a build input edited after the build, and only that", () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    git("init", "-q");
    put("build/renderer/app.js", 100);
    put("renderer/old.tsx", 200);
    put("renderer/edited.tsx", 10);
    put("README.md", 5); // newer than the build, but no build reads it
    git("add", "-A", "--force");
    const r = run("build/renderer");
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "renderer/edited.tsx (newer than build/renderer)\n");
  });

  it("answers 0 for a build newer than its inputs, and 1 for a build that is not there", () => {
    put("renderer/edited.tsx", 300);
    assert.deepEqual([run("build/renderer").status, run("build/renderer").stdout], [0, ""]);
    const missing = run("build/nowhere");
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "build/nowhere (missing)\n");
  });
});
