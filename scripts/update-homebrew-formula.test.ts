// The Homebrew formula a release writes, and the release workflow's step that pushes it
// to the tap.
//
// A stopped stable release can be re-run after a newer one has shipped. The tap must not
// move back to it: every `brew upgrade` would then install the older version. The script
// runs for real against a formula directory standing in for the tap's, and the workflow
// step runs for real against a local repository standing in for the tap, with only the
// clone's address swapped.
//
// The version comes in as an argument and is written into a Ruby file that people
// install from, through String.replace. In a replacement string `$&` and `$1` are
// substitution patterns, so an unvalidated version could corrupt the file, and a
// malformed one was written at all. Each refusal below was proved red against a
// script with no version check, which exited 0 and wrote the formula for every one
// of them. The replacer function that closes the `$` hole a second time cannot be
// shown red on its own: the validation in front of it refuses every version that
// holds a `$`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { git } from "./release-tag-test-helpers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const SCRIPT = path.join(HERE, "update-homebrew-formula.ts");
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

/** A SHA256SUMS for `version`, as scripts/build-artifacts.sh writes it. */
function sums(dir: string, version: string): string {
  const file = path.join(dir, "SHA256SUMS");
  fs.writeFileSync(file, PLATFORMS.map((p, i) => `${String(i + 1).repeat(64)}  stage-utility-${version}-${p}.tar.gz\n`).join(""));
  return file;
}

/** A formula as the tap holds it, at `version`. */
const formulaAt = (version: string) => fs.readFileSync(path.join(ROOT, "packaging", "homebrew", "stage-utility.rb"), "utf8").replace(/^(\s*version\s+)"[^"]+"/m, `$1"${version}"`);
const versionOf = (text: string) => /^\s*version\s+"([^"]+)"/m.exec(text)?.[1];

function runScript(version: string, held: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-formula-"));
  try {
    const into = path.join(dir, "Formula");
    fs.mkdirSync(into);
    for (const [name, text] of Object.entries(held)) fs.writeFileSync(path.join(into, name), text);
    const r = spawnSync(process.execPath, ["--no-warnings", SCRIPT, version, "--sums", sums(dir, version), "--into", into], { encoding: "utf8" });
    const files = Object.fromEntries(fs.readdirSync(into).sort().map((n) => [n, fs.readFileSync(path.join(into, n), "utf8")]));
    return { status: r.status, out: r.stdout + r.stderr, err: r.stderr, files };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("update-homebrew-formula.ts", () => {
  it("writes the stable formula, with each platform's checksum, where it is told", () => {
    const r = runScript("1.31.2");
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(r.files), ["stage-utility.rb"]);
    assert.equal(versionOf(r.files["stage-utility.rb"]!), "1.31.2");
    for (const [i, p] of PLATFORMS.entries()) assert.match(r.files["stage-utility.rb"]!, new RegExp(`${p}\\.tar\\.gz"\\s*\\n\\s*sha256 "${String(i + 1).repeat(64)}"`));
  });

  it("moves a stable formula forward", () => {
    const r = runScript("1.31.2", { "stage-utility.rb": formulaAt("1.31.1") });
    assert.equal(r.status, 0, r.out);
    assert.equal(versionOf(r.files["stage-utility.rb"]!), "1.31.2");
    assert.match(r.out, /\[homebrew\] formula updated to 1\.31\.2/);
  });

  it("leaves a stable formula at a higher version as it is, saying so, and does not fail", () => {
    const held = formulaAt("1.31.2");
    const r = runScript("1.31.1", { "stage-utility.rb": held });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.files["stage-utility.rb"], held, "the formula moved back");
    assert.match(r.out, /\[homebrew\] stage-utility\.rb is at 1\.31\.2, newer than 1\.31\.1; leaving it there/);
    // By version, not as text: 1.10.0 is above 1.9.9.
    assert.equal(versionOf(runScript("1.10.0", { "stage-utility.rb": formulaAt("1.9.9") }).files["stage-utility.rb"]!), "1.10.0");
  });

  it("writes a stable version over a prerelease version in the stable formula, which is no release to keep, saying so", () => {
    const r = runScript("1.32.0", { "stage-utility.rb": formulaAt("1.33.0-beta.1") });
    assert.equal(r.status, 0, r.out);
    assert.equal(versionOf(r.files["stage-utility.rb"]!), "1.32.0");
    assert.match(r.out, /\[homebrew\] stage-utility\.rb held the prerelease version 1\.33\.0-beta\.1, which is not a stable release to keep; writing 1\.32\.0 over it/);
    assert.match(r.out, /\[homebrew\] formula updated to 1\.32\.0/);
  });

  it("writes a prerelease to the beta formula alone, as before", () => {
    const stable = formulaAt("1.31.2");
    const r = runScript("1.32.0-beta.1", { "stage-utility.rb": stable });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.files["stage-utility.rb"], stable);
    assert.equal(versionOf(r.files["stage-utility-beta.rb"]!), "1.32.0-beta.1");
    assert.match(r.files["stage-utility-beta.rb"]!, /^class StageUtilityBeta\b/m);
  });

  for (const bad of ["1.2.3-$&", "1.2.3-$1", "1.2.3$`", "1.2", "v1.2.3", "1.2.3 ", "1.2.3-", "1.2.3\n", "--sums", '1.2.3"; system("x")']) {
    it(`refuses ${JSON.stringify(bad)} and leaves the formula as it was`, () => {
      const held = formulaAt("1.31.1");
      const r = runScript(bad, { "stage-utility.rb": held });
      assert.equal(r.status, 1, r.out);
      assert.match(r.err, /is not a release version/);
      assert.deepEqual(r.files, { "stage-utility.rb": held });
    });
  }
});

