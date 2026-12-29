// test-reads.ts — fails `npm test` when a test reads a file scripts/ci-scope.ts
// would let a pull request skip the tests for.
//
// scripts/run-tests.ts preloads it into every test file's process, and into any
// process a test starts with the test's own flags (process.execArgv). It wraps the
// fs calls that read a file or ask whether one exists and, when the process exits,
// writes each violation to $STAGE_UTILITY_TEST_READS for run-tests.ts to report once
// the suite has ended:
//
//   - a read of a file ci-scope.ts calls documentation. A docs-only pull request runs
//     no tests, so the next change to that file could break this test unseen; add it
//     to TEST_INPUTS in ci-scope.ts.
//   - a read of a file in the ServiceCue Worker's package (an import is one: tsx and
//     Node read the source through fs) by a root test not in WORKER_TESTS. A
//     Worker-only pull request runs only those, in the worker job.
//
// It also fails the run when a test dials Planning Center for real. A test that configures
// an account with fake credentials and does not stub the transport (fixtures/pco-request.ts)
// reaches api.planningcenteronline.com and gets a 401; the dial is refused here, and the
// test file is named in the report. Only `fetch` and node:https are wrapped; a test that
// replaces globalThis.fetch with its own answer never reaches the wrapper, as it should.
//
// And it starts the watch that stops a test file taking too much memory (test-memory.ts).
//
// Listing a directory and a stat are not reads: a test that walks the tree for one
// kind of file stats every file it passes, and reads only the ones it wants.
//
// Not seen: a file read by anything but Node (a shell script's `cat`), a Node process a
// test starts without its flags, one started with an environment that drops
// $STAGE_UTILITY_TEST_READS, and one killed before it can exit.

import module from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { WORKER_TESTS, isDocs, isWorker } from "./ci-scope.ts";
import { limitMemory } from "./test-memory.ts";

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

// Every path a watched call names inside the repository, checked once, at exit: the
// wrappers do no more than a string test and a Set insert, since they run on every
// fs call of every test.
const named = new Set<string>();

function note(target: unknown): void {
  if (typeof target === "string") {
    if (target.startsWith(ROOT) || target.startsWith("file:")) named.add(target);
    else if (!path.isAbsolute(target)) named.add(path.join(process.cwd(), target));
  } else if (target instanceof URL) named.add(target.href);
}

function report(test: string, out: string): void {
  const lines = new Set<string>();
  for (const target of named) {
    const file = repoPath(target);
    const why = file === undefined ? undefined : violation(test, file);
    if (why !== undefined) lines.add(`${test} ${why}\n`);
  }
  if (lines.size > 0) fs.writeFileSync(path.join(out, `${process.pid}.txt`), [...lines].join(""));
}

/** The calls that read a file or ask whether it is there, on fs and fs/promises. */
const READS = ["readFile", "readFileSync", "open", "openSync", "openAsBlob", "createReadStream", "exists", "existsSync", "access", "accessSync", "copyFile", "copyFileSync", "cp", "cpSync"];

/** Hosts no test may reach: the real Planning Center API. */
const FORBIDDEN_HOST = /(?:^|\.)planningcenteronline\.com$/i;

/** The host a fetch or request argument names, or undefined when it cannot be read. */
export function hostOf(target: unknown): string | undefined {
  try {
    if (typeof target === "string") return new URL(target).hostname;
    if (target instanceof URL) return target.hostname;
    if (target instanceof Request) return new URL(target.url).hostname;
    if (typeof target === "object" && target !== null) {
      const o = target as { hostname?: unknown; host?: unknown };
      const h = typeof o.hostname === "string" ? o.hostname : typeof o.host === "string" ? o.host : undefined;
      return h?.replace(/:\d+$/, "");
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Why a test may not dial `host`, or undefined. */
export function dialViolation(host: string | undefined): string | undefined {
  if (host !== undefined && FORBIDDEN_HOST.test(host)) return `dialled ${host}, the real Planning Center API; stub the transport with stubPcoRequest (main/services/fixtures/pco-request.ts)`;
  return undefined;
}

function watchNetwork(test: string, out: string): void {
  const dialled = new Set<string>();
  const refuse = (target: unknown): void => {
    const why = dialViolation(hostOf(target));
    if (why === undefined) return;
    dialled.add(`${test} ${why}\n`);
    throw new Error(`test-reads: ${test} ${why}`);
  };
  process.on("exit", () => {
    if (dialled.size > 0) fs.writeFileSync(path.join(out, `${process.pid}-net.txt`), [...dialled].join(""));
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = function (this: unknown, input: Parameters<typeof fetch>[0], init?: RequestInit) {
    try {
      refuse(input);
    } catch (err) {
      return Promise.reject(err);
    }
    return realFetch.call(this, input, init);
  } as typeof fetch;
  const https = require("node:https") as typeof import("node:https");
  for (const name of ["request", "get"] as const) {
    const original = https[name] as (...a: unknown[]) => unknown;
    (https as unknown as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
      refuse(args[0]);
      return original.apply(this, args);
    };
  }
  module.syncBuiltinESMExports();
}

function watch(test: string, out: string): void {
  process.on("exit", () => report(test, out));
  watchNetwork(test, out);
  for (const target of [fs, fsp] as unknown as Record<string, unknown>[]) {
    for (const name of READS) {
      const original = target[name];
      if (typeof original !== "function") continue;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        note(args[0]);
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      };
      Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
      target[name] = wrapped;
    }
  }
  // `import { readFileSync } from "node:fs"` binds to a copy of the exports; this updates it.
  module.syncBuiltinESMExports();
}

const test = OUT ? owner() : undefined;
if (test !== undefined) {
  watch(test, OUT!);
  limitMemory(test, OUT!);
}
