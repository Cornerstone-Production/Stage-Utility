// ci-scope.ts — which of ci.yml's jobs a pull request needs, from the files it changes.
//
//   node scripts/ci-scope.ts      (ci.yml's `scope` job: reads $ALL and $FILES from
//                                  .github/actions/changed-files, writes $GITHUB_OUTPUT)
//
// One place decides it, so the jobs cannot drift from each other or from the docs:
//
//   docs   every file is documentation: nothing runs but the `build` summary
//   full   anything else: every job
//
// Documentation is Markdown anywhere and everything under docs/, except TEST_INPUTS:
// the documentation files the test suite itself reads. A change to one of those can
// fail a test, so it is not a docs-only change. That list is not trusted to stay
// complete by hand: scripts/test-reads.ts watches every file the suite opens during
// `npm test`, and the run fails when a test reads a file this script calls docs.
//
// When in doubt it runs everything: a listing that could not be read, one that is
// empty and one the action could not finish (`all=true`) are all `full`.
//
// Imports only node: builtins and is-main.ts, because the `scope` job checks out
// scripts/ without installing anything.

import * as fs from "node:fs";

import { isMain } from "./is-main.ts";

/**
 * The documentation the test suite reads, as a path or a directory ending in "/".
 * Sorted, one to a line. scripts/test-reads.ts fails the suite when a test reads a
 * docs file outside it.
 */
export const TEST_INPUTS = [
  "docs/contributing.md",
  "docs/integrations/",
  "docs/reference/widgets.md",
  "docs/release-notes/",
];

export type Kind = "docs" | "full";

export interface Scope {
  kind: Kind;
  /** Why, for the log. */
  reason: string;
  /** The `checks` job: lint, type-check, build, audit. */
  checks: boolean;
  /** The four test shards. */
  test: boolean;
  /** The ServiceCue Worker package's job. */
  worker: boolean;
}

/** A test input, or a directory of them (which a test may ask about without its "/"). */
const isTestInput = (file: string) => TEST_INPUTS.some((entry) => (entry.endsWith("/") ? file.startsWith(entry) || `${file}/` === entry : file === entry));

/** A file only people read: Markdown anywhere, anything under docs/, and not one the tests read. */
export function isDocs(file: string): boolean {
  return (file.endsWith(".md") || file.startsWith("docs/")) && !isTestInput(file);
}

const FULL = { kind: "full", checks: true, test: true, worker: true } as const;

/** The scope for a change, or `full` when the files are not known (`null`) or none are listed. */
export function scope(files: readonly string[] | null): Scope {
  if (files === null) return { ...FULL, reason: "the changed files could not be listed" };
  if (files.length === 0) return { ...FULL, reason: "no changed files were listed" };
  const code = files.find((f) => !isDocs(f));
  if (code !== undefined) return { ...FULL, reason: `${code} is not documentation` };
  return { kind: "docs", reason: "every changed file is documentation", checks: false, test: false, worker: false };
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
  const s = scope(readListing(process.env["ALL"], process.env["FILES"]));
  const out = `kind=${s.kind}\nchecks=${s.checks}\ntest=${s.test}\nworker=${s.worker}\n`;
  const target = process.env["GITHUB_OUTPUT"];
  if (target) fs.appendFileSync(target, out);
  console.log(`scope: ${s.kind} (${s.reason})`);
  console.log(out.trimEnd());
}

if (isMain(import.meta.url, process.argv[1])) main();
