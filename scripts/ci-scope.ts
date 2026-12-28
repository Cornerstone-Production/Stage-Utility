// ci-scope.ts — which of ci.yml's jobs a pull request needs, from the files it changes.
//
//   node scripts/ci-scope.ts                 (ci.yml's `scope` job: reads $ALL and $FILES
//                                             from .github/actions/changed-files, writes
//                                             $GITHUB_OUTPUT)
//   node scripts/ci-scope.ts --worker-tests  (the root tests that read the Worker, one to
//                                             a line, for the worker job)
//
// One place decides it, so the jobs cannot drift from each other or from the docs:
//
//   docs    every file is documentation: nothing runs but the `build` summary
//   test    test files (*.test.ts, .tsx), with or without documentation: lint,
//           type-check, the audit, every test shard and the Worker's job, but not the
//           app build, which no test file is part of
//   worker  files under publish/servicecue/, with or without documentation: the
//           Worker's job alone, which then also runs the root checks that read the
//           Worker (lint of the package, the root type-check, WORKER_TESTS)
//   full    anything else, or tests and Worker files together: every job
//
// Documentation is Markdown, anywhere, except TEST_INPUTS. Anything else under docs/
// is not: an image there is what tracked-images.test.ts checks (from `git ls-files`,
// which test-reads.ts cannot see). TEST_INPUTS are the Markdown files the test suite
// itself reads: a change to one can fail a test. The list is not trusted to stay
// complete by hand: scripts/test-reads.ts watches the files each test opens during
// `npm test`, and the run fails when a test reads one this script calls docs.
//
// When in doubt it runs everything: a listing that could not be read, one that is
// empty and one the action could not finish (`all=true`) are all `full`.
//
// Imports only node: builtins, is-main.ts and run-tests.ts (which imports no more),
// because the `scope` job checks out scripts/ without installing anything.

import * as fs from "node:fs";

import { isMain } from "./is-main.ts";
import { isTestFile } from "./run-tests.ts";

/**
 * The root test files that read or import the Worker (publish/servicecue/), besides
 * the Worker's own tests under publish/servicecue/src, which `--worker-tests` adds.
 * On a Worker-only change they run in the worker job instead of the four shards.
 * Sorted, one to a line. scripts/test-reads.ts fails the suite when a test outside
 * it reads a Worker file.
 */
export const WORKER_TESTS = [
  // Compiles the Worker sources the publish fixtures run in process, as part of main's own program.
  "main/main-program.test.ts",
  // Resolves channel names with the TypeScript checker over main's program, which takes in the Worker sources.
  "main/services/automation-coverage.test.ts",
  "main/services/routes/servicecue-deploy-routes.test.ts",
  "main/services/routes/servicecue-layouts-shape.test.ts",
  "main/services/routes/servicecue-layouts-stored.test.ts",
  "main/services/routes/servicecue-publish-routes.test.ts",
  "main/services/routes/stageplots-routes.test.ts",
  "main/services/secret-compare.test.ts",
  "main/services/servicecue-deployer.test.ts",
  "main/services/servicecue-live-follows-plan.test.ts",
  "main/services/servicecue-publish-client.test.ts",
  "main/services/servicecue-publisher-deploy.test.ts",
  "main/services/servicecue-publisher-failures.test.ts",
  "main/services/servicecue-publisher-live.test.ts",
  "main/services/servicecue-publisher-lost-answer.test.ts",
  "main/services/servicecue-publisher-pco.test.ts",
  "main/services/servicecue-publisher.test.ts",
  "main/services/stageplots-publish.test.ts",
  "main/services/stageplots-restore-drive.test.ts",
  // Lists every call that restarts the server with the TypeScript checker over main's program, which takes in the Worker sources.
  "main/services/update/exit-paths.test.ts",
  // Builds its import graph over the Worker's own source, which test:affected selects tests from.
  "scripts/affected-tests.test.ts",
  "scripts/build-inputs.test.ts",
  "scripts/codeql-workflow.test.ts",
  "scripts/servicecue-bundle-deploy.test.ts",
  // Reads the Worker through the bundle script it starts, a process test-reads.ts does not see.
  "scripts/servicecue-bundle-soft.test.ts",
  "scripts/servicecue-bundle-wrangler.test.ts",
  "scripts/servicecue-bundle.test.ts",
  "scripts/servicecue-deploy-script.test.ts",
  "scripts/servicecue-public-build.test.ts",
  "scripts/servicecue-worker-imports.test.ts",
  // Reads every test file, the Worker's own among them.
  "scripts/shared-test-bases.test.ts",
  "scripts/tooling-imports.test.ts",
  "scripts/tooling-invocations.test.ts",
];

