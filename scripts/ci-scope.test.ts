// Which of ci.yml's jobs a pull request runs (scripts/ci-scope.ts), the guard that keeps
// its list of test-read documentation complete (scripts/test-reads.ts), and the workflow
// that reads both (.github/workflows/ci.yml).
//
// The script is run as the `scope` job runs it, after the changed-files action's own
// shell with a stand-in for `gh`, so a listing that fails or comes back empty is seen to
// run everything. The preload is run in a real Node process reading real files. The
// workflow is parsed, not searched, and the `build` summary's own shell is run against
// each result a job can have.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parse } from "yaml";

import { TEST_INPUTS, isDocs, readListing, scope } from "./ci-scope.ts";
import { type Entry, type Event, listChanged } from "./changed-files-test-helpers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const SCRIPT = path.join(HERE, "ci-scope.ts");

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
}
const workflow = parse(fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8")) as {
  on: Record<string, Record<string, unknown> | null>;
  jobs: Record<string, Job>;
};

/** The outputs ci-scope.ts writes for `env`, as the `scope` job runs it. */
function run(env: Record<string, string>): Record<string, string> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "su-ci-scope-"));
  try {
    const out = path.join(tmp, "output");
    fs.writeFileSync(out, "");
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", GITHUB_OUTPUT: out, ...env } });
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries(
      fs
        .readFileSync(out, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The changed-files action, then the script on what it listed. */
function decide(c: Event): Record<string, string> {
  const listed = listChanged(c);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "su-ci-scope-files-"));
  try {
    const file = path.join(tmp, "files.txt");
    fs.writeFileSync(file, listed.files.map((f) => `${f}\n`).join(""));
    return run({ ALL: String(listed.all), FILES: file });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
const pr = (...files: Entry[]) => decide({ event: "pull_request", via: "pr", files });

const NOTHING = { checks: "false", test: "false", worker: "false" };
const EVERYTHING = { checks: "true", test: "true", worker: "true" };

describe("ci-scope.ts", () => {
  it("runs nothing for a change to documentation only", () => {
    assert.deepEqual(pr("README.md"), { kind: "docs", ...NOTHING });
    assert.deepEqual(pr("README.md", "docs/ops/distribution.md", "docs/images/x.png", "helper/macos/README.md"), { kind: "docs", ...NOTHING });
  });

  it("runs everything for a change to documentation a test reads", () => {
    // #1039 changed an override with no test run, and the next release run failed on it.
    for (const f of ["docs/release-notes/overrides/1.29.1.json", "docs/release-notes/1.29.1.md", "docs/integrations/obs.md", "docs/reference/widgets.md", "docs/contributing.md"]) {
      assert.deepEqual(pr("README.md", f), { kind: "full", ...EVERYTHING }, f);
    }
  });

  it("runs everything for a change to anything else, and for one mixed with documentation", () => {
    for (const f of ["main/server.ts", "package.json", ".github/workflows/ci.yml", "scripts/ci-scope.ts", "docs.ts", "docsx/a.md.ts"]) {
      assert.deepEqual(pr("README.md", f), { kind: "full", ...EVERYTHING }, f);
    }
  });

  it("counts the path a renamed file came from", () => {
    assert.equal(pr({ filename: "docs/moved.md", previous_filename: "main/moved.ts" }).kind, "full");
  });

  it("runs everything when the files cannot be listed, or none are", () => {
    assert.deepEqual(decide({ event: "pull_request", via: "pr", files: "error" }), { kind: "full", ...EVERYTHING });
    assert.deepEqual(decide({ event: "pull_request", via: "pr", files: [] }), { kind: "full", ...EVERYTHING });
    assert.deepEqual(decide({ event: "workflow_dispatch", via: "none" }), { kind: "full", ...EVERYTHING });
    assert.deepEqual(run({ ALL: "false", FILES: "/nonexistent/files.txt" }), { kind: "full", ...EVERYTHING });
    assert.deepEqual(run({}), { kind: "full", ...EVERYTHING });
    assert.equal(readListing("true", "/dev/null"), null);
    assert.equal(scope([]).kind, "full");
    assert.equal(scope(null).kind, "full");
  });

  it("keeps TEST_INPUTS sorted, one to a line, each naming something in docs/ that exists", () => {
    assert.deepEqual([...TEST_INPUTS], [...TEST_INPUTS].sort());
    for (const entry of TEST_INPUTS) {
      assert.ok(entry.startsWith("docs/") || entry.endsWith(".md"), entry);
      assert.ok(fs.existsSync(path.join(ROOT, entry)), entry);
      assert.equal(isDocs(entry.endsWith("/") ? `${entry}x.md` : entry), false, entry);
    }
  });
});

describe("test-reads.ts", () => {
  /** What the preload reports for a test whose process reads `files`. */
  function reads(files: string[]): string[] {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "su-test-reads-"));
    try {
      const out = path.join(tmp, "out");
      fs.mkdirSync(out);
      const probe = path.join(tmp, "probe.mjs");
      // Both ways a test reads: a named import, and the promise API.
      fs.writeFileSync(
        probe,
        `import { readFileSync, existsSync } from "node:fs";\nimport { readFile } from "node:fs/promises";\nconst [a, b, c] = ${JSON.stringify(files.map((f) => path.join(ROOT, f)))};\nif (a) readFileSync(a);\nif (b) existsSync(b);\nif (c) await readFile(c);\n`,
      );
      const preload = pathToFileURL(path.join(HERE, "test-reads.ts")).href;
      // As the test runner starts a test file: run-tests.ts's flags, and NODE_TEST_CONTEXT.
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: "child-v8", STAGE_UTILITY_TEST_READS: out };
      delete env["STAGE_UTILITY_TEST_FILE"];
      const r = spawnSync(process.execPath, ["--import", preload, probe], { encoding: "utf8", env });
      assert.equal(r.status, 0, r.stderr);
      return fs.readdirSync(out).flatMap((f) => fs.readFileSync(path.join(out, f), "utf8").split("\n").filter(Boolean));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  it("reports a test that reads documentation ci-scope.ts would skip the tests for", () => {
    const [line, ...rest] = reads(["README.md", "docs/ops/distribution.md", "STYLE_GUIDE.md"]);
    assert.match(line ?? "", /probe\.mjs reads README\.md, which scripts\/ci-scope\.ts calls documentation/);
    assert.equal(rest.length, 2);
  });

  it("says nothing of a test input or of code", () => {
    assert.deepEqual(reads(["docs/release-notes/overrides/1.29.1.json", "docs/integrations", "package.json"]), []);
  });
});

describe("ci.yml", () => {
  const jobs = workflow.jobs;
  const RELEASE_PR = "github.event_name == 'pull_request' && github.head_ref == 'beta' && github.base_ref == 'main'";

  it("runs on every pull request, documentation included, and leaves skipping to the scope job", () => {
    assert.ok("pull_request" in workflow.on);
    assert.equal(workflow.on["pull_request"], null);
    assert.ok("workflow_dispatch" in workflow.on);
  });

  it("decides the scope with ci-scope.ts on the changed-files action's listing, and skips the release pull request", () => {
    const s = jobs["scope"]!;
    assert.equal(s.if, `\${{ !(${RELEASE_PR}) }}`);
    assert.equal(s.permissions?.["pull-requests"], "read");
    const files = s.steps.find((x) => x.uses === "$/.github/actions/changed-files");
    assert.ok(files?.uses, "no step lists the changed files");
    const decideStep = s.steps.find((x) => x.run?.trim() === "node scripts/ci-scope.ts");
    assert.ok(decideStep, "no step runs ci-scope.ts");
    assert.equal(decideStep.env?.["ALL"], "${{ steps.files.outputs.all }}");
    assert.equal(decideStep.env?.["FILES"], "${{ steps.files.outputs.file }}");
    // Every output the script writes is passed on, and nothing else.
    assert.deepEqual(
      Object.entries(s.outputs ?? {}).sort(),
      Object.keys(run({})).sort().map((k) => [k, `\${{ steps.${decideStep.id}.outputs.${k} }}`]),
    );
  });

  it("gates every job on the scope job's outputs, and only those", () => {
    // Each line: where a condition is, and the scope output it reads. Job-level and step-level.
    const gates: string[] = [];
    for (const [id, job] of Object.entries(jobs)) {
      for (const m of (job.if ?? "").matchAll(/needs\.scope\.outputs\.([\w-]+)/g)) gates.push(`${id}: ${m[1]}`);
      for (const step of job.steps) for (const m of (step.if ?? "").matchAll(/needs\.scope\.outputs\.([\w-]+)/g)) gates.push(`${id} / ${step.name}: ${m[1]}`);
    }
    assert.deepEqual(gates.sort(), ["checks: checks", "test: test", "worker: worker"]);
    for (const id of ["checks", "test", "worker"]) {
      const job = jobs[id]!;
      assert.deepEqual(job.needs, "scope", id);
      // A scope job that failed runs the job; a skipped one (the release pull request) does not.
      assert.equal(job.if, `\${{ !cancelled() && needs.scope.result != 'skipped' && (needs.scope.result != 'success' || needs.scope.outputs.${id} == 'true') }}`, id);
    }
    assert.deepEqual(Object.keys(jobs).sort(), ["build", "checks", "scope", "test", "worker"]);
  });

  describe("the build summary", () => {
    const build = jobs["build"]!;
    const step = build.steps[0]!;

    it("waits for every job and is skipped only with the scope job", () => {
      assert.deepEqual(build.needs, ["scope", "checks", "test", "worker"]);
      assert.equal(build.if, "${{ !cancelled() && needs.scope.result != 'skipped' }}");
      assert.equal(build.steps.length, 1);
    });

    type Result = "success" | "failure" | "cancelled" | "skipped";
    /** Whether the summary passes for these results and scope outputs. */
    function summary(r: { scope: Result; checks: Result; test: Result; worker: Result }, wanted: Record<string, string>): { ok: boolean; log: string } {
      // Fill the step's env from what the expressions would read. A job that failed keeps the
      // outputs it wrote before failing, so the outputs are filled whatever the scope job's result.
      const env: Record<string, string> = { PATH: process.env["PATH"] ?? "" };
      for (const [k, v] of Object.entries(step.env ?? {})) {
        const m = /^\$\{\{ needs\.([\w-]+)\.(result|outputs\.([\w-]+)) \}\}$/.exec(v);
        assert.ok(m, `${k}: ${v}`);
        env[k] = m[2] === "result" ? r[m[1] as keyof typeof r] : (wanted[m[3]!] ?? "");
      }
      const p = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!], { encoding: "utf8", env });
      return { ok: p.status === 0, log: p.stdout + p.stderr };
    }
    const ok = "success" as const;

    it("passes when every job passed", () => {
      assert.equal(summary({ scope: ok, checks: ok, test: ok, worker: ok }, EVERYTHING).ok, true);
    });

    it("passes when a job the scope did not ask for was skipped", () => {
      const r = summary({ scope: ok, checks: "skipped", test: "skipped", worker: "skipped" }, NOTHING);
      assert.equal(r.ok, true, r.log);
      assert.match(r.log, /skipped/);
    });

    it("fails on any job that failed or was cancelled, whatever the scope asked for", () => {
      for (const bad of ["failure", "cancelled"] as const) {
        for (const job of ["checks", "test", "worker"] as const) {
          for (const wanted of [EVERYTHING, NOTHING]) {
            const r = { scope: ok, checks: ok, test: ok, worker: ok, [job]: bad };
            assert.equal(summary(r, wanted).ok, false, `${job} ${bad}`);
          }
        }
      }
    });

    it("fails on a job skipped that the scope asked for, or skipped because the scope job did not succeed", () => {
      assert.equal(summary({ scope: ok, checks: "skipped", test: ok, worker: ok }, EVERYTHING).ok, false);
      assert.equal(summary({ scope: "failure", checks: "skipped", test: "skipped", worker: "skipped" }, NOTHING).ok, false);
      assert.equal(summary({ scope: "failure", checks: ok, test: ok, worker: ok }, NOTHING).ok, true);
    });
  });
});
