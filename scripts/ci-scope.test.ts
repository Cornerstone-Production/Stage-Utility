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
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parse } from "yaml";

import { scratchDir } from "../main/services/fixtures/scratch-dir.js";
import { TEST_INPUTS, WORKER_TESTS, isDocs, readListing, scope, workerTests } from "./ci-scope.ts";
import { type Entry, type Event, listChanged } from "./changed-files-test-helpers.js";
import { ALL, TEST_PATTERNS, TSX_PRELOAD, isTestFile, runnerArgs } from "./run-tests.ts";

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
  const tmp = scratchDir();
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
}

/** The changed-files action, then the script on what it listed. */
function decide(c: Event): Record<string, string> {
  const listed = listChanged(c);
  const tmp = scratchDir();
  const file = path.join(tmp, "files.txt");
  fs.writeFileSync(file, listed.files.map((f) => `${f}\n`).join(""));
  return run({ ALL: String(listed.all), FILES: file });
}
const pr = (...files: Entry[]) => decide({ event: "pull_request", via: "pr", files });

const NOTHING = { checks: "false", "app-build": "false", test: "false", worker: "false", "worker-root": "false" };
/** Every job; the worker job's root steps stay off, since the shards and checks run them. */
const EVERYTHING = { checks: "true", "app-build": "true", test: "true", worker: "true", "worker-root": "false" };
const TESTS = { ...EVERYTHING, "app-build": "false" };
const WORKER = { ...NOTHING, worker: "true", "worker-root": "true" };

