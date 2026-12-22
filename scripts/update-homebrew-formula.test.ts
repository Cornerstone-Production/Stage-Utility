// update-homebrew-formula.ts, run for real on a copy of the formula.
//
// The version comes in as an argument and is written into a Ruby file that people
// install from, through String.replace. In a replacement string `$&` and `$1` are
// substitution patterns, so an unvalidated version could corrupt the file, and a
// malformed one was written at all. Each refusal below was proved red against
// beta's script, which exited 0 and wrote the formula for every one of them. The
// replacer function that closes the `$` hole a second time cannot be shown red on
// its own: the validation in front of it refuses every version that holds a `$`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
const DIGEST = "a".repeat(64);

let tree: string;
beforeEach(() => {
  tree = fs.mkdtempSync(path.join(os.tmpdir(), "su-brew-"));
  fs.mkdirSync(path.join(tree, "scripts"));
  fs.mkdirSync(path.join(tree, "packaging", "homebrew"), { recursive: true });
  fs.copyFileSync(path.join(HERE, "update-homebrew-formula.ts"), path.join(tree, "scripts", "update-homebrew-formula.ts"));
  fs.copyFileSync(path.join(REPO, "packaging", "homebrew", "stage-utility.rb"), path.join(tree, "packaging", "homebrew", "stage-utility.rb"));
});
afterEach(() => fs.rmSync(tree, { recursive: true, force: true }));

const formula = () => fs.readFileSync(path.join(tree, "packaging", "homebrew", "stage-utility.rb"), "utf8");

/** Run the script in the copied tree, with a checksum file that lists `version` for every platform. */
function update(version: string) {
  const sums = path.join(tree, "SHA256SUMS");
  fs.writeFileSync(sums, PLATFORMS.map((p) => `${DIGEST}  stage-utility-${version}-${p}.tar.gz\n`).join(""));
  return spawnSync(process.execPath, [path.join(tree, "scripts", "update-homebrew-formula.ts"), version, "--sums", sums], { encoding: "utf8" });
}

describe("update-homebrew-formula.ts", () => {
  it("writes a release version into the stable formula, and a beta version into the beta one", () => {
    const stable = update("1.30.2");
    assert.equal(stable.status, 0, stable.stdout + stable.stderr);
    assert.match(formula(), /^\s*version "1\.30\.2"$/m);
    const beta = update("1.31.0-beta.4");
    assert.equal(beta.status, 0, beta.stdout + beta.stderr);
    const betaFormula = fs.readFileSync(path.join(tree, "packaging", "homebrew", "stage-utility-beta.rb"), "utf8");
    assert.match(betaFormula, /^\s*version "1\.31\.0-beta\.4"$/m);
    assert.match(formula(), /^\s*version "1\.30\.2"$/m, "the stable formula is left alone by a beta");
  });

  for (const bad of ["1.2.3-$&", "1.2.3-$1", "1.2.3$`", "1.2", "v1.2.3", "1.2.3 ", "1.2.3-", "1.2.3\n", "--sums", '1.2.3"; system("x")']) {
    it(`refuses ${JSON.stringify(bad)} and leaves the formula as it was`, () => {
      const before = formula();
      const r = update(bad);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /is not a release version/);
      assert.equal(formula(), before);
      assert.ok(!fs.existsSync(path.join(tree, "packaging", "homebrew", "stage-utility-beta.rb")));
    });
  }
});
