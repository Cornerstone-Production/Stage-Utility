// The release run's "last stable tag", decided by the "Decide the version" step's own
// shell, run whole, with a git that answers or fails. A git that cannot list tags must fail
// the step: read as "no stable tag", STABLE comes back empty, the level is measured over the
// whole history, and one old BREAKING CHANGE line in it releases a major. Only "no stable
// tag yet" may leave STABLE empty.
//
// The whole step, not the lines that set STABLE: a `set +e` above them, or a second
// assignment after them, changes what they do, and lines lifted out of the step cannot see it.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { StepJail } from "./release-tag-test-helpers.ts";

const WORKFLOW = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows", "release.yml");

/** The release job's "Decide the version" step, by its id. */
function versionStep(): string {
  const doc = parse(fs.readFileSync(WORKFLOW, "utf8")) as { jobs: Record<string, { steps?: { id?: string; run?: string }[] }> };
  const run = doc.jobs["release"]?.steps?.find((s) => s.id === "version")?.run;
  assert.ok(run, "the release job has no step with id: version");
  return run;
}

let jail: StepJail | undefined;
afterEach(() => {
  jail?.dispose();
  jail = undefined;
});

/**
 * The step on main, in a jail whose `git` lists `tags` (newest first, as --sort=-v:refname
 * does) or fails to, describes the newest, and has no commits to log; the level script says
 * `minor`. Returns the step's outputs and the level script's calls.
 */
function run(tags: string[] | "fails") {
  const list = tags === "fails" ? "echo 'fatal: not a git repository' >&2; exit 128" : `printf '%s\\n' ${tags.map((t) => `'${t}'`).join(" ")}`;
  jail = new StepJail({
    stubs: {
      node: "echo 1.2.1",
      git: ['case "$1" in', `  describe) echo ${tags === "fails" ? "''" : `'${tags[0]}'`} ;;`, `  tag) ${list} ;;`, "  log) ;;", '  *) echo "unexpected: git $*" >&2; exit 2 ;;', "esac"].join("\n"),
    },
  });
  const j = jail;
  j.file(j.dir, "scripts/release-level.sh", "echo minor");
  const r = j.run(versionStep(), { cwd: j.dir, env: { GITHUB_REF_NAME: "main" }, name: "Decide the version", noBuild: true });
  const outputs = Object.fromEntries(r.outputs.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const calls = j.calls();
  return { status: r.status, out: r.out, outputs, levels: calls.filter((c) => c[0] === "scripts/release-level.sh"), tagLists: calls.filter((c) => c[0] === "git" && c[1] === "tag") };
}

describe("the last stable tag in the release run", () => {
  it("is the newest tag with no prerelease suffix, and the level is measured from it", () => {
    const r = run(["v1.3.0-beta.2", "v1.2.1", "v1.2.1-beta.1", "v1.2.0"]);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.outputs["stable"], "v1.2.1");
    // Newest first is the step's own ask of git: the stub lists the tags in that order whatever it is asked.
    assert.deepEqual(r.tagLists, [["git", "tag", "-l", "v[0-9]*", "--sort=-v:refname"]]);
    assert.deepEqual(r.levels, [
      ["scripts/release-level.sh", "v1.2.1..HEAD"],
      ["scripts/release-level.sh", "v1.2.1..HEAD"],
    ]);
  });

  it("is empty, without failing, when only prereleases are tagged", () => {
    const r = run(["v1.0.0-beta.2", "v1.0.0-beta.1"]);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.outputs["stable"], "");
  });

  it("fails the step when git cannot list tags, instead of reading it as no stable tag", () => {
    const r = run("fails");
    assert.notEqual(r.status, 0, r.out);
    assert.deepEqual(r.outputs, {}, "the step decided something");
    assert.deepEqual(r.levels, [], "a level was measured with no stable tag read");
  });
});
