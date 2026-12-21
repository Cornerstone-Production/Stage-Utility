// affected-tests.ts — `npm run test:affected`. Runs the test files a change can reach,
// not the whole suite.
//
//   npm run test:affected                    what this branch changed since origin/beta,
//                                            plus uncommitted and untracked files
//   npm run test:affected -- --base main     against another base
//   npm run test:affected -- a.ts b.tsx      exactly these files, whatever git says
//   npm run test:affected -- --list          print the selection, run nothing
//   npm run test:affected -- --test-name-pattern=x
//                                            any other flag goes to the test runner, so
//                                            a flag's value is written with `=`: a bare
//                                            word is read as a changed file
//
// A test is selected when it imports a changed file, directly or through any chain of
// imports (a type-only import counts: it can change what compiles and how code behaves),
// or is itself changed. The graph is read from the source, with the TypeScript
// scanner, over .ts, .tsx and .mjs under main/, renderer/, scripts/ and
// publish/servicecue/src, plus the top-level files (server.ts). It resolves a relative
// import, a `.js` specifier that names a `.ts` file, and the path aliases in tsconfig.json.
//
// What it cannot see is a test that reads or spawns a file at run time instead of
// importing it, so this is for the loop while working. `npm test` stays the gate before
// a pull request.
//
// It runs everything, naming the reason on one line, when it cannot be sure: a changed
// package.json, lockfile or tsconfig; anything the test runner itself loads (run-tests.ts,
// test-reads.ts and what they import); a file that was deleted; a file nothing imports that
// is not documentation (a workflow, a shell script: tests read those at run time); and a
// changed file with an import it cannot resolve.
//
// Plain `node` runs this, so it keeps to what erasing types allows (see
// docs/contributing.md, Tooling scripts).

import { spawnSync, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";

import { errorMessage } from "../main/services/errors.ts";
import { isDocs } from "./ci-scope.ts";
import { isMain } from "./is-main.ts";
import { TEST_PATTERNS } from "./run-tests.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

/** Where source lives; the top-level files of the repository are read too. */
const SOURCE_DIRS = ["main", "renderer", "scripts", "publish/servicecue/src"];
const SOURCE_EXT = /\.(?:ts|tsx|mjs)$/;
/** What a bare path may be completed to, in order. */
const COMPLETIONS = [".ts", ".tsx", ".mjs", ".js", ".json"];
/** The test runner's own files: a change to one, or to anything they import, can change every test. */
const HARNESS = ["scripts/run-tests.ts", "scripts/test-reads.ts"];

export interface ImportGraph {
  /** file -> the files it imports. */
  imports: Map<string, Set<string>>;
  /** file -> the files that import it. */
  importers: Map<string, Set<string>>;
  /** file -> relative specifiers that named no file. */
  unresolved: Map<string, string[]>;
}

export type Plan = { kind: "full"; reason: string } | { kind: "tests"; tests: string[] };

const posix = (p: string) => p.split(path.sep).join("/");

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The path aliases of tsconfig.json as [prefix, directory] pairs, `@main/*` -> `@main/`, `<root>/main/`. */
export function readAliases(root: string): Array<[string, string]> {
  const file = path.join(root, "tsconfig.json");
  if (!isFile(file)) return [];
  const parsed = ts.parseConfigFileTextToJson(file, fs.readFileSync(file, "utf8"));
  const paths = (parsed.config?.compilerOptions?.paths ?? {}) as Record<string, string[]>;
  const aliases: Array<[string, string]> = [];
  for (const [pattern, targets] of Object.entries(paths)) {
    const target = targets[0];
    if (!pattern.endsWith("*") || !target?.endsWith("*")) continue;
    aliases.push([pattern.slice(0, -1), path.join(root, target.slice(0, -1))]);
  }
  return aliases;
}

/** The files a specifier written in `from` can name, most specific first, as absolute paths. */
function candidates(base: string): string[] {
  const out = [base];
  // `./x.js` names x.ts in a TypeScript source tree.
  const swapped = base.replace(/\.(?:js|mjs|jsx)$/, "");
  if (swapped !== base) out.push(`${swapped}.ts`, `${swapped}.tsx`);
  for (const ext of COMPLETIONS) out.push(base + ext);
  for (const ext of COMPLETIONS) out.push(path.join(base, `index${ext}`));
  return out;
}

/** The repo-relative file a specifier names, null for a package or builtin, undefined when it names nothing. */
export function resolveImport(root: string, aliases: ReadonlyArray<[string, string]>, from: string, specifier: string): string | null | undefined {
  const spec = specifier.split("?")[0]!;
  let base: string;
  if (spec.startsWith(".")) {
    base = path.resolve(root, path.dirname(from), spec);
  } else {
    const alias = aliases.find(([prefix]) => spec.startsWith(prefix));
    if (!alias) return null;
    base = path.join(alias[1], spec.slice(alias[0].length));
  }
  const found = candidates(base).find(isFile);
  return found ? posix(path.relative(root, found)) : undefined;
}

/** Every .ts, .tsx and .mjs the graph covers, repo-relative. */
export function sourceFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && SOURCE_EXT.test(entry.name)) files.push(entry.name);
  }
  for (const dir of SOURCE_DIRS) {
    if (!fs.existsSync(path.join(root, dir))) continue;
    for (const entry of fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !SOURCE_EXT.test(entry.name)) continue;
      const file = posix(path.relative(root, path.join(entry.parentPath, entry.name)));
      if (!file.split("/").includes("node_modules")) files.push(file);
    }
  }
  return files.sort();
}

