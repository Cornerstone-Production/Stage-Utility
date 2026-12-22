// check-beta-only.ts needs a real tag and real commit history to test — file
// overlap between a fix and a feat commit is not something a pure-function
// unit test can fake convincingly, so this builds throwaway git repos in a
// tmp dir and drives the script's exported logic against them directly.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import COMMIT_TYPE_FILE from "../main/services/commit-types.json" with { type: "json" };
import { findBetaOnlyCandidates } from "./check-beta-only.ts";

const repos: string[] = [];

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "beta-only-test-"));
  repos.push(dir);
  run(dir, ["init", "-q", "-b", "main"]);
  run(dir, ["config", "user.email", "test@example.com"]);
  run(dir, ["config", "user.name", "Test"]);
  return dir;
}

function run(dir: string, args: string[]) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

function writeFile(dir: string, path: string, contents: string) {
  execFileSync("mkdir", ["-p", join(dir, path.split("/").slice(0, -1).join("/") || ".")]);
  execFileSync("bash", ["-c", `cat > "${join(dir, path)}"`], { input: contents });
}

function commit(dir: string, path: string, contents: string, message: string) {
  writeFile(dir, path, contents);
  run(dir, ["add", path]);
  run(dir, ["commit", "-q", "-m", message]);
  return run(dir, ["rev-parse", "HEAD"]).trim();
}

function commitWithBody(dir: string, path: string, contents: string, subject: string, body: string) {
  writeFile(dir, path, contents);
  run(dir, ["add", path]);
  run(dir, ["commit", "-q", "-m", subject, "-m", body]);
  return run(dir, ["rev-parse", "HEAD"]).trim();
}

after(() => {
  for (const dir of repos) rmSync(dir, { recursive: true, force: true });
});

function inRepo<T>(dir: string, fn: () => T): T {
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(cwd);
  }
}

// Every patch type that is not a capability is checked the same way, against a
// commit of every capability type (`feat`, and the patch-level `add`): both lists
// are main/services/commit-types.json's, so a type added there is covered the day
// it is added.
const MINOR_TYPES = COMMIT_TYPE_FILE.capability;
const PATCH_TYPES = COMMIT_TYPE_FILE.patch.filter((t) => !MINOR_TYPES.includes(t));

describe("findBetaOnlyCandidates", () => {
  it("flags a patch-level commit that shares a file with a feature since the stable tag, naming the feature", () => {
    for (const type of PATCH_TYPES) {
      for (const feat of MINOR_TYPES) {
        const dir = makeRepo();
        commit(dir, "old.txt", "old", "chore: seed");
        run(dir, ["tag", "v1.0.0"]);
        commit(dir, "thing.txt", "new", `${feat}(thing): add the thing`);
        commit(dir, "thing.txt", "changed", `${type}(thing): a change to the new thing`);

        const flagged = inRepo(dir, () => findBetaOnlyCandidates("v1.0.0", "v1.0.0"));
        assert.equal(flagged.length, 1, `${type} after ${feat}`);
        assert.match(flagged[0].subject, new RegExp(`^${type}\\(thing\\)`));
        assert.equal(flagged[0].sharedWith.length, 1);
        assert.equal(flagged[0].sharedWith[0].file, "thing.txt");
        assert.match(flagged[0].sharedWith[0].subject, new RegExp(`^${feat}\\(thing\\)`));
      }
    }
  });

  it("flags a fix that shares a file whose name git would quote (non-ASCII)", () => {
    const dir = makeRepo();
    commit(dir, "old.txt", "old", "chore: seed");
    run(dir, ["tag", "v1.0.0"]);
    commit(dir, "caf\u00e9.txt", "new", "feat(thing): add the thing");
    commit(dir, "caf\u00e9.txt", "changed", "fix(thing): a change to the new thing");

    const flagged = inRepo(dir, () => findBetaOnlyCandidates("v1.0.0", "v1.0.0"));
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].sharedWith[0].file, "caf\u00e9.txt");
  });

  it("does not flag the same commit with a Beta-only: true trailer", () => {
    for (const type of PATCH_TYPES) {
      const dir = makeRepo();
      commit(dir, "old.txt", "old", "chore: seed");
      run(dir, ["tag", "v1.0.0"]);
      commit(dir, "thing.txt", "new", "feat(thing): add the thing");
      commitWithBody(dir, "thing.txt", "changed", `${type}(thing): a change to the new thing`, "Beta-only: true");

      const flagged = inRepo(dir, () => findBetaOnlyCandidates("v1.0.0", "v1.0.0"));
      assert.equal(flagged.length, 0, type);
    }
  });

  it("does not flag a patch-level commit touching only files no feat commit touched", () => {
    for (const type of PATCH_TYPES) {
      const dir = makeRepo();
      commit(dir, "old.txt", "old", "chore: seed");
      run(dir, ["tag", "v1.0.0"]);
      commit(dir, "thing.txt", "new", "feat(thing): add the thing");
      commit(dir, "unrelated.txt", "changed", `${type}(other): a change nothing feat touched`);

      const flagged = inRepo(dir, () => findBetaOnlyCandidates("v1.0.0", "v1.0.0"));
      assert.equal(flagged.length, 0, type);
    }
  });

  it("never flags a capability commit itself, feat: or the patch-level add:", () => {
    for (const feat of MINOR_TYPES) {
      const dir = makeRepo();
      commit(dir, "old.txt", "old", "chore: seed");
      run(dir, ["tag", "v1.0.0"]);
      commit(dir, "thing.txt", "new", "feat(thing): add the thing");
      commit(dir, "thing.txt", "more", `${feat}(thing): add to the thing`);

      const flagged = inRepo(dir, () => findBetaOnlyCandidates("v1.0.0", "v1.0.0"));
      assert.equal(flagged.length, 0, feat);
    }
  });

  it("counts a feat that landed before base-ref but after the stable tag", () => {
    // The important case: base-ref is often a PR branch point partway through
    // the cycle, but the feature it shares code with may have merged earlier
    // in the same cycle, before base. Scanning stable..HEAD for feat commits
    // (not base..HEAD) is what catches this.
    const dir = makeRepo();
    commit(dir, "old.txt", "old", "chore: seed");
    run(dir, ["tag", "v1.0.0"]);
    commit(dir, "thing.txt", "new", "feat(thing): add the thing");
    const base = run(dir, ["rev-parse", "HEAD"]).trim();
    commit(dir, "thing.txt", "fixed", "fix(thing): a bug in the earlier feature");

    const flagged = inRepo(dir, () => findBetaOnlyCandidates(base, "v1.0.0"));
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].sharedWith[0].file, "thing.txt");
  });
});

