// is-record.ts — "is this a plain object I can read fields off": the guard for
// JSON from a file or a request, where an array or null is a malformed value
// rather than an object, and isStringList for a list of names.
//
// Lives in main/types, not main/services: type modules and the renderer import
// it, and a type module never imports from services.
// One definition: a reader of untrusted JSON imports it instead of writing it again.
// The ServiceCue Worker is the exception: it imports nothing from main/ but the
// contract (servicecue-publish.ts), so validate.ts keeps a copy of isRecord.

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** An array whose every entry is a string: a list of ids or names from JSON. */
export function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/**
 * What a one-line name may not hold: a line break or other control character, a
 * Unicode line or paragraph separator, or a bidirectional mark, override or
 * isolate, which can make a name read as something other than what it holds. A
 * name an operator types is checked against this on the way in; one already
 * stored is never refused for it (see storedOr).
 */
// eslint-disable-next-line no-control-regex
export const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/**
 * The first `max` UTF-16 units of `text`, one fewer when the cut would split a
 * surrogate pair: half an emoji is a lone surrogate, which JSON and a log line
 * carry as garbage.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * Text carried in from a file (a restore, an imported bundle) made to fit what a
 * save of a one-line name takes: what UNSAFE_TEXT refuses becomes a space, runs
 * of space close up, and it is cut to `max`. Never refused: the file was written
 * by a build, or a hand, that did not hold it to these. "" when nothing is left.
 */
export function fitOneLine(text: string, max: number): string {
  return cutText(text.replace(new RegExp(UNSAFE_TEXT.source, "g"), " ").replace(/\s+/g, " ").trim(), max).trim();
}

/** The name a duplicate gets, "<name> copy", fitted to `max` with the " copy"
 *  kept: a source name already at the cap would otherwise make one a rename
 *  refuses. */
export function copyName(name: string, max: number): string {
  return `${fitOneLine(name, max - " copy".length)} copy`;
}

/** Longest path a setting may name. */
export const MAX_PATH_LENGTH = 1024;

/** One line of at most `max` characters, holding nothing UNSAFE_TEXT refuses. */
export function isOneLine(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length <= max && !UNSAFE_TEXT.test(v);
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
  return v.every((x) => typeof x === "string" && storedOr(x, kept, (s) => isOneLine(s, maxLen)));
}