/**
 * The documentation the test suite reads, as a file or a directory of them.
 * Sorted, one to a line. scripts/test-reads.ts fails the suite when a test reads a
 * docs file outside it.
 */
export const TEST_INPUTS = [
  "docs/contributing.md",
  "docs/integrations",
  "docs/reference/widgets.md",
  "docs/release-notes",
];

export type Kind = "docs" | "test" | "worker" | "full";

/**
 * What ci.yml reads, one output each: the `checks` job (lint, type-check, build, audit),
 * its app build step, the four test shards, the Worker package's job, and that job's
 * root checks that read the Worker.
 */
export const OUTPUTS = ["checks", "app-build", "test", "worker", "worker-root"] as const;
export type Runs = Record<(typeof OUTPUTS)[number], boolean>;

const RUNS: Record<Kind, Runs> = {
  docs: { checks: false, "app-build": false, test: false, worker: false, "worker-root": false },
  test: { checks: true, "app-build": false, test: true, worker: true, "worker-root": false },
  worker: { checks: false, "app-build": false, test: false, worker: true, "worker-root": true },
  full: { checks: true, "app-build": true, test: true, worker: true, "worker-root": false },
};

export interface Scope {
  kind: Kind;
  /** Why, for the log. */
  reason: string;
  runs: Runs;
}

const isTestInput = (file: string) => TEST_INPUTS.some((entry) => file === entry || file.startsWith(`${entry}/`));

/** A file only people read: Markdown, and not one the tests read. */
export function isDocs(file: string): boolean {
  return file.endsWith(".md") && !isTestInput(file);
}

/** A file of the ServiceCue Worker's package that is not documentation. */
export function isWorker(file: string): boolean {
  return file.startsWith("publish/servicecue/") && !isDocs(file);
}

const isTest = (file: string) => isTestFile(file) && !isWorker(file);

const make = (kind: Kind, reason: string): Scope => ({ kind, reason, runs: RUNS[kind] });

/** The scope for a change, or `full` when the files are not known (`null`) or none are listed. */
export function scope(files: readonly string[] | null): Scope {
  if (files === null) return make("full", "the changed files could not be listed");
  if (files.length === 0) return make("full", "no changed files were listed");
  const code = files.find((f) => !isDocs(f) && !isWorker(f) && !isTest(f));
  if (code !== undefined) return make("full", `${code} is not documentation, a test or the Worker`);
  const tests = files.some(isTest);
  const worker = files.some(isWorker);
  if (tests && worker) return make("full", "the change touches tests and the Worker");
  if (tests) return make("test", "every changed file is a test or documentation");
  if (worker) return make("worker", "every changed file is the Worker's or documentation");
  return make("docs", "every changed file is documentation");
}

/** What `--worker-tests` prints: WORKER_TESTS and the Worker's own tests under src/. */
export function workerTests(root = process.cwd()): string[] {
  const src = "publish/servicecue/src";
  const own = (fs.readdirSync(`${root}/${src}`, { recursive: true }) as string[])
    .map((f) => `${src}/${f.split("\\").join("/")}`)
    .filter((f) => f.endsWith(".test.ts"));
  return [...WORKER_TESTS, ...own].sort();
}

/** The changed files, or null when the listing is not to be trusted. */
export function readListing(all: string | undefined, file: string | undefined): string[] | null {
  if (all !== "false" || !file) return null;
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {
    return null;
  }
}

function main(): void {
  if (process.argv[2] === "--worker-tests") {
    console.log(workerTests().join("\n"));
    return;
  }
  const s = scope(readListing(process.env["ALL"], process.env["FILES"]));
  const out = [`kind=${s.kind}`, ...OUTPUTS.map((o) => `${o}=${s.runs[o]}`)].map((l) => `${l}\n`).join("");
  const target = process.env["GITHUB_OUTPUT"];
  if (target) fs.appendFileSync(target, out);
  console.log(`scope: ${s.kind} (${s.reason})`);
  console.log(out.trimEnd());
}

if (isMain(import.meta.url, process.argv[1])) main();
