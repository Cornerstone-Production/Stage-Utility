// unsafe-text.ts — the characters a one-line name may not hold.

/**
 * Control characters (a newline among them) and the bidirectional overrides and
 * isolates, which can make a name read as something other than what it holds.
 * A name an operator types is checked against this on the way in; one already
 * stored is never refused for it.
 */
// eslint-disable-next-line no-control-regex
export const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** One line of at most `max` characters, holding nothing UNSAFE_TEXT refuses. */
export const isOneLine = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length <= max && !UNSAFE_TEXT.test(v);
