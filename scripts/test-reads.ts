// test-reads.ts — fails `npm test` when a test reads a file scripts/ci-scope.ts
// would let a pull request skip the tests for.
//
// scripts/run-tests.ts preloads it into every test file's process, and into any
// process a test starts with the test's own flags (process.execArgv). It wraps the fs calls that read a file or ask whether one exists, and writes each
// violation to $STAGE_UTILITY_TEST_READS for run-tests.ts to report once the
// suite has ended:
//
//   - a read of a file ci-scope.ts calls documentation. A docs-only pull request runs
//     no tests, so the next change to that file could break this test unseen; add it
//     to TEST_INPUTS in ci-scope.ts.
//   - a read or import of a file in the ServiceCue Worker's package by a root test not
//     in WORKER_TESTS. A Worker-only pull request runs only those, in the worker job.
//
// Listing a directory and a stat are not reads: a test that walks the tree for one
// kind of file stats every file it passes, and reads only the ones it wants.
//
// Not seen: a file read by anything but Node (a shell script's `cat`), a Node process a
// test starts without its flags, and one started with an environment that drops
// $STAGE_UTILITY_TEST_READS.

import module from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { WORKER_TESTS, isDocs, isWorker } from "./ci-scope.ts";

// The modules themselves, not an ESM namespace, whose properties cannot be replaced.
const require = module.createRequire(import.meta.url);
const fs = require("node:fs") as typeof import("node:fs");
const fsp = require("node:fs/promises") as typeof import("node:fs/promises");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env["STAGE_UTILITY_TEST_READS"];

/**
 * The test file this process belongs to, relative to the repository. A test file's
 * own process has NODE_TEST_CONTEXT; a process a test starts inherits the name. The
 * runner itself has neither and is not watched.
 */
function owner(): string | undefined {
  const inherited = process.env["STAGE_UTILITY_TEST_FILE"];
  if (inherited) return inherited;
  if (!process.env["NODE_TEST_CONTEXT"] || !process.argv[1]) return undefined;
  const name = path.relative(ROOT, path.resolve(process.argv[1])).split(path.sep).join("/");
  process.env["STAGE_UTILITY_TEST_FILE"] = name;
  return name;
}

/** The repository-relative path a call names, or undefined for anything outside it. */
function repoPath(target: unknown): string | undefined {
  let p: string;
  if (typeof target === "string") p = target.startsWith("file:") ? fileURLToPath(target) : target;
  else if (target instanceof URL) p = fileURLToPath(target);
  else return undefined;
  const rel = path.relative(ROOT, path.resolve(p));
  if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  const name = rel.split(path.sep).join("/");
  return name.split("/").includes("node_modules") ? undefined : name;
}

/** What is wrong with `test` reading `file`, or undefined. */
export function violation(test: string, file: string): string | undefined {
  if (isDocs(file)) return `reads ${file}, which scripts/ci-scope.ts calls documentation, so a docs-only change to it runs no tests; add it to TEST_INPUTS`;
  if (isWorker(file) && !test.startsWith("publish/servicecue/") && !WORKER_TESTS.includes(test)) {
    return `reads ${file}, in the ServiceCue Worker, so a Worker-only change must run it; add it to WORKER_TESTS in scripts/ci-scope.ts`;
  }
  return undefined;
}

const seen = new Set<string>();

function record(test: string, target: unknown): void {
  const file = repoPath(target);
  if (file === undefined || seen.has(file)) return;
  seen.add(file);
  const why = violation(test, file);
  if (why !== undefined) fs.appendFileSync(path.join(OUT!, `${process.pid}.txt`), `${test} ${why}\n`);
}

/** The calls that read a file or ask whether it is there, on fs and fs/promises. */
const READS = ["readFile", "readFileSync", "open", "openSync", "createReadStream", "exists", "existsSync", "access", "accessSync", "copyFile", "copyFileSync", "cp", "cpSync"];

function watch(test: string): void {
  for (const target of [fs, fsp] as unknown as Record<string, unknown>[]) {
    for (const name of READS) {
      const original = target[name];
      if (typeof original !== "function") continue;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        record(test, args[0]);
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      };
      Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
      target[name] = wrapped;
    }
  }
  // `import { readFileSync } from "node:fs"` binds to a copy of the exports; this updates it.
  module.syncBuiltinESMExports();
  // An import is a read too, whoever's loader reads the file.
  module.registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      record(test, resolved.url);
      return resolved;
    },
  });
}

const test = OUT ? owner() : undefined;
if (test !== undefined) watch(test);
