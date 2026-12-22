#!/usr/bin/env node
// release-overrides.ts — the per-release correction files in
// docs/release-notes/overrides, read in one place by both things a correction
// can change: the notes (release-notes.ts imports this) and the release level
// (release-level.sh runs it).
//
//   node scripts/release-overrides.ts subjects [range]
//   node scripts/release-overrides.ts level [range]
//
// `subjects` prints the subject of every non-merge commit in `range`, newest first, as
// `git log --format=%s` would, with each `as` override applied. `level` prints the
// highest release level among them (major, minor, patch or none), counting a re-typed
// commit at the level it was re-typed to; release-level.sh runs it.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import COMMIT_TYPE_FILE from "../main/services/commit-types.json" with { type: "json" };
import { parseSubject, releaseLevel } from "../main/services/commit-subject.ts";
import { isMain } from "./is-main.ts";

/**
 * Where the hand-written notices and the overrides live.
 *
 * Normally `docs/release-notes` in this checkout, found from the script's own
 * location rather than the caller's cwd — the generator reads the repo it ships
 * in, whatever directory the workflow runs it from.
 *
 * `STAGE_UTILITY_RELEASE_NOTES_DIR` points it at a different tree. That exists
 * for the tests: they need a notice file and an override file on disk, and
 * writing them into the shipped tree had two copies of the suite clobbering
 * each other's fixtures — and an exact-list scan over the shipped overrides
 * then found a neighbour's temp file and failed. The workflow never sets it.
 */
export function releaseNotesDir(): string {
  const override = process.env.STAGE_UTILITY_RELEASE_NOTES_DIR;
  if (override) return override;
  // fileURLToPath, not URL.pathname: the pathname keeps `%20` for a space.
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "release-notes");
}

/**
 * SHA, subject AND body, so a commit can say something about itself that its
 * subject cannot — see BETA_ONLY_TRAILER — and so an override can name one.
 *
 * Records are separated by RS and the fields by NUL, because a commit body
 * contains blank lines, bullet lists and code fences, and every cheaper
 * separator has appeared inside one.
 */
export function commits(range: string | undefined): { sha: string; subject: string; body: string }[] {
  return execFileSync("git", ["log", "--no-merges", "--format=%H%x00%s%x00%b%x1e", ...(range ? [range] : [])], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  })
    .split("\x1e")
    .map((rec) => {
      const [sha = "", subject = "", body = ""] = rec.split("\x00");
      return { sha: sha.trim(), subject: subject.trim(), body };
    })
    .filter((c) => c.subject);
}

/**
 * One correction to a commit that is on `beta` and can no longer be edited.
 *
 *   { "commit": "c9d5c29", "betaOnly": true, "reason": "…" }
 *   { "commit": "22bf4dd", "omit": true, "reason": "…" }
 *   { "commit": "7d42707", "as": "add", "reason": "…" }
 *
 * `betaOnly` is the Beta-only decision the commit SHOULD have carried; `omit`
 * leaves a commit whose change a revert took out again out of the notes; `as`
 * counts the commit as another type, in the notes and in the release level. A
 * commit has exactly one of the three. `reason` is required — an override with
 * no reason is the same silent decision moved to a different file — and is
 * printed when the override is applied.
 *
 * `given` is the commit as the file spells it.
 */
export type Override =
  | { kind: "omit"; reason: string; given: string }
  | { kind: "betaOnly"; betaOnly: boolean; reason: string; given: string }
  | { kind: "as"; as: string; reason: string; given: string };

/** The types an `as` may name: every type that is minor, patch or invisible. */
const RETYPABLE = new Set<string>([...COMMIT_TYPE_FILE.minor, ...COMMIT_TYPE_FILE.patch, ...COMMIT_TYPE_FILE.invisible]);

/** Where a type releases: minor 2, patch 1, anything else 0. */
function rank(type: string): number {
  if (COMMIT_TYPE_FILE.minor.includes(type)) return 2;
  if (COMMIT_TYPE_FILE.patch.includes(type)) return 1;
  return 0;
}
const LEVEL_NAME = ["none", "patch", "minor"];