describe("no stable tag", () => {
  it("the script exits 0 and reports nothing to compare against", () => {
    const dir = makeRepo();
    commit(dir, "old.txt", "old", "chore: seed");
    commit(dir, "new.txt", "new", "fix: a bug with no stable tag at all");

    const out = execFileSync(
      "node",
      [join(process.cwd(), "scripts/check-beta-only.ts"), "HEAD~1"],
      { cwd: dir, encoding: "utf8" },
    );
    assert.match(out, /No stable tag/);
  });
});

describe("exit code", () => {
  it("is always 0, even when a commit is flagged", () => {
    const dir = makeRepo();
    commit(dir, "old.txt", "old", "chore: seed");
    run(dir, ["tag", "v1.0.0"]);
    commit(dir, "thing.txt", "new", "feat(thing): add the thing");
    commit(dir, "thing.txt", "fixed", "fix(thing): a bug in the new thing");

    const result = execFileSync(
      "node",
      [join(process.cwd(), "scripts/check-beta-only.ts"), "v1.0.0"],
      { cwd: dir, encoding: "utf8" },
    );
    assert.match(result, /fix\(thing\): a bug in the new thing/);
    // execFileSync throws on non-zero exit, so reaching here already proves
    // exit 0. Assert the flagged line is present too, so a script that
    // silently found nothing does not pass this test by accident.
  });
});

describe("a usage error", () => {
  it("exits non-zero, so a workflow that lost its base ref cannot pass having checked nothing", () => {
    const r = spawnSync("node", [join(process.cwd(), "scripts/check-beta-only.ts")], { encoding: "utf8" });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Usage: node scripts\/check-beta-only\.ts <base-ref>/);
  });
});

describe("git reads", () => {
  /** How many times the script runs git over `n` fixes that each share a file with a feat. */
  function gitCalls(n: number): number {
    const dir = makeRepo();
    commit(dir, "old.txt", "old", "chore: seed");
    run(dir, ["tag", "v1.0.0"]);
    commit(dir, "thing.txt", "new", "feat(thing): add the thing");
    for (let i = 0; i < n; i++) commit(dir, "thing.txt", `fix ${i}`, `fix(thing): a bug in the new thing ${i}`);
    // A `git` first on PATH that counts each run, then runs the real one.
    const shim = mkdtempSync(join(tmpdir(), "beta-only-shim-"));
    repos.push(shim);
    const counter = join(shim, "calls");
    writeFileSync(counter, "");
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(join(shim, "git"), `#!/bin/sh\necho x >> "${counter}"\nexec "${real}" "$@"\n`);
    chmodSync(join(shim, "git"), 0o755);
    const out = execFileSync("node", [join(process.cwd(), "scripts/check-beta-only.ts"), "v1.0.0"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${shim}:${process.env.PATH}` },
    });
    assert.equal((out.match(/^\S{7} fix\(thing\)/gm) ?? []).length, n, "every fix is still flagged");
    return readFileSync(counter, "utf8").split("\n").filter(Boolean).length;
  }

  it("take the same number of git runs for 2 commits as for 8, not one per commit", () => {
    assert.equal(gitCalls(8), gitCalls(2));
  });
});

describe("a release cycle's log larger than Node's default 1 MiB child-process buffer", () => {
  it("is read whole rather than failing with ENOBUFS", () => {
    const dir = makeRepo();
    commit(dir, "old.txt", "old", "chore: seed");
    run(dir, ["tag", "v1.0.0"]);
    commit(dir, "thing.txt", "new", "feat(thing): add the thing");
    // One commit whose body alone is over 1 MiB, passed as a file so it stays under the argument-size limit.
    writeFile(dir, "msg.txt", `fix(thing): a change to the new thing\n\n${("y".repeat(99) + "\n").repeat(11_000)}`);
    writeFile(dir, "thing.txt", "changed");
    run(dir, ["add", "thing.txt"]);
    run(dir, ["commit", "-q", "-F", join(dir, "msg.txt")]);
    const size = Number(run(dir, ["cat-file", "-s", "HEAD"]));
    assert.ok(size > 1024 * 1024, `the commit is ${size} bytes, not over 1 MiB`);

    const flagged = inRepo(dir, () => findBetaOnlyCandidates("v1.0.0", "v1.0.0"));
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].sharedWith[0].file, "thing.txt");
  });
});
