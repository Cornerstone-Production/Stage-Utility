// The release run's "last stable tag" lines, run for real with a git that answers or fails.
// A git that cannot list tags must fail the step: read as "no stable tag", STABLE comes back
// empty, the level is measured over the whole history, and one old BREAKING CHANGE line in it
// releases a major. Only "no stable tag yet" may leave STABLE empty.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

const WORKFLOW = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows", "release.yml");

/** The lines of the release step that decide STABLE, as the workflow has them. */
function stableLines(): string {
  const doc = parse(fs.readFileSync(WORKFLOW, "utf8")) as { jobs: Record<string, { steps?: { run?: string }[] }> };
  const runs = Object.values(doc.jobs).flatMap((j) => (j.steps ?? []).map((s) => s.run ?? ""));
  const step = runs.filter((r) => /^\s*STABLE=/m.test(r));
  assert.equal(step.length, 1, "exactly one step sets STABLE");
  return step[0]!.split("\n").filter((l) => /^\s*(TAGS|STABLE)=/.test(l)).join("\n");
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stable-tag-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The lines under `bash -e -o pipefail` (the runner's default shell) with a `git` that prints `tags`, or fails. */
function run(tags: string[] | "fails") {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), tags === "fails" ? "#!/bin/sh\necho 'fatal: not a git repository' >&2\nexit 128\n" : `#!/bin/sh\nprintf '%s\\n' ${tags.map((t) => `'${t}'`).join(" ")}\n`, { mode: 0o755 });
  const r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", `${stableLines()}\necho "STABLE=[$STABLE]"`], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

describe("the last stable tag in the release run", () => {
  it("is the newest tag with no prerelease suffix", () => {
    const r = run(["v1.3.0-beta.2", "v1.2.1", "v1.2.1-beta.1", "v1.2.0"]);
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /^STABLE=\[v1\.2\.1\]$/m);
  });

  it("is empty, without failing, when only prereleases are tagged", () => {
    const r = run(["v1.0.0-beta.2", "v1.0.0-beta.1"]);
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /^STABLE=\[\]$/m);
  });

  it("fails the step when git cannot list tags, instead of reading it as no stable tag", () => {
    const r = run("fails");
    assert.notEqual(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /STABLE=/);
  });
});
