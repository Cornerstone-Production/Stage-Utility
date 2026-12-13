// The runner check (.github/actions/runner-check): the one place that names a job
// GitHub cancelled before any runner took it. survival.yml and codeql.yml both call
// it, so neither carries its own copy to drift from the other.
//
// The action's own shell is run with a stand-in for `gh` that answers the jobs
// endpoint and applies the call's own --jq filter with the real `jq`, so a filter that
// selects the wrong jobs fails. (The real `gh` runs the filter in its own jq; that is
// checked by hand against a live run, not here.)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
interface Step {
  uses?: string;
  run?: string;
  with?: Record<string, string>;
}
interface Job {
  needs?: string | string[];
  permissions?: Record<string, string>;
  steps?: Step[];
}
const workflow = (name: string) => parse(read(`.github/workflows/${name}`)) as { jobs: Record<string, Job> };
const action = parse(read(".github/actions/runner-check/action.yml")) as { runs: { steps: { run: string; env: Record<string, string> }[] } };
const check = action.runs.steps[0];
const SHARED = "$/.github/actions/runner-check";

describe("the runner check is shared", () => {
  it("is called by survival.yml and by codeql.yml, which keep no copy of it", () => {
    for (const name of ["survival.yml", "codeql.yml"]) {
      const job = workflow(name).jobs["runner-check"];
      assert.deepEqual(
        job.steps?.filter((s) => s.uses === SHARED).length,
        1,
        `${name}'s runner-check job does not call ${SHARED}`,
      );
      for (const step of job.steps ?? []) assert.equal(step.run, undefined, `${name} runs its own shell in runner-check`);
      // The action reads the run's jobs and its repository is checked out for it.
      assert.deepEqual(job.permissions, { actions: "read", contents: "read" }, name);
    }
    assert.equal(workflow("survival.yml").jobs["runner-check"].needs, "survival");
    assert.deepEqual(workflow("codeql.yml").jobs["runner-check"].needs, ["swift", "c-cpp"]);
    // The job lists on the endpoint only the action calls.
    for (const name of ["survival.yml", "codeql.yml", "codeql-language.yml"])
      assert.equal(read(`.github/workflows/${name}`).includes("/attempts/"), false, name);
  });

  it("watches survival's matrix jobs, and CodeQL's two macOS analyses", () => {
    const prefixes = (name: string) => workflow(name).jobs["runner-check"].steps?.find((s) => s.uses === SHARED)?.with?.["prefixes"];
    assert.equal(prefixes("survival.yml"), "survival");
    assert.equal(prefixes("codeql.yml"), "swift / Analyze\nc-cpp / Analyze\n");
  });
});

describe("the runner check's own shell", () => {
  interface J {
    name: string;
    conclusion: string;
    runner_name?: string | null;
    steps?: unknown[] | null;
  }
  const starved = (name: string): J => ({ name, conclusion: "cancelled", runner_name: "", steps: [] });

  function run(prefixes: string, jobs: J[]): { status: number | null; out: string } {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "su-runner-check-"));
    try {
      fs.writeFileSync(path.join(tmp, "jobs.json"), JSON.stringify({ jobs }));
      // gh api <endpoint> --paginate --jq <filter>
      fs.writeFileSync(
        path.join(tmp, "gh"),
        `#!/bin/bash
[ "$2" = "repos/o/r/actions/runs/7/attempts/2/jobs" ] || { echo "unexpected endpoint $2" >&2; exit 1; }
while [ $# -gt 0 ]; do [ "$1" = --jq ] && filter="$2"; shift; done
jq -r "$filter" "${tmp}/jobs.json"
`,
        { mode: 0o755 },
      );
      const r = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", check.run], {
        encoding: "utf8",
        env: {
          PATH: `${tmp}:${process.env["PATH"] ?? ""}`,
          GH_TOKEN: "t",
          PREFIXES: prefixes,
          LABEL: "survival",
          ADVICE: "Rerun the job.",
          REPO: "o/r",
          RUN_ID: "7",
          ATTEMPT: "2",
        },
      });
      return { status: r.status, out: r.stdout + r.stderr };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  it("fails naming a cancelled job that had no runner and no steps, and says what to do", () => {
    const r = run("survival", [starved("survival (macos-latest)"), { name: "survival (ubuntu-latest)", conclusion: "success", runner_name: "GitHub Actions 1", steps: [{}] }]);
    assert.equal(r.status, 1);
    assert.match(r.out, /::error title=No runner::survival \(macos-latest\) was cancelled before any runner picked it up\. Rerun the job\./);
    assert.doesNotMatch(r.out, /ubuntu/);
  });

  it("names every such job", () => {
    const r = run("swift / Analyze\nc-cpp / Analyze\n", [starved("swift / Analyze"), starved("c-cpp / Analyze")]);
    assert.equal(r.status, 1);
    assert.match(r.out, /No runner::swift \/ Analyze was/);
    assert.match(r.out, /No runner::c-cpp \/ Analyze was/);
  });

  it("passes, pointing at the log, for a cancelled job that had a runner or ran steps", () => {
    for (const j of [
      { name: "survival (macos-latest)", conclusion: "cancelled", runner_name: "GitHub Actions 3", steps: [] },
      { name: "survival (macos-latest)", conclusion: "cancelled", runner_name: "", steps: [{}] },
    ]) {
      const r = run("survival", [j]);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /The cancelled survival job had a runner; read its log\./);
    }
  });

  it("watches only the named jobs, by prefix", () => {
    // A skipped job's name is a different job; an unrelated starved job is not ours to name.
    const r = run("swift / Analyze\nc-cpp / Analyze\n", [starved("swift / Empty result"), starved("ruby / Analyze"), starved("Detect changed languages")]);
    assert.equal(r.status, 0, r.out);
  });
});