/**
 * One override file's entries, checked for shape. Every problem throws: a
 * stale or mistyped override is a correction that would silently never be
 * applied, and generating a release without it is the failure this exists to
 * prevent. `shown` is the path the errors name.
 */
export function parseOverrides(text: string, shown: string): Override[] {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch (err) {
    throw new Error(`${shown} is not valid JSON: ${(err as Error).message}`, { cause: err });
  }
  if (!Array.isArray(list)) throw new Error(`${shown} must be a JSON array of overrides`);

  return list.map((entry: unknown, i: number): Override => {
    const at = `${shown} entry ${i}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${at} is not an object`);
    const e = entry as Record<string, unknown>;
    if (typeof e.commit !== "string" || !e.commit.trim()) throw new Error(`${at} has no "commit"`);
    // A SHA, not a name. `git rev-parse` resolves "beta" perfectly happily, and
    // an override pinned to a branch would apply to whatever that branch points
    // at on the day the release is cut — the one thing a correction to a frozen
    // commit must not be.
    if (!/^[0-9a-f]{7,40}$/i.test(e.commit.trim())) {
      throw new Error(`${at}: "${e.commit}" is not a commit SHA — an override must name one immutable commit`);
    }
    const kinds = (["omit", "betaOnly", "as"] as const).filter((k) => e[k] !== undefined);
    if (kinds.length > 1) {
      throw new Error(`${at} (${e.commit}) has ${kinds.length === 2 ? "both " : ""}${kinds.map((k) => `"${k}"`).join(" and ")}: it is one of them`);
    }
    if (e.omit !== undefined && e.omit !== true) throw new Error(`${at} (${e.commit}): "omit" can only be true`);
    if (e.as !== undefined && (typeof e.as !== "string" || !RETYPABLE.has(e.as))) {
      throw new Error(`${at} (${e.commit}): "as" must be one of ${[...RETYPABLE].join(", ")}`);
    }
    if (kinds.length === 0 || (kinds[0] === "betaOnly" && typeof e.betaOnly !== "boolean")) {
      throw new Error(`${at} (${e.commit}) needs "betaOnly": true or false, "omit": true, or "as": a type`);
    }
    if (typeof e.reason !== "string" || !e.reason.trim()) {
      throw new Error(`${at} (${e.commit}) has no "reason" — say why the commit cannot be read as it is`);
    }
    const reason = e.reason.trim();
    const given = e.commit.trim();
    if (kinds[0] === "omit") return { kind: "omit", reason, given };
    if (kinds[0] === "as") return { kind: "as", as: e.as as string, reason, given };
    return { kind: "betaOnly", betaOnly: e.betaOnly as boolean, reason, given };
  });
}

/**
 * `subject` with its type replaced by an override's `as`, or a throw when that
 * would not lower it: an override exists to say a commit matters LESS than its
 * type claims, so one that would raise a release's level is refused rather than
 * applied. A breaking change is refused too — its `!` makes it a major whatever
 * its type, so re-typing it would read as applied and change nothing.
 */
export function retype(subject: string, as: string, at: string): string {
  const p = parseSubject(subject);
  if (!p) throw new Error(`${at}: "${subject}" is not a conventional commit, so there is no type to count as "${as}"`);
  if (p.breaking) throw new Error(`${at}: "${subject}" is a breaking change; its "!" makes it a major whatever "as" says`);
  if (rank(as) > rank(p.type)) {
    throw new Error(
      `${at}: "as": "${as}" would raise "${subject}" from ${LEVEL_NAME[rank(p.type)]} to ${LEVEL_NAME[rank(as)]}. ` +
        `An override can only lower the level a commit releases at.`,
    );
  }
  return subject.replace(/^[a-z]+/i, as);
}

/**
 * The file for one release, by full SHA, for its notes. A missing file is the
 * ordinary case. Each commit must resolve in this repository.
 */
