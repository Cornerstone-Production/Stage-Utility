// The beta release wait (.github/workflows/beta-release-wait.yml).
//
// The workflow is parsed, not searched, and its one step's shell is run as written, with
// `date`, `sleep` and `gh` stood in for on PATH: the test and the workflow cannot drift,
// because there is no second copy of the arithmetic. What this cannot drive is a real push
// to beta, the repository_dispatch it sends, or GitHub's cancelling of a waiting run; those
// are GitHub's, and are pinned here only as the configuration that asks for them.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

const WORKFLOWS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  "timeout-minutes"?: number;
  concurrency?: unknown;
  permissions?: Record<string, string>;
  steps?: Step[];
}
const doc = parse(fs.readFileSync(path.join(WORKFLOWS, "beta-release-wait.yml"), "utf8")) as {
  on: Record<string, { branches?: string[]; types?: string[] }>;
  concurrency?: unknown;
  permissions?: unknown;
  jobs: Record<string, Job>;
};
const job = doc.jobs["wait"];
const step = job?.steps?.find((st) => st.run !== undefined);
const signal = doc.jobs["signal"];
const signalStep = signal?.steps?.find((st) => st.run !== undefined);

const bin = fs.mkdtempSync(path.join(os.tmpdir(), "su-beta-wait-"));
after(() => fs.rmSync(bin, { recursive: true, force: true }));
const calls = path.join(bin, "calls");
fs.writeFileSync(path.join(bin, "date"), `#!/bin/sh\necho "$FAKE_NOW"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, "sleep"), `#!/bin/sh\necho "sleep $*" >> "${calls}"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "gh $*" >> "${calls}"\nexit "\${GH_EXIT:-0}"\n`, { mode: 0o755 });

/** Run the step at the given UTC time on 5 Dec 2026; what it slept, dispatched and logged. */
function at(h: number, m: number, s: number, ghExit = 0) {
  assert.ok(step?.run, "the wait job has no step with a run");
  fs.writeFileSync(calls, "");
  const r = spawnSync("bash", ["-c", step.run], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, FAKE_NOW: String(Date.UTC(2026, 11, 5, h, m, s) / 1000), MERGE_SHA: "0123456789abcdef", GH_EXIT: String(ghExit) },
  });
  return { status: r.status, calls: fs.readFileSync(calls, "utf8").trim().split("\n"), log: r.stdout.trim().split("\n"), err: r.stderr };
}

describe("the wait runs to the next top of the hour, at least two minutes away", () => {
  const cases: Array<[string, [number, number, number], number, string]> = [
    ["14:05:00 waits 55 min to 15:00", [14, 5, 0], 3300, "15:00 UTC (in 55 min)"],
    ["14:58:00 waits 2 min to 15:00", [14, 58, 0], 120, "15:00 UTC (in 2 min)"],
    ["14:58:01 waits past 15:00 to 16:00, the longest wait", [14, 58, 1], 3719, "16:00 UTC (in 62 min)"],
    ["14:59:30 waits past 15:00 to 16:00", [14, 59, 30], 3630, "16:00 UTC (in 61 min)"],
    ["14:00:00 exactly waits a full hour", [14, 0, 0], 3600, "15:00 UTC (in 60 min)"],
    ["23:30:00 crosses the day to 00:00", [23, 30, 0], 1800, "00:00 UTC (in 30 min)"],
    ["23:59:30 crosses the day to 01:00", [23, 59, 30], 3630, "01:00 UTC (in 61 min)"],
  ];
  for (const [name, [h, m, s], seconds, when] of cases) {
    it(name, () => {
      const r = at(h, m, s);
      assert.equal(r.status, 0, r.err);
      assert.deepEqual(r.calls, [`sleep ${seconds}`, "gh workflow run release.yml --ref beta"]);
      assert.equal(r.log[0], `[release] merge 0123456 seen; dispatching the beta release at ${when}`);
      assert.equal(r.log[1], `[release] dispatched the beta release for ${when.slice(0, 9)}`);
    });
  }

  it("fails the run when the dispatch fails, rather than logging it as sent", () => {
    const r = at(14, 5, 0, 1);
    assert.notEqual(r.status, 0);
    assert.equal(r.log.length, 1, r.log.join("\n"));
  });

  it("times out only after the longest wait, 3719 s, with room for the runner", () => {
    assert.equal(job["timeout-minutes"], 75);
  });
});

describe("it only waits and dispatches", () => {
  it("a push to beta only signals; the wait starts from the repository_dispatch it sends", () => {
    assert.deepEqual(Object.keys(doc.on).sort(), ["push", "repository_dispatch"]);
    assert.deepEqual(doc.on.push.branches, ["beta"]);
    assert.deepEqual(doc.on.repository_dispatch.types, ["beta-merged"]);
    assert.equal(signal.if, "github.event_name == 'push'");
    assert.equal(job.if, "github.event_name == 'repository_dispatch'");
  });

  it("the push sends the dispatch with the merge's sha, and nothing else", () => {
    assert.ok(signalStep?.run, "the signal job has no step with a run");
    fs.writeFileSync(calls, "");
    const r = spawnSync("bash", ["-c", signalStep.run], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, GH_REPO: "o/r", GITHUB_SHA: "0123456789abcdef" } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readFileSync(calls, "utf8").trim().split("\n"), ["gh api repos/o/r/dispatches -f event_type=beta-merged -f client_payload[sha]=0123456789abcdef"]);
    assert.deepEqual(signal.permissions, { contents: "write" });
    assert.equal(signal.steps?.length, 1);
  });

  it("a newer merge cancels the run still waiting, and never the signal", () => {
    assert.equal(doc.concurrency, undefined);
    assert.equal(signal.concurrency, undefined);
    assert.deepEqual(job.concurrency, { group: "beta-release-wait", "cancel-in-progress": true });
  });

  it("checks out nothing and runs no action, with the dispatch its one permission", () => {
    assert.deepEqual(Object.keys(doc.jobs).sort(), ["signal", "wait"]);
    assert.deepEqual(doc.permissions, {});
    assert.deepEqual(job.permissions, { actions: "write" });
    assert.equal(job.steps?.length, 1, "a second step can check out or run code");
    assert.equal(step?.uses, undefined);
    assert.equal(signalStep?.uses, undefined);
    assert.deepEqual(step?.env, { GH_TOKEN: "${{ github.token }}", GH_REPO: "${{ github.repository }}", MERGE_SHA: "${{ github.event.client_payload.sha }}" });
  });

  it("dispatches a workflow that takes a dispatch on beta", () => {
    const release = parse(fs.readFileSync(path.join(WORKFLOWS, "release.yml"), "utf8")) as { on: Record<string, unknown> };
    assert.ok("workflow_dispatch" in release.on);
  });
});
