// update-log-text.ts — outside text fitted to an [update] line, for the release checks
// the update scripts run (scripts/update-gate.ts, scripts/verify-release.ts).
//
// Not main/services/scrub.ts: plain node runs those scripts (an install may not have
// fetched its dependencies yet), and scrub.ts imports by `.js` specifiers that only tsx
// resolves. Stricter than scrub(): an allowlist, so nothing but a tag's, a branch's or a
// commit's characters can reach the line.

/** `text` as one short printable line: anything outside the allowlist becomes `?`. */
export function shown(text: string, max = 80): string {
  return text.replace(/[^0-9A-Za-z._/+-]/g, "?").slice(0, max);
}
