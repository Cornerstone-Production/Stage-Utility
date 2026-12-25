import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { scratchDir } from "./fixtures/scratch-dir.js";
import { computeServerVersion } from "./server-version.js";

// The regression this guards: `git rev-parse` walks UP the tree, and a Homebrew
// keg lives inside /opt/homebrew — a git repository. computeServerVersion
// reported HOMEBREW'S commit as this server's version, and since displays
// reload when the id changes, every `brew update` reloaded every screen.

/** A throwaway checkout with one commit, so HEAD resolves. */
function tmpRepo(t: TestContext): string {
  const dir = scratchDir(t);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"], {
    cwd: dir,
  });
  return dir;
}

describe("computeServerVersion", () => {
  it("never reports the sha of a repository the install merely sits inside", (t) => {
    // parent/ is a git repo (like /opt/homebrew); parent/keg/ is the install.
    const parent = tmpRepo(t);
    const keg = path.join(parent, "keg");
    fs.mkdirSync(path.join(keg, "build", "renderer"), { recursive: true });
    fs.writeFileSync(path.join(keg, "build", "renderer", "index.html"), "<html>bundle</html>");

    const v = computeServerVersion(keg);
    assert.match(v, /^b[0-9a-f]{8}$/, `must fall back to the bundle hash, got "${v}"`);
  });

  it("still reports the sha when the install root IS the checkout", (t) => {
    const repo = tmpRepo(t);
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo }).toString().trim();
    assert.equal(computeServerVersion(repo), sha);
  });

  // git answers with the real path of the checkout, whatever path the install was started by.
  it("still reports the sha when the checkout is reached through a link", (t) => {
    const link = path.join(scratchDir(t), "link");
    fs.symlinkSync(tmpRepo(t), link);
    assert.match(computeServerVersion(link), /^[0-9a-f]{7,}$/);
  });

  it("reports 'unknown' when there is neither a checkout nor a build", (t) => {
    assert.equal(computeServerVersion(scratchDir(t)), "unknown");
  });
});