export function buildImportGraph(root: string, aliases: ReadonlyArray<[string, string]> = readAliases(root)): ImportGraph {
  const graph: ImportGraph = { imports: new Map(), importers: new Map(), unresolved: new Map() };
  for (const file of sourceFiles(root)) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    // The scanner finds imports, `export … from`, dynamic import() and require() without parsing the file.
    const specifiers = ts.preProcessFile(text, true, true).importedFiles.map((f) => f.fileName);
    const targets = new Set<string>();
    for (const specifier of specifiers) {
      const target = resolveImport(root, aliases, file, specifier);
      if (target === null) continue;
      if (target === undefined) {
        // A relative or alias specifier that names nothing: not a package, so not safe to drop.
        graph.unresolved.set(file, [...(graph.unresolved.get(file) ?? []), specifier]);
        continue;
      }
      targets.add(target);
      let into = graph.importers.get(target);
      if (!into) graph.importers.set(target, (into = new Set()));
      into.add(file);
    }
    graph.imports.set(file, targets);
  }
  return graph;
}

/** `start` and everything that can be reached from it by following `edges`. */
function reach(start: Iterable<string>, edges: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const seen = new Set<string>(start);
  const queue = [...seen];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    for (const next of edges.get(file) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/** Every test file the suite runs, repo-relative and sorted. */
export function allTests(root: string): string[] {
  const found = new Set<string>();
  for (const file of fs.globSync(TEST_PATTERNS, { cwd: root })) {
    const rel = posix(file);
    if (!rel.split("/").includes("node_modules")) found.add(rel);
  }
  return [...found].sort();
}

const isTooling = (file: string) => /^(?:package\.json|package-lock\.json|tsconfig(?:\..+)?\.json)$/.test(path.posix.basename(file));

/** What to run for `changed` (repo-relative paths): the tests that reach it, or the whole suite and why. */
export function plan(root: string, changed: readonly string[], graph: ImportGraph = buildImportGraph(root)): Plan {
  const harness = reach(HARNESS, graph.imports);
  const tests = new Set(allTests(root));
  const affected = new Set<string>();
  const seeds: string[] = [];
  for (const file of changed) {
    if (isTooling(file)) return { kind: "full", reason: `${file} changed` };
    if (harness.has(file)) return { kind: "full", reason: `${file} is loaded by the test runner` };
    if (!fs.existsSync(path.join(root, file))) return { kind: "full", reason: `${file} was deleted` };
    if (graph.unresolved.has(file)) return { kind: "full", reason: `${file} imports ${graph.unresolved.get(file)![0]}, which names no file` };
    if (tests.has(file)) affected.add(file);
    if (graph.imports.has(file) || graph.importers.has(file)) seeds.push(file);
    else if (!isDocs(file)) return { kind: "full", reason: `${file} is not imported by anything the graph reads` };
  }
  for (const file of reach(seeds, graph.importers)) if (tests.has(file)) affected.add(file);
  return { kind: "tests", tests: [...affected].sort() };
}

/** Paths changed against `base` (committed, staged, unstaged) and untracked ones, repo-relative. */
export function gitChanged(root: string, base: string): string[] {
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0").filter(Boolean);
  return [...new Set([...git(["diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`]), ...git(["diff", "--name-only", "--no-renames", "-z", "HEAD"]), ...git(["ls-files", "-z", "--others", "--exclude-standard"])])].sort();
}

export interface Args {
  base: string;
  list: boolean;
  files: string[];
  passthrough: string[];
}

/** A `--base` value: an empty ref makes `...HEAD`, an empty diff, and a flag in its place is not a ref. */
function baseRef(value: string | undefined): string {
  if (!value || value.startsWith("-")) throw new Error(`--base needs a ref, got ${value === undefined ? "nothing" : JSON.stringify(value)}`);
  return value;
}

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { base: "origin/beta", list: false, files: [], passthrough: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--list") args.list = true;
    else if (a === "--base") args.base = baseRef(argv[++i]);
    else if (a.startsWith("--base=")) args.base = baseRef(a.slice("--base=".length));
    else if (a.startsWith("-")) args.passthrough.push(a);
    else args.files.push(posix(path.relative(ROOT, path.resolve(a))));
  }
  return args;
}

function main(): void {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`test:affected: ${errorMessage(error)}`);
    process.exit(2);
  }
  const everything = allTests(ROOT);
  let chosen: Plan;
  try {
    const changed = args.files.length > 0 ? args.files : gitChanged(ROOT, args.base);
    chosen = changed.length === 0 ? { kind: "tests", tests: [] } : plan(ROOT, changed);
  } catch (error) {
    // A change set that cannot be read is not an empty one: say so and run everything.
    chosen = { kind: "full", reason: `could not read the changes: ${errorMessage(error)}` };
  }
  if (chosen.kind === "full") console.error(`test:affected: running the full suite (${chosen.reason})`);
  else console.error(`test:affected: ${chosen.tests.length} of ${everything.length} test files`);
  const files = chosen.kind === "full" ? everything : chosen.tests;
  if (args.list) {
    for (const file of files) console.log(file);
    return;
  }
  // No files would make run-tests.ts fall back to its patterns, the whole suite.
  if (chosen.kind === "tests" && files.length === 0) return;
  const run = spawnSync(process.execPath, [path.join(ROOT, "scripts/run-tests.ts"), ...(chosen.kind === "full" ? [] : files), ...args.passthrough], { stdio: "inherit" });
  if (run.error) {
    console.error(`test:affected: could not start the test runner: ${run.error.message}`);
    process.exit(1);
  }
  process.exit(run.status ?? 1);
}

if (isMain(import.meta.url, process.argv[1])) main();
