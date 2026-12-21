// build-inputs.ts as update.sh runs it: a list on stdin, true or false out. Apart from
// build-inputs.test.ts, which runs every build at load to hold the list to what they read.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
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
