// run-in-order.ts — the whole suite with its longest files first, for `npm test`.
//
// A run takes TEST_CONCURRENCY files at a time, and Node's command line starts them by
// name, so scripts/update-scripts.test.ts, the longest of all, used to start near the end
// and hold the run open alone. node:test's run() keeps the order it is handed.
//
// LONGEST only orders. The files come from TEST_PATTERNS, so a file that is new, or not
// named here, runs after these, by name. A shard, a flag or a named file goes to the
// command line instead (run-tests.ts): CI splits the suite by its own order.

import * as fs from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";

import { isMain } from "./is-main.ts";
import { TEST_CONCURRENCY, TEST_PATTERNS } from "./run-tests.ts";

/** The files that take over a minute and a half, longest first. A longer list was tried on
 *  the times of a real run and gained nothing: only one that starts late holds the run open. */
export const LONGEST = [
  "scripts/update-scripts.test.ts",
  "main/services/boot-stored-shapes.test.ts",
  "main/services/updater-fail-closed.test.ts",
];

/** `files`, each once: those in `longest`, in its order, and then the rest by name. */
export function longestFirst(files: readonly string[], longest: readonly string[] = LONGEST): string[] {
  const all = new Set(files);
  return [...new Set([...longest.filter((f) => all.has(f)), ...[...all].sort()])];
}

/** Run `files` in the order given, printed as `node --test` prints them. The exit code is
 *  1 until the run has said that all of it passed. Each file's process gets this one's
 *  flags, as it does from `node --test`: the preloads and the time limit. */
export function runInOrder(files: string[]): void {
  if (files.length === 0) throw new Error(`no test files under ${process.cwd()}`);
  process.exitCode = 1;
  run({ files, concurrency: TEST_CONCURRENCY })
    .on("test:summary", ({ file, success }) => {
      if (file === undefined && success) process.exitCode = 0;
    })
    .compose(spec)
    .pipe(process.stdout);
}

if (isMain(import.meta.url, process.argv[1])) runInOrder(longestFirst(fs.globSync(TEST_PATTERNS, { exclude: ["**/node_modules/**"] })));
