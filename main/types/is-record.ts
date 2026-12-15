// is-record.ts — "is this a plain object I can read fields off": the guard for
// JSON from a file or a request, where an array or null is a malformed value
// rather than an object, and isStringList for a list of names.
//
// Lives in main/types, not main/services: the ServiceCue Worker imports it from
// validate.ts, and a type module never imports from services.
// One definition: a reader of untrusted JSON imports it instead of writing it again.

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** An array whose every entry is a string: a list of ids or names from JSON. */
export function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/** A line break, a control character, or a Unicode line or paragraph separator. */
// eslint-disable-next-line no-control-regex
const NOT_ONE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Longest path a setting may name. */
export const MAX_PATH_LENGTH = 1024;

/** Text of at most `maxLen` characters on one line: nothing that could break a log line or a list row. */
export function isLine(v: unknown, maxLen: number): v is string {
  return typeof v === "string" && v.length <= maxLen && !NOT_ONE_LINE.test(v);
}

/**
 * A value held to a bound added after it may have been saved: true when it is the
 * value stored now (`stored`, or one of them), or passes `ok`. A stored value saves
 * back with the rest of an edit; only what a save adds or changes is checked.
 */
export function storedOr<T>(v: T, stored: T | readonly T[] | undefined, ok: (v: T) => boolean): boolean {
  return (Array.isArray(stored) ? stored.includes(v) : v === stored) || ok(v);
}

/**
 * A list of at most `maxItems` names, each a line of at most `maxLen` characters.
 * `kept` is the list stored now: what it already holds is not held to the bounds, so
 * a value saved before them still saves back, and only what a save adds is checked.
 */
export function isNameList(v: unknown, maxItems: number, maxLen: number, kept: readonly string[] = []): v is string[] {
  if (!Array.isArray(v) || (v.length > maxItems && v.length > kept.length)) return false;
  return v.every((x) => typeof x === "string" && storedOr(x, kept, (s) => isLine(s, maxLen)));
}
