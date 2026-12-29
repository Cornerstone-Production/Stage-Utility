// The release gate runs what a pull request's CI runs (.github/workflows/release.yml and ci.yml).
//
// ci.yml runs on pull requests only, so the gate in release.yml is the one check of the MERGED
// tree: two pull requests each green on their own branch meet there first. A check ci.yml runs
// and the gate does not is a defect two green PRs can land together. So every command ci.yml
// runs is in one of two lists below: run by the gate too, or deliberately not, with the reason.
// A new check in ci.yml is red here until someone decides which.
//
// Both workflows are parsed, so a comment or a step name that mentions a command does not count:
// only a step's `run:` does. A command is one line of the script, a line's `&&` chain split into
// its parts, after the step's `env:` as KEY=value: the wrangler check with its
// SERVICECUE_REQUIRE_WRANGLER unset skips instead of failing, so the flag is part of what it is.
// A multi-line script (a loop, an if) is one entry, its lines joined with "; ". Every ci.yml job
// is read, the scope and verdict jobs included, so a step added to any of them shows here.
//
// The gate is the jobs a release waits on that a beta-verified tree skips (the
// `needs.target.outputs.verified != 'true'` condition verified-tree.test.ts reads too). A gate
// step with an `if:` or `continue-on-error` does not count: it can pass without having run.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

const WORKFLOWS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");

interface Step {
  run?: string;
  env?: Record<string, unknown>;
  if?: unknown;
  "continue-on-error"?: unknown;
}
interface Job {
  if?: string;
  needs?: string | string[];
  steps?: Step[];
}
interface Workflow {
  jobs: Record<string, Job>;
}

const load = (name: string) => parse(fs.readFileSync(path.join(WORKFLOWS, name), "utf8")) as Workflow;

/** A step's commands, each after its env. */
function commands(step: Step): string[] {
  if (typeof step.run !== "string") return [];
  const env = Object.entries(step.env ?? {})
    .map(([k, v]) => `${k}=${String(v)} `)
    .sort()
    .join("");
  const lines = step.run
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && l !== "set -euo pipefail");
  const parts = lines.length === 1 ? lines[0]!.split(" && ").map((c) => c.trim()) : [lines.join("; ")];
  return parts.map((c) => env + c);
}

const unique = (list: string[]) => [...new Set(list)].sort();

const ci = load("ci.yml");
const release = load("release.yml");

const ciCommands = unique(
  Object.values(ci.jobs).flatMap((job) => (job.steps ?? []).flatMap(commands)),
);

const gateJobs = Object.entries(release.jobs)
  .filter(([, job]) => /needs\.target\.outputs\.verified != 'true'/.test(job.if ?? ""))
  .map(([id]) => id)
  .sort();

const gateCommands = new Set(
  gateJobs.flatMap((id) =>
    (release.jobs[id]!.steps ?? []).filter((s) => s.if === undefined && s["continue-on-error"] === undefined).flatMap(commands),
  ),
);

/** What ci.yml runs that the release gate runs too. */
const RUN_BY_BOTH = [
  "SERVICECUE_REQUIRE_WRANGLER=1 node --import tsx --test scripts/servicecue-bundle-wrangler.test.ts",
  "node scripts/check-display-bundle.ts",
  "npm --prefix publish/servicecue ci",
  "npm ci --include=dev",
  "npm run lint",
  "npm run servicecue:bundle",
  "npm run type-check",
  "npx vite build",
];

/** What ci.yml runs that the release gate runs in a stricter form: [ci.yml's, the gate's, why]. */
const RUN_STRICTER_BY_THE_GATE: [ci: string, gate: string, reason: string][] = [
  [
    "npm test -- --test-shard=${{ matrix.shard }}/4",
    "UPDATE_REQUIRE_PWSH=1 npm test -- --test-shard=${{ matrix.shard }}/4",
    "a runner without pwsh fails the update-script and installer tests' PowerShell rows instead of skipping them",
  ],
];

