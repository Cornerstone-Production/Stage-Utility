// scope-label.ts — what to call a commit scope in the notes an operator reads.
//
// One table and one lookup, for main/services/changelog.ts (the update dialog)
// and scripts/release-notes.ts (the published release notes), so the two cannot
// drift. JSON-only imports, so the script runs it under bare Node.

import SCOPE_LABEL_FILE from "./scope-labels.json" with { type: "json" };

const SCOPE_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(SCOPE_LABEL_FILE).filter(([k]) => !k.startsWith("_")),
);

/**
 * What to call a scope in something an operator reads. `a11y` is the one that
 * prompted this: it went out in 1.13.0's notes eight times, and it means nothing
 * to anybody who has not written a commit message. A scope that is not listed is
 * shown as written.
 *
 * The label for `scope`, or the scope as written. Scopes come off commit
 * subjects, so `constructor` or `toString` is a scope someone can type: the
 * lookup is an own-property one, never a bare bracket on a plain object.
 */
export function scopeLabel(scope: string): string {
  const key = scope.toLowerCase();
  return Object.hasOwn(SCOPE_LABELS, key) ? SCOPE_LABELS[key] : scope;
}