export function overridesFor(version: string): Map<string, Override> {
  const shown = path.posix.join("docs/release-notes/overrides", `${version}.json`);
  let text: string;
  try {
    text = readFileSync(path.join(releaseNotesDir(), "overrides", `${version}.json`), "utf8");
  } catch (err) {
    // The ordinary case: no release needs one. Anything else is a file that
    // exists and could not be read, which is not the same answer at all.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw new Error(`cannot read ${shown}: ${(err as Error).message}`, { cause: err });
  }

  const out = new Map<string, Override>();
  parseOverrides(text, shown).forEach((o, i) => {
    const at = `${shown} entry ${i}`;
    let sha: string;
    try {
      sha = execFileSync("git", ["rev-parse", "--verify", "--quiet", `${o.given}^{commit}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch (err) {
      throw new Error(`${at}: ${o.given} does not name one commit in this repository`, { cause: err });
    }
    if (out.has(sha)) throw new Error(`${at}: ${sha.slice(0, 9)} is overridden twice`);
    out.set(sha, o);
  });
  return out;
}

/**
 * Every `as` override in EVERY release's file whose commit is in `range`, by
 * full SHA, for the release level.
 *
 * Every file, because the level is what picks the version and the version is
 * what names the file: 1.29.1.json is only the right file once the level says
 * patch. A file's commits are in one release's range and in no later one, so a
 * shipped release's entries match nothing here and cost nothing. Matched by SHA
 * prefix against the range rather than resolved with `git rev-parse`, so a
 * fixture history, or a checkout missing another release's commits, is not an
 * error. The notes still resolve and check their own file in full.
 */
export function retypesIn(range: string | undefined, inRange: readonly string[]): Map<string, Extract<Override, { kind: "as" }> & { at: string }> {
  const dir = path.join(releaseNotesDir(), "overrides");
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw err;
  }
  const out = new Map<string, Extract<Override, { kind: "as" }> & { at: string }>();
  for (const f of files) {
    const shown = path.posix.join("docs/release-notes/overrides", f);
    parseOverrides(readFileSync(path.join(dir, f), "utf8"), shown).forEach((o, i) => {
      if (o.kind !== "as") return;
      const at = `${shown} entry ${i}`;
      const prefix = o.given.toLowerCase();
      const hits = inRange.filter((sha) => sha.startsWith(prefix));
      if (hits.length > 1) throw new Error(`${at}: ${o.given} names more than one commit in ${range ?? "the history"}`);
      if (hits.length === 0) return;
      if (out.has(hits[0])) throw new Error(`${at}: ${hits[0].slice(0, 9)} is re-typed twice (also by ${out.get(hits[0])!.at})`);
      out.set(hits[0], { ...o, at });
    });
  }
  return out;
}

/** The commits in `range` with every `as` override applied to their subjects. */
function retypedCommits(range: string | undefined): { subject: string; body: string }[] {
  const list = commits(range);
  const retypes = retypesIn(range, list.map((c) => c.sha));
  return list.map(({ sha, subject, body }) => {
    const o = retypes.get(sha);
    if (!o) return { subject, body };
    const next = retype(subject, o.as, o.at);
    console.error(`[release-level] ${sha.slice(0, 9)} counted as ${o.as}: — ${o.reason}`);
    return { subject: next, body };
  });
}

/** `git log --format=%s` over `range`, with every `as` override applied. */
function subjectsCommand(range: string | undefined): void {
  const lines = retypedCommits(range).map((c) => c.subject);
  if (lines.length) process.stdout.write(lines.join("\n") + "\n");
}

/** The release level of `range`, with every `as` override applied. */
function levelCommand(range: string | undefined): void {
  process.stdout.write(`${releaseLevel(retypedCommits(range))}\n`);
}

if (isMain(import.meta.url, process.argv[1])) {
  const [, , command, range] = process.argv;
  if (command !== "subjects" && command !== "level") {
    console.error("usage: release-overrides.ts subjects|level [range]");
    process.exit(1);
  }
  try {
    (command === "level" ? levelCommand : subjectsCommand)(range);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}
