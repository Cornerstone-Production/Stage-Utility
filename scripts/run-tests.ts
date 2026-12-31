// run-tests.ts — `npm test`. The one place the test file patterns live.
//
// Extra arguments go to Node's test runner ahead of the patterns, which is how CI
// splits the suite across parallel jobs without repeating them:
//
//   npm test                          every test, the longest files first (run-in-order.ts)
//   npm test -- --test-shard=2/4      the second quarter of the files
//   node scripts/run-tests.ts a.test.ts b.test.ts
//                                     those files instead of the patterns (the worker
//                                     job's Worker-only run)
//
// The whole suite, or a shard of it, runs only for --all, which `npm test` passes. A file
// list that came out empty or wrong stops with a line instead.
//
// The patterns used to be written out in package.json and nowhere else. A CI job
// running a shard needs them too, and a second copy is how a new test directory
// ends up run locally and silently skipped in CI.
//
// Every test file's process preloads test-reads.ts, and the run fails when a test reads
// a file scripts/ci-scope.ts would let a pull request skip the tests for.
//
// tsx is loaded through tsx-cached.mjs, which keeps its compiled output in this
// checkout's node_modules/.cache/tsx rather than the machine-wide temporary directory.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { isMain } from "./is-main.ts";

export const TEST_PATTERNS = [
  "main/**/*.test.ts",
  "renderer/**/*.test.ts",
  "renderer/**/*.test.tsx",
  "scripts/**/*.test.ts",
  // The ServiceCue Worker's routing, auth and validation. Its own folder has its
  // own package and node_modules, so the pattern names src/ and never reaches them.
  "publish/servicecue/src/**/*.test.ts",
];

/** The argument that asks for every test. */
export const ALL = "--all";

/**
 * What is a test file: the one definition, shared with scripts/ci-scope.ts. It is the
 * extensions TEST_PATTERNS name. A `.test.mjs` is not one: nothing runs it under
 * `npm test`, a CI shard or coverage, so a change to it must not be scoped as tests.
 */
export const isTestFile = (name: string): boolean => /\.test\.tsx?$/.test(name);

/**
 * The longest one test may run. A test awaiting something that never comes (a
 * write's answer held by a mutation, a stub that never resolves) fails with a
 * name and a reason instead of hanging the suite, and CI, with no output. Far
 * above any real test; a later --test-timeout in the extra arguments wins.
 */
const TEST_TIMEOUT_MS = 120_000;

/**
 * Test files run at once. Node's default is one fewer than the cores, so two runs side by
 * side (su-heavy's two slots) put 18 processes on a 10-core machine. Three keeps a run
 * near the same wall time on its own and leaves cores for a second run and the agents
 * beside it. A later --test-concurrency in the extra arguments wins.
 */
export const TEST_CONCURRENCY = 3;

/**
 * What loads tsx in each test file's process: tsx itself, with its transform cache moved
 * into this checkout (see tsx-cached.mjs for why).
 */
export const TSX_PRELOAD = pathToFileURL(path.join(import.meta.dirname, "tsx-cached.mjs")).href;

/**
 * What every test's process, and what it starts with that environment, is given.
 *
 * PowerShell rewrites one file in its cache folder (StartupProfileData-*, which .NET keeps
 * to start faster) and trusts what it reads there: a damaged one ends it at once with "The
 * given assembly name was invalid". The tests start several at the same time, all with that
 * one file. .NET neither reads nor writes it on a machine with fewer cores than this.
 */
export const TEST_ENV = { DOTNET_MultiCoreJitMinNumCpus: "FFFF" };

/**
 * The runner's command line for run-tests.ts's own arguments. A test file named among
 * them replaces the patterns, which need --all; everything else is the runner's, in its
 * order, so a flag's value given after a space stays with it. With --all and nothing else
 * it is run-in-order.ts, which runs the same files, the longest first. Throws for a named
 * file that is not there, and for no file without --all.
 */
export function runnerArgs(given: readonly string[], preload: string): string[] {
  const args = given.filter((a) => a !== ALL);
  const isFile = (a: string) => !a.startsWith("-") && isTestFile(a);
  // A file named like a test the suite does not run would be handed to Node as a flag's
  // value or ignored by the patterns; say so instead.
  const refused = args.find((a) => !a.startsWith("-") && /\.test\.[cm]?[jt]sx?$/.test(a) && !isTestFile(a));
  if (refused !== undefined) throw new Error(`${refused} is not a test file this suite runs: only *.test.ts and *.test.tsx are (TEST_PATTERNS)`);
  const files = args.filter(isFile);
  // The runner takes a glob, so a name that is one is there when it matches.
  const missing = files.find((f) => !fs.existsSync(f) && fs.globSync(f).length === 0);
  if (missing !== undefined) throw new Error(`no test file ${JSON.stringify(missing)}`);
  if (files.length === 0 && args.length === given.length) throw new Error("name the test files to run, or run `npm test` for the whole suite");
  // The runner passes its flags on to each test file's process. The preload comes after tsx:
  // a TypeScript module Node loads on its own ahead of tsx breaks the router tests.
  const loads = ["--import", TSX_PRELOAD, "--import", preload];
  const limit = `--test-timeout=${TEST_TIMEOUT_MS}`;
  if (args.length === 0) return [...loads, limit, path.join(import.meta.dirname, "run-in-order.ts")];
  return [...loads, "--test", limit, `--test-concurrency=${TEST_CONCURRENCY}`, ...args.filter((a) => !isFile(a)), ...(files.length > 0 ? files : TEST_PATTERNS)];
}

function main(): void {
  const preload = pathToFileURL(path.join(import.meta.dirname, "test-reads.ts")).href;
  let argv: string[];
  try {
    argv = runnerArgs(process.argv.slice(2), preload);
  } catch (err) {
    console.error(String(err));
    process.exit(1);
  }
  // Where test-reads.ts writes what it finds, one file per process.
  const reads = fs.mkdtempSync(path.join(os.tmpdir(), "su-test-reads-"));
  const result = spawnSync(process.execPath, argv, {
    stdio: "inherit",
    env: { ...process.env, ...TEST_ENV, STAGE_UTILITY_TEST_READS: reads },
  });
  const violations = [...new Set(fs.readdirSync(reads).flatMap((f) => fs.readFileSync(path.join(reads, f), "utf8").split("\n").filter(Boolean)))].sort();
  fs.rmSync(reads, { recursive: true, force: true });
  if (result.error) {
    console.error(`could not start the test runner: ${result.error.message}`);
    process.exit(1);
  }
  for (const v of violations) console.error(`test-reads: ${v}`);
  // A runner killed by a signal has no exit status; that is a failure, not a pass.
  process.exit(violations.length > 0 ? 1 : (result.status ?? 1));
}

if (isMain(import.meta.url, process.argv[1])) main();
