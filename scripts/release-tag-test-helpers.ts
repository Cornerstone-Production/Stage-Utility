// Gives a temporary tree the origin release.yml's create step reads its tag from, and
// the signature set it publishes only with, for the tests that run that step's
// shell: release-signing-workflow.test.ts, release-workflow-helper.test.ts and
// release-tag-commit-workflow.test.ts.
//
// The create step checks the tag on GitHub (`git ls-remote origin`), not the
// checkout's own, so the origin is a separate bare repository: a test can move the
// tag there and leave the tree's where it was.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { TestSigningKey } from "../main/services/fixtures/test-signing-key.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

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

/**
 * Before `pushedTag`: what the create step checks a signature set with, in `tree`: the
 * launcher (tagged with the tree), the public half of `key` where the checkout has the
 * release signing key, and scripts/release-manifest.sh.
 */
export function signableTree(tree: string, key: TestSigningKey): void {
  const kiosk = path.join(tree, "scripts", "kiosk");
  fs.mkdirSync(kiosk, { recursive: true });
  if (!fs.existsSync(path.join(kiosk, "kiosk-windows.ps1"))) fs.writeFileSync(path.join(kiosk, "kiosk-windows.ps1"), "Write-Output 'launcher'\n");
  fs.writeFileSync(path.join(kiosk, "release-signing.pub.pem"), key.publicPem);
  const manifest = path.join(tree, "scripts", "release-manifest.sh");
  fs.copyFileSync(path.join(HERE, "release-manifest.sh"), manifest);
  fs.chmodSync(manifest, 0o755);
}

/**
 * After `pushedTag`: the sign job's whole set in `tree`/sig-dist, by `key`, for `tag` at
 * `commit`: the tagged launcher, the manifest and every helper zip in helper-dist.
 */
export function signedSet(tree: string, key: TestSigningKey, commit: string, tag = "v1.2.3"): void {
  const sigs = path.join(tree, "sig-dist");
  fs.mkdirSync(sigs, { recursive: true });
  const launcher = spawnSync("git", ["show", `${tag}:scripts/kiosk/kiosk-windows.ps1`], { cwd: tree });
  assert.equal(launcher.status, 0, String(launcher.stderr));
  fs.writeFileSync(path.join(sigs, "kiosk-windows.ps1.sig"), key.sign(launcher.stdout));
  fs.writeFileSync(path.join(sigs, "release-commit.txt.sig"), key.sign(`${tag} ${commit}\n`));
  const helper = path.join(tree, "helper-dist");
  for (const zip of fs.existsSync(helper) ? fs.readdirSync(helper).filter((n) => /^StageUtilityOutput-.*\.zip$/.test(n)) : []) {
    fs.writeFileSync(path.join(sigs, `${zip}.sig`), key.sign(fs.readFileSync(path.join(helper, zip))));
  }
}
