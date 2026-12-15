/**
 * Characters a name shown to an operator may not hold: control characters (a
 * newline among them) and the bidirectional overrides and isolates, which can
 * make a name read as something other than what it holds.
 */
// eslint-disable-next-line no-control-regex
export const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;

/** One line of at most `max` characters, holding nothing UNSAFE_TEXT refuses. */
export const isOneLine = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length <= max && !UNSAFE_TEXT.test(v);
