// unsafe-text.ts — the characters a one-line name may not hold.
//
// Control characters (a line break among them) and the bidirectional overrides
// and isolates, which can make a name read as something other than what it
// holds. Shared by every check of a name an operator types: a sidebar heading,
// a slot board, a slot's labels.

// eslint-disable-next-line no-control-regex
export const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;

/** True when `s` holds a character a one-line name may not. */
export function hasUnsafeText(s: string): boolean {
  return UNSAFE_TEXT.test(s);
}
