// Reads commit subjects and Beta-only trailers for the update dialog and release notes.
// Pure, JSON-only imports let scripts/ run it under bare Node.

import COMMIT_TYPE_FILE from "./commit-types.json" with { type: "json" };
import INTERNAL_SCOPE_FILE from "./internal-scopes.json" with { type: "json" };

/**
 * Commit types that change nothing an operator could notice, and the legacy ones
 * the lint refuses but old history may still carry.
 */
export const INVISIBLE_TYPES: ReadonlySet<string> = new Set([...COMMIT_TYPE_FILE.invisible, ...COMMIT_TYPE_FILE.legacy]);

/**
 * Scopes that name the release machinery itself. A `fix(release)` is honestly a
 * fix, and an operator cannot see it. Also read by scripts/release-level.sh.
 */
export const INTERNAL_SCOPES: ReadonlySet<string> = new Set(INTERNAL_SCOPE_FILE.scopes);

/**
 * `Beta-only: true` in a commit body marks a fix that never reached stable.
 * Only the author can say, since the scope heuristic misses new features under
 * an existing scope. Shared with scripts/check-beta-only.ts.
 */
export const BETA_ONLY_TRAILER = /^Beta-only:\s*(true|yes)\s*$/im;

/** `type(optional-scope)!: text` */
const CONVENTIONAL = /^([a-z]+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/i;

export interface ParsedSubject {
  /** Lower-cased. */
  type: string;
  /** As written, or undefined when the subject has none. */
  scope: string | undefined;
  /** The scope lower-cased, for lookups; null when there is none. */
  scopeKey: string | null;
  /** A `!` before the colon, whatever the type. */
  breaking: boolean;
  text: string;
}

/** The parts of a conventional-commit subject, or null for one that is not. */
export function parseSubject(subject: string): ParsedSubject | null {
  const m = CONVENTIONAL.exec(subject);
  if (!m) return null;
  return {
    type: m[1].toLowerCase(),
    scope: m[2] || undefined,
    scopeKey: m[2] ? m[2].toLowerCase() : null,
    breaking: m[3] === "!",
    text: m[4],
  };
}

/**
 * Whether a parsed subject belongs in an operator-facing list. A breaking change
 * is shown whatever its type or scope: the `!` is the only mark it gets.
 */
export function isShownInNotes(p: ParsedSubject): boolean {
  if (p.breaking) return true;
  if (INVISIBLE_TYPES.has(p.type)) return false;
  return !(p.scopeKey !== null && INTERNAL_SCOPES.has(p.scopeKey));
}

const MINOR_TYPES: ReadonlySet<string> = new Set(COMMIT_TYPE_FILE.minor);
const PATCH_TYPES: ReadonlySet<string> = new Set(COMMIT_TYPE_FILE.patch);
/** The types that may carry a `!`: all but revert, which has no breaking form. */
const BREAKABLE_TYPES: ReadonlySet<string> = new Set([...COMMIT_TYPE_FILE.minor, ...COMMIT_TYPE_FILE.patch, ...COMMIT_TYPE_FILE.invisible]);
/** A Conventional Commits footer: a body line that starts `BREAKING CHANGE:` or `BREAKING-CHANGE:`. The phrase in prose is not one. */
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE:/m;

export type ReleaseLevel = "major" | "minor" | "patch" | "none";

/**
 * The highest release level among commits, read through `parseSubject` like the notes and
 * the update dialog, so the three cannot disagree about what a subject says. A minor or
 * patch type scoped to the project's own machinery releases nothing; a breaking change
 * counts whatever its scope. scripts/release-level.sh is a wrapper around this.
 */
export function releaseLevel(commits: readonly { subject: string; body: string }[]): ReleaseLevel {
  let level: ReleaseLevel = "none";
  for (const { subject, body } of commits) {
    const p = parseSubject(subject);
    if ((p?.breaking && BREAKABLE_TYPES.has(p.type)) || BREAKING_FOOTER.test(body)) return "major";
    if (!p || (p.scopeKey !== null && INTERNAL_SCOPES.has(p.scopeKey))) continue;
    if (MINOR_TYPES.has(p.type)) level = "minor";
    else if (PATCH_TYPES.has(p.type) && level === "none") level = "patch";
  }
  return level;
}