/** What ci.yml runs that the release gate deliberately does not, and why. */
const NOT_RUN_BY_THE_GATE: [command: string, reason: string][] = [
  [
    "ALL=${{ steps.files.outputs.all }} FILES=${{ steps.files.outputs.file }} node scripts/ci-scope.ts",
    "decides which of ci.yml's jobs a pull request needs; the gate runs all of them",
  ],
  [
    'CHECKS=${{ needs.checks.result }} CHECKS_WANTED=${{ needs.scope.outputs.checks }} KIND=${{ needs.scope.outputs.kind }} SCOPE=${{ needs.scope.result }} TESTS=${{ needs.test.result }} TESTS_WANTED=${{ needs.scope.outputs.test }} WORKER=${{ needs.worker.result }} WORKER_WANTED=${{ needs.scope.outputs.worker }} echo "scope: $SCOPE ${KIND:-}"; failed=0; verdict() {; if [ "$2" = success ]; then echo "$1: passed"; elif [ "$2" = skipped ] && [ "$SCOPE" = success ] && [ "$3" = false ]; then echo "$1: skipped, not needed for a $KIND change"; else echo "::error::$1: $2"; failed=1; fi; }; verdict "lint, type-check, build" "$CHECKS" "$CHECKS_WANTED"; verdict "tests" "$TESTS" "$TESTS_WANTED"; verdict "worker" "$WORKER" "$WORKER_WANTED"; exit "$failed"',
    "ci.yml's verdict over its own jobs; the release job's needs and if are the gate's",
  ],
  [
    "UPDATE_REQUIRE_PWSH=1 node scripts/run-tests.ts scripts/update-scripts.test.ts",
    "the gate's npm test runs this file in a shard, under the same UPDATE_REQUIRE_PWSH=1 (RUN_STRICTER_BY_THE_GATE)",
  ],
  [
    'bad=$(grep -rnE "uses: [^ ]+@(v[0-9]+|main|master)([^0-9a-f]|$)" .github/workflows/ || true); if [ -n "$bad" ]; then; echo "::error::a mutable action reference can be repointed at new code — pin it to a commit SHA"; echo "$bad"; exit 1; fi; echo "all actions pinned"',
    "reads only the workflow files, which reach beta through a pull request that ran it",
  ],
  [
    "node scripts/ci-scope.ts --worker-tests | xargs node scripts/run-tests.ts",
    "a subset of npm test, which the gate's shards run whole, without the Worker's dependencies: the wrangler test is a verify-checks step for that, and servicecue-bundle-deploy.test.ts's wrangler's-hash tests skip (they look for blake3-wasm, which wrangler no longer installs)",
  ],
  ["npm --prefix publish/servicecue audit --audit-level=high", "an audit answers for the advisories of the day, not the merged tree"],
  ["npm --prefix publish/servicecue run typecheck", "the Worker package's own checks are ci.yml's: the gate has not taken them on"],
  ["npm --prefix publish/servicecue test", "the Worker package's own checks are ci.yml's: the gate has not taken them on (it starts workerd)"],
  ["npm audit --audit-level=high", "an audit answers for the advisories of the day, not the merged tree"],
  ["npm ci", "the gate installs with npm ci --include=dev, the same lockfile with devDependencies whatever NODE_ENV says"],
  ["npx eslint publish/servicecue", "npm run lint (eslint .) covers publish/servicecue"],
];

describe("the release gate runs what a pull request's CI runs", () => {
  it("reads the gate from release.yml: the jobs a verified tree skips, each one the release waits on", () => {
    assert.deepEqual(gateJobs, ["verify-checks", "verify-tests"]);
    const needs = [release.jobs["release"]?.needs ?? []].flat();
    for (const id of gateJobs) assert.ok(needs.includes(id), `the release job does not wait on ${id}`);
  });

  it("runs every check ci.yml runs, but for the listed exceptions", () => {
    assert.deepEqual(
      ciCommands.filter((c) => gateCommands.has(c)),
      RUN_BY_BOTH,
      "ci.yml and the release gate share a different set of commands: a check left the gate, or a new one reached both",
    );
    const stricter = (c: string) => RUN_STRICTER_BY_THE_GATE.some(([ci, gate]) => ci === c && gateCommands.has(gate));
    assert.deepEqual(
      ciCommands.filter((c) => !gateCommands.has(c) && stricter(c)),
      RUN_STRICTER_BY_THE_GATE.map(([ci]) => ci),
      "the gate no longer runs a ci.yml command in the stricter form RUN_STRICTER_BY_THE_GATE names",
    );
    assert.deepEqual(
      ciCommands.filter((c) => !gateCommands.has(c) && !stricter(c)),
      NOT_RUN_BY_THE_GATE.map(([command]) => command),
      "ci.yml runs a command the release gate does not: add it to the gate, or to NOT_RUN_BY_THE_GATE with the reason",
    );
  });

  it("reads every ci.yml job: each one runs steps, none calls another workflow this cannot see into", () => {
    for (const [id, job] of Object.entries(ci.jobs)) assert.ok(Array.isArray(job.steps) && job.steps.length > 0, `ci.yml job ${id} has no steps to read`);
  });
});