describe("ci-scope.ts", () => {
  it("runs nothing for a change to documentation only", () => {
    assert.deepEqual(pr("README.md"), { kind: "docs", ...NOTHING });
    assert.deepEqual(pr("README.md", "docs/ops/distribution.md", "helper/macos/README.md"), { kind: "docs", ...NOTHING });
  });

  it("runs everything for anything under docs/ that is not Markdown", () => {
    // tracked-images.test.ts checks the images, from `git ls-files`, which no read shows.
    for (const f of ["docs/images/x.png", "docs/a.json", "docs/x.sh"]) assert.deepEqual(pr("README.md", f), { kind: "full", ...EVERYTHING }, f);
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

  it("skips only the app build for a change to test files", () => {
    assert.deepEqual(pr("main/services/changelog.test.ts"), { kind: "test", ...TESTS });
    assert.deepEqual(pr("renderer/app/a.test.tsx", "scripts/b.test.ts", "README.md"), { kind: "test", ...TESTS });
    // One definition of a test file with run-tests.ts: a .test.mjs is run by no shard, so it is code here.
    for (const f of ["scripts/kiosk/c.test.mjs", "scripts/c.test.js"]) {
      assert.equal(isTestFile(f), false, f);
      assert.deepEqual(pr("main/services/changelog.test.ts", f), { kind: "full", ...EVERYTHING }, f);
    }
    // Support code a test imports is code: it may be imported by the app too.
    for (const f of ["main/services/fixtures/publish-receiver.ts", "scripts/changed-files-test-helpers.ts", "main/a.test.ts.bak", "main/test.ts"]) {
      assert.deepEqual(pr("main/services/changelog.test.ts", f), { kind: "full", ...EVERYTHING }, f);
    }
  });

  it("runs only the Worker's job, with the root checks that read it, for a change to the Worker", () => {
    assert.deepEqual(pr("publish/servicecue/src/handle.ts"), { kind: "worker", ...WORKER });
    assert.deepEqual(
      pr("publish/servicecue/src/handle.ts", "publish/servicecue/src/handle.test.ts", "publish/servicecue/test/worker.integration.test.ts", "publish/servicecue/package-lock.json", "publish/servicecue/README.md", "docs/ops/servicecue-on-the-web.md"),
      { kind: "worker", ...WORKER },
    );
    // The Worker's README alone is documentation.
    assert.equal(pr("publish/servicecue/README.md").kind, "docs");
    // Look-alikes, and the contract the Worker builds against, are not the Worker.
    for (const f of ["publish/servicecue", "publish/servicecue-notes.ts", "publish/other/x.ts", "main/types/servicecue-publish.ts"]) {
      assert.deepEqual(pr("publish/servicecue/src/handle.ts", f), { kind: "full", ...EVERYTHING }, f);
    }
  });

  it("runs everything for tests and the Worker together", () => {
    assert.deepEqual(pr("publish/servicecue/src/handle.ts", "main/services/servicecue-publisher.test.ts"), { kind: "full", ...EVERYTHING });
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

  it("keeps WORKER_TESTS sorted, one to a line, each a root test that exists", () => {
    assert.deepEqual([...WORKER_TESTS], [...WORKER_TESTS].sort());
    for (const t of WORKER_TESTS) {
      assert.match(t, /\.test\.tsx?$/, t);
      assert.ok(!t.startsWith("publish/servicecue/"), t);
      assert.ok(fs.existsSync(path.join(ROOT, t)), t);
    }
  });

  it("hands the worker job WORKER_TESTS and every one of the Worker's own unit tests", () => {
    const listed = workerTests(ROOT);
    const own = (fs.readdirSync(path.join(ROOT, "publish/servicecue/src"), { recursive: true }) as string[]).filter((f) => f.endsWith(".test.ts"));
    assert.ok(own.length > 0);
    assert.deepEqual(listed, [...WORKER_TESTS, ...own.map((f) => `publish/servicecue/src/${f}`)].sort());
    const r = spawnSync(process.execPath, [SCRIPT, "--worker-tests"], { encoding: "utf8", cwd: ROOT });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split("\n"), listed);
  });

  it("keeps TEST_INPUTS sorted, one to a line, each naming something in docs/ that exists", () => {
    assert.deepEqual([...TEST_INPUTS], [...TEST_INPUTS].sort());
    for (const entry of TEST_INPUTS) {
      assert.ok(fs.existsSync(path.join(ROOT, entry)), entry);
      const md = entry.endsWith(".md") ? entry : `${entry}/x.md`;
      assert.equal(isDocs(md), false, entry);
    }
  });
});

describe("test-reads.ts", () => {
  /**
   * What the preload reports for a test whose process reads `files`: the first with
   * readFileSync, the second with existsSync, the third with the promise API, the fourth
   * by importing it. `owner` is a test the process was started by.
   */
  function reads(t: TestContext, files: string[], owner?: string): string[] {
    const tmp = scratchDir(t);
    const out = path.join(tmp, "out");
    fs.mkdirSync(out);
    const probe = path.join(tmp, "probe.mjs");
    // Both ways a test reads: a named import, and the promise API.
    fs.writeFileSync(
      probe,
      `import { readFileSync, existsSync } from "node:fs";\nimport { readFile } from "node:fs/promises";\nimport { pathToFileURL } from "node:url";\nconst [a, b, c, d] = ${JSON.stringify(files.map((f) => (f ? path.join(ROOT, f) : "")))};\nif (a) readFileSync(a);\nif (b) existsSync(b);\nif (c) await readFile(c);\nif (d) await import(pathToFileURL(d).href, { with: { type: "json" } });\n`,
    );
    const preload = pathToFileURL(path.join(HERE, "test-reads.ts")).href;
    // As the test runner starts a test file: run-tests.ts's flags, and NODE_TEST_CONTEXT.
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: "child-v8", STAGE_UTILITY_TEST_READS: out };
    if (owner === undefined) delete env["STAGE_UTILITY_TEST_FILE"];
    else env["STAGE_UTILITY_TEST_FILE"] = owner;
    const r = spawnSync(process.execPath, ["--import", preload, probe], { encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return fs.readdirSync(out).flatMap((f) => fs.readFileSync(path.join(out, f), "utf8").split("\n").filter(Boolean));
  }

  it("reports a test that reads documentation ci-scope.ts would skip the tests for", (t) => {
    const [line, ...rest] = reads(t, ["README.md", "docs/ops/distribution.md", "STYLE_GUIDE.md"]);
    assert.match(line ?? "", /probe\.mjs reads README\.md, which scripts\/ci-scope\.ts calls documentation/);
    assert.equal(rest.length, 2);
  });

  it("says nothing of a test input or of code", (t) => {
    assert.deepEqual(reads(t, ["docs/release-notes/overrides/1.29.1.json", "docs/integrations", "package.json", "package.json"]), []);
  });

  it("reports a root test that reads or imports the Worker and is not in WORKER_TESTS", (t) => {
    const lines = reads(t, ["publish/servicecue/wrangler.jsonc", "", "", "publish/servicecue/package.json"]);
    assert.equal(lines.length, 2, lines.join("\n"));
    assert.match(lines[0] ?? "", /probe\.mjs reads publish\/servicecue\/wrangler\.jsonc, in the ServiceCue Worker, so a Worker-only change must run it; add it to WORKER_TESTS/);
    assert.match(lines[1] ?? "", /reads publish\/servicecue\/package\.json/);
  });

  it("says nothing of a test in WORKER_TESTS, or of the Worker's own, reading it", (t) => {
    for (const owner of [WORKER_TESTS[0]!, "publish/servicecue/src/handle.test.ts"]) {
      assert.deepEqual(reads(t, ["publish/servicecue/wrangler.jsonc", "", "", "publish/servicecue/package.json"], owner), [], owner);
    }
  });
});

describe("run-tests.ts", () => {
  /** `npm test` on one temporary test file whose body is `body`. */
  function runTests(t: TestContext, body: string, ...extra: string[]): { status: number | null; out: string; file: string } {
    const tmp = scratchDir(t);
    const file = path.join(tmp, "probe.test.ts");
    fs.writeFileSync(file, `import { it } from "node:test";\nimport * as fs from "node:fs";\nit("reads", () => { ${body} });\n`);
    // A runner of its own, not a test file of this one.
    // TMPDIR is the probe's own folder: a value this process's preload cannot have set.
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp };
    for (const k of ["NODE_TEST_CONTEXT", "STAGE_UTILITY_TEST_FILE", "STAGE_UTILITY_TEST_READS"]) delete env[k];
    const r = spawnSync(process.execPath, [path.join(HERE, "run-tests.ts"), ...extra, file], { encoding: "utf8", cwd: ROOT, env });
    return { status: r.status, out: r.stdout + r.stderr, file };
  }

  it("fails a run whose tests all pass when one of them reads documentation, and names it", (t) => {
    const r = runTests(t, `fs.readFileSync(${JSON.stringify(path.join(ROOT, "README.md"))});`);
    assert.match(r.out, /ℹ pass 1\b/);
    assert.match(r.out, /test-reads: \S*probe\.test\.ts reads README\.md, which scripts\/ci-scope\.ts calls documentation/);
    assert.equal(r.status, 1);
  });

  const HERE_TOO = path.join(HERE, "ci-scope.test.ts");
  const OTHER = path.join(HERE, "run-tests.test.ts");

  it("runs the patterns for --all unless a test file is named, keeping every other argument in order", () => {
    const tail = (args: string[]) => runnerArgs(args, "P").slice(7);
    assert.deepEqual(tail([ALL, "--test-shard=2/4"]), ["--test-shard=2/4", ...TEST_PATTERNS]);
    assert.deepEqual(tail([ALL, "--test-name-pattern", "reads"]), ["--test-name-pattern", "reads", ...TEST_PATTERNS]);
    assert.deepEqual(tail([HERE_TOO, "--test-reporter", "spec", OTHER]), ["--test-reporter", "spec", HERE_TOO, OTHER]);
    assert.deepEqual(tail([ALL, OTHER]), [OTHER]);
    assert.deepEqual(tail([path.join(HERE, "run-*.test.ts")]), [path.join(HERE, "run-*.test.ts")]);
    assert.deepEqual(runnerArgs([OTHER], "P").slice(0, 7), ["--import", TSX_PRELOAD, "--import", "P", "--test", "--test-timeout=120000", "--test-concurrency=3"]);
  });

  it("runs the whole suite through run-in-order.ts when it is given --all alone", () => {
    assert.deepEqual(runnerArgs([ALL], "P"), ["--import", TSX_PRELOAD, "--import", "P", "--test-timeout=120000", path.join(HERE, "run-in-order.ts")]);
  });

  it("refuses a .test.mjs instead of running it by name or skipping it", () => {
    assert.throws(() => runnerArgs(["scripts/kiosk/c.test.mjs"], "P"), /c\.test\.mjs is not a test file this suite runs/);
    assert.throws(() => runnerArgs([OTHER, "b.test.js"], "P"), /b\.test\.js is not a test file/);
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/run-tests.ts"), "scripts/kiosk/c.test.mjs"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /c\.test\.mjs is not a test file this suite runs/);
  });

  it("stops with one line when it is given no file, or one that is not there, and never falls back to every test", () => {
    const none = /^Error: name the test files to run, or run `npm test` for the whole suite$/;
    for (const [args, says] of [
      [[], none],
      [[""], none],
      [["--test-name-pattern", "reads"], none],
      [["scripts/ci-scope.ts"], none],
      [["no-such.test.ts"], /^Error: no test file "no-such\.test\.ts"$/],
      [[ALL, "no-such.test.ts"], /^Error: no test file "no-such\.test\.ts"$/],
      [[OTHER, "no-such-*.test.ts"], /^Error: no test file "no-such-\*\.test\.ts"$/],
      // Two names in one argument, as zsh passes an unquoted variable.
      [[`${HERE_TOO} ${OTHER}`], /^Error: no test file ".* .*"$/],
      [[`${HERE_TOO}\n${OTHER}`], /^Error: no test file ".*\\n.*"$/],
    ] as const) assert.throws(() => runnerArgs(args, "P"), (err) => says.test(String(err)), JSON.stringify(args));

    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/run-tests.ts")], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    assert.deepEqual([r.status, r.stdout, r.stderr], [1, "", "Error: name the test files to run, or run `npm test` for the whole suite\n"]);
  });

  it("is asked for every test by npm test and the coverage job, and by nothing else", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    assert.equal(pkg.scripts.test, `node scripts/run-tests.ts ${ALL}`);
    const workflows = path.join(ROOT, ".github/workflows");
    const asks = fs.readdirSync(workflows).flatMap((f) => fs.readFileSync(path.join(workflows, f), "utf8").split("\n").filter((l) => /^[^#]*run-tests\.ts.*--all\b/.test(l)).map(() => f));
    assert.deepEqual(asks, ["coverage.yml"]);
  });

  it("compiles into a tsx cache in this checkout, and leaves a test's temporary directory where it was", (t) => {
    const cache = path.join(ROOT, "node_modules", ".cache", "tsx");
    const since = Date.now() - 1000;
    const r = runTests(t, `if (fs.realpathSync(process.env["TMPDIR"] ?? "") !== fs.realpathSync(import.meta.dirname)) throw new Error("TMPDIR is " + process.env["TMPDIR"]);`);
    assert.equal(r.status, 0, r.out);
    // The probe's compiled code, found by the source path its source map names.
    const probe = `${path.basename(path.dirname(r.file))}/probe.test.ts`;
    const written = fs.existsSync(cache)
      ? fs
          .readdirSync(cache, { recursive: true, withFileTypes: true })
          .map((e) => path.join(e.parentPath, e.name))
          .filter((f) => fs.statSync(f).isFile() && fs.statSync(f).mtimeMs >= since)
      : [];
    assert.ok(
      written.some((f) => fs.readFileSync(f, "utf8").includes(probe)),
      `no entry for ${probe} in ${cache}`,
    );
  });

  it("passes a run that reads nothing it should not, and runs only the file it is given", (t) => {
    const r = runTests(t, `fs.readFileSync(${JSON.stringify(path.join(ROOT, "package.json"))});`, "--test-reporter", "spec");
    assert.match(r.out, /ℹ tests 1\b/);
    assert.doesNotMatch(r.out, /test-reads:/);
    assert.equal(r.status, 0, r.out);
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
    assert.deepEqual(gates.sort(), [
      "checks / Build: app-build",
      "checks / Display bundle has no lookbehind: app-build",
      "checks: checks",
      "test: test",
      "worker / Build the public page's bundle: worker-root",
      "worker / Lint the Worker: worker-root",
      "worker / The root tests that read the Worker: worker-root",
      "worker / Type-check the root: worker-root",
      "worker: worker",
    ]);
    for (const id of ["checks", "test", "worker"]) {
      const job = jobs[id]!;
      assert.deepEqual(job.needs, "scope", id);
      // A scope job that failed runs the job; a skipped one (the release pull request) does not.
      assert.equal(job.if, `\${{ !cancelled() && needs.scope.result != 'skipped' && (needs.scope.result != 'success' || needs.scope.outputs.${id} == 'true') }}`, id);
    }
    // A scope job that failed builds the app too.
    assert.equal(
      jobs["checks"]!.steps.find((x) => x.name === "Build")?.if,
      "${{ needs.scope.result != 'success' || needs.scope.outputs.app-build == 'true' }}",
    );
    assert.deepEqual(Object.keys(jobs).sort(), ["build", "checks", "scope", "test", "worker"]);
  });

  it("runs the root tests that read the Worker through run-tests.ts, on the script's list", () => {
    const step = jobs["worker"]!.steps.find((x) => x.name === "The root tests that read the Worker");
    assert.match(step?.run ?? "", /^set -euo pipefail\nnode scripts\/ci-scope\.ts --worker-tests \| xargs node scripts\/run-tests\.ts\n$/);
    // After the root dependencies it needs are installed.
    const steps = jobs["worker"]!.steps.map((x) => x.name);
    assert.ok(steps.indexOf("Install the root dependencies") < steps.indexOf("Lint the Worker"));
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
