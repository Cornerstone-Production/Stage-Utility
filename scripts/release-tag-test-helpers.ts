// Gives a temporary tree the origin release.yml's create step reads its tag from,
// for the tests that run that step's shell: release-signing-workflow.test.ts,
// release-workflow-helper.test.ts and release-tag-commit-workflow.test.ts.
//
// The create step checks the tag on GitHub (`git ls-remote origin`), not the
// checkout's own, so the origin is a separate bare repository: a test can move the
// tag there and leave the tree's where it was.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** `git` in `cwd` with a throwaway identity and no signing; fails the test on a non-zero exit. */
export function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Give `tree` an origin with `tag` where `tree` has it, as the release job's push
 * leaves it, and return the tagged commit. A tree that is not a repository yet is
 * committed and tagged first. The origin is `<tree>/.origin.git`.
 */
export function pushedTag(tree: string, tag = "v1.2.3"): { commit: string; origin: string } {
  if (!fs.existsSync(path.join(tree, ".git"))) {
    git(tree, ["init", "-q"]);
    git(tree, ["add", "."]);
    git(tree, ["commit", "-q", "--allow-empty", "-m", "v"]);
    git(tree, ["tag", tag]);
  }
  const origin = path.join(tree, ".origin.git");
  git(tree, ["clone", "-q", "--bare", ".", origin]);
  git(tree, ["remote", "add", "origin", origin]);
  return { commit: git(tree, ["rev-parse", `${tag}^{commit}`]), origin };
}

/** Move `tag` in `origin` only, to a new commit on top of it; returns that commit. */
export function moveTag(origin: string, tag = "v1.2.3"): string {
  const moved = git(origin, ["commit-tree", `${tag}^{tree}`, "-p", `${tag}^{commit}`, "-m", "moved"]);
  git(origin, ["tag", "-f", tag, moved]);
  return moved;
}