describe("the release workflow's tap step", () => {
  const doc = parse(fs.readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8")) as { jobs: Record<string, { steps?: { name?: string; run?: string; if?: string }[] }> };
  const step = doc.jobs["artifacts"]?.steps?.find((st) => st.name === "Update the Homebrew tap");

  /**
   * The step's own shell, with `git clone` pointed at a local repository standing in for the
   * tap (every other git call is the real one), from a tree holding the release's SHA256SUMS.
   * Returns what it printed, and the tap's formula and commit count after it.
   */
  function runStep(version: string, held: string) {
    assert.ok(step?.run, "no step updates the Homebrew tap");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-tap-"));
    try {
      const seed = path.join(dir, "seed");
      fs.mkdirSync(path.join(seed, "Formula"), { recursive: true });
      fs.writeFileSync(path.join(seed, "Formula", "stage-utility.rb"), held);
      git(seed, ["init", "-q", "-b", "main"]);
      git(seed, ["add", "."]);
      git(seed, ["commit", "-q", "-m", "seed"]);
      const remote = path.join(dir, "tap.git");
      git(dir, ["clone", "-q", "--bare", seed, remote]);
      const tree = path.join(dir, "tree");
      fs.mkdirSync(path.join(tree, "dist"), { recursive: true });
      sums(path.join(tree, "dist"), version);
      fs.symlinkSync(HERE, path.join(tree, "scripts"));
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin);
      const realGit = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
      fs.writeFileSync(
        path.join(bin, "git"),
        [
          "#!/bin/bash",
          'if [ "$1" = clone ]; then',
          '  case "$*" in *github.com/Cornerstone-Production/homebrew-stage-utility.git*) ;; *) echo "cloned $*" >&2; exit 2 ;; esac',
          '  exec "$REAL_GIT" clone -q "$TAP_REMOTE" "${@: -1}"',
          "fi",
          'exec "$REAL_GIT" -c commit.gpgsign=false "$@"',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const r = spawnSync("bash", ["-c", step.run], {
        cwd: tree,
        encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", REAL_GIT: realGit, TAP_REMOTE: remote, TAP_TOKEN: "x", V: version },
      });
      return {
        status: r.status,
        out: r.stdout + r.stderr,
        formula: git(remote, ["show", "main:Formula/stage-utility.rb"]),
        beta: spawnSync("git", ["show", "main:Formula/stage-utility-beta.rb"], { cwd: remote, encoding: "utf8" }).stdout,
        commits: Number(git(remote, ["rev-list", "--count", "main"])),
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("pushes a newer stable formula to the tap", () => {
    const r = runStep("1.31.2", formulaAt("1.31.1"));
    assert.equal(r.status, 0, r.out);
    assert.equal(versionOf(r.formula), "1.31.2");
    assert.equal(r.commits, 2);
  });

  it("leaves a tap at a higher version as it is, pushes nothing, says so, and does not fail the release", () => {
    const held = formulaAt("1.31.2");
    const r = runStep("1.31.1", held);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.formula, held.trimEnd(), "the tap moved back");
    assert.equal(r.commits, 1, "something was pushed to the tap");
    assert.match(r.out, /\[homebrew\] stage-utility\.rb is at 1\.31\.2, newer than 1\.31\.1; leaving it there/);
    assert.doesNotMatch(r.out, /already at 1\.31\.1/, "the step says the tap is at the version it refused");
  });

  it("pushes a prerelease to the beta formula and leaves the stable one byte for byte", () => {
    const held = formulaAt("1.31.2");
    const r = runStep("1.32.0-beta.1", held);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.formula, held.trimEnd(), "a beta touched the stable formula");
    assert.equal(versionOf(r.beta), "1.32.0-beta.1");
    assert.match(r.beta, /^class StageUtilityBeta\b/m);
    assert.equal(r.commits, 2);
  });
});
