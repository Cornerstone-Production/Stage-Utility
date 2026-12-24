// restore-check.ts — what a config store accepts from a restore.
//
// A restore writes a store's file whole, and any device on the LAN can post
// one. So every "config" store declares a check in its constructor (DataStore's
// `restoreCheck`; the type checker will not take a config store without one),
// and config-snapshot runs every file of a restore through its check before it
// pauses, clears or writes anything. One refusal refuses the whole restore.
//
// A check applies the rules the store's save path applies, by calling the same
// functions where the save has one, and returns the value to write: the input,
// or the input normalised (trimmed, clamped, filtered) the way a save would
// normalise it. Where a save coerces a bad value rather than refusing it, the
// check coerces it too. Shape checks a save gets from its request parsing
// (this field is a list, that one text) are applied as refusals. The one rule
// deliberately stricter than any save is config-snapshot's cap on how many
// files and images a bundle may list. A check may instead keep, clamp or drop one
// bad field and restore the rest, saying so on a [config-snapshot] line
// (restoredAround): the ServiceCue stores do, so one bad field never refuses a
// whole backup. Checks may be async, so one can import
// its rules lazily where a static import would be a cycle.

import { errorMessage } from "./errors.js";
import { cutText, fitOneLine, isOneLine, isRecord } from "../types/is-record.js";
import { MAX_VIEW_NAME } from "../types/views.js";
import { isSafeKey } from "./safe-key.js";
import { scrub } from "./scrub.js";
import { fitTargetEntry, storedTargetProblem, type ConfigFieldRule } from "./target-list.js";
import { describeKept, unreadIn, whichEntry, type EntryProblem } from "./kept-entries.js";

/** Set while config-snapshot runs the files already on disk through their
 *  checks at boot, where nothing is restored: see restoredAround. A plain flag,
 *  not AsyncLocalStorage: the renderer bundles this module, and the browser has
 *  no node:async_hooks. The check runs before the server listens, so no restore
 *  can interleave with it. */
let checkingOnDisk = false;

/** Whether a check is running as the boot check of a file already on disk,
 *  not a restore: for a check whose store's reader already says a bad entry
 *  once, in the store's own words, so the boot says it with that one line. */
export function checkingOnDiskNow(): boolean {
  return checkingOnDisk;
}

/** Run `fn` as the boot check of a file already on disk (checkOnDisk). */
export async function checkingStoredFile<R>(fn: () => Promise<R>): Promise<R> {
  checkingOnDisk = true;
  try {
    return await fn();
  } finally {
    checkingOnDisk = false;
  }
}

/**
 * Say that a restore went around one bad field rather than refusing the backup: which
 * field (`what`), the value it held, and what was done with it (`outcome`: "kept as it
 * is, for the reader to skip", "dropped"). The value is cut and scrubbed. On a
 * [config-snapshot] line during a restore. At boot, when the same check reads the
 * file already on disk and nothing is being restored, on the store's own `area`, and
 * worded as what a restore would do: the check changes nothing on disk, and the
 * store's reader decides how the value is used.
 */
export function restoredAround(area: string, what: string, value: unknown, outcome: string): void {
  const held = heldText(value);
  if (checkingOnDisk) {
    console.warn(`[${scrub(area)}] stored ${scrub(what)} ${scrub(held)}; a restore would take it as: ${scrub(outcome)}. Left on disk as it is until that is next saved`);
  } else {
    console.warn(`[config-snapshot] restore: ${scrub(what)} ${scrub(held)}; ${scrub(outcome)}`);
  }
}

/** Passed as a value a line must not show: a kept entry, which may hold
 *  anything, a password included. It is named by place, id and name instead. */
export const NOT_SHOWN = Symbol("not shown");

/**
 * Say that a restore went around a whole entry (kept as it is, or left out), named
 * by `which` (whichEntry) and never shown: an entry may hold anything.
 */
export function restoredEntry(area: string, which: string, outcome: string): void {
  restoredAround(area, which, NOT_SHOWN, outcome);
}

/** A bad field's value as a restore line shows it: "was <its JSON, cut>", or "is missing". */
export function heldText(value: unknown): string {
  if (value === NOT_SHOWN) return "(content not shown)";
  let shown: string;
  try {
    shown = value === undefined ? "" : (JSON.stringify(value) ?? String(value));
  } catch {
    shown = String(value);
  }
  return value === undefined ? "is missing" : `was ${cutText(shown, 120)}`;
}

/** Where a check says what it goes around: `restoredAround` for one store's area, or a collector. */
export type RestoreSay = (what: string, value: unknown, outcome: string) => void;

/**
 * What a check returns. `leftOut` is one plain sentence for the operator per
 * check that leaves whole entries out, naming them all, for the restore's
 * reply; `kept` the same for entries restored as they are that nothing reads
 * (restoreKept), which were not left out. Each absent when none.
 */
export type RestoreResult = { ok: true; value: unknown; leftOut?: string[]; kept?: string[] } | { ok: false; reason: string };
export type RestoreCheck = (raw: unknown) => RestoreResult | Promise<RestoreResult>;

/**
 * A check written as a function that returns the value to write and throws to
 * refuse. Any throw is a refusal and its message the reason: the throw is
 * returned to the caller, not swallowed. `leaveOut` takes the sentence naming
 * the whole entries the check leaves out (RestoreResult's `leftOut`), and
 * `keptAsIs` the one naming entries restored as they are (`kept`).
 */
export function checked(fn: (raw: unknown, leaveOut: (sentence: string) => void, keptAsIs: (sentence: string) => void) => unknown): RestoreCheck {
  return async (raw) => {
    const leftOut: string[] = [];
    const kept: string[] = [];
    try {
      const value = await fn(raw, (sentence) => leftOut.push(sentence), (sentence) => kept.push(sentence));
      return { ok: true, value, ...(leftOut.length > 0 ? { leftOut } : {}), ...(kept.length > 0 ? { kept } : {}) };
    } catch (err) {
      return { ok: false, reason: errorMessage(err) };
    }
  };
}

export function refuse(reason: string): never {
  throw new Error(reason);
}

type TypeName = "string" | "boolean" | "number";

/** How a refusal names a type. */
export function typeName(type: TypeName): string {
  return type === "string" ? "text" : type === "boolean" ? "true or false" : "a number";
}

/** A JSON object, or a refusal naming `what`. */
export function asObject(v: unknown, what: string): Record<string, unknown> {
  if (!isRecord(v)) refuse(`${what} must be an object`);
  return v;
}

/** A JSON array, or a refusal naming `what`. */
export function asArray(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) refuse(`${what} must be a list`);
  return v;
}

/** Refuse `v` unless it is a value of `type`. */
export function required(v: unknown, type: TypeName, what: string): void {
  if (typeof v !== type) refuse(`${what} must be ${typeName(type)}`);
}

/** Refuse `v` unless it is absent or a value of `type`. */
export function optional(v: unknown, type: TypeName, what: string): void {
  if (v !== undefined) required(v, type, what);
}

/** Refuse `v` unless it is absent, null or text. */
export function textOrNull(v: unknown, what: string): void {
  if (v !== undefined && v !== null && typeof v !== "string") refuse(`${what} must be text or null`);
}

/** Refuse `v` unless it is a list of text. */
export function textList(v: unknown, what: string): string[] {
  const list = asArray(v, what);
  if (!list.every((s) => typeof s === "string")) refuse(`${what} must be a list of text`);
  return list as string[];
}

/**
 * A list of names held to the bounds a save applies (isNameList), restored around
 * rather than refused: an entry that is not text is dropped, so is a name that is
 * not one line of at most `maxLen` characters, and so is the tail past
 * `maxItems`. Every kind of drop is named, on one line for the list. Only a value
 * that is not a list is refused.
 */
export function boundedNames(v: unknown, what: string, maxItems: number, maxLen: number, area: string): string[] {
  const list = asArray(v, what);
  const texts = list.filter((s): s is string => typeof s === "string");
  const fit = texts.filter((s) => isOneLine(s, maxLen));
  const drops = [
    texts.length < list.length && `${list.length - texts.length} not text`,
    fit.length < texts.length && `${texts.length - fit.length} not one line of at most ${maxLen} characters`,
    fit.length > maxItems && `the ${fit.length - maxItems} past the first ${maxItems}`,
  ].filter((d): d is string => typeof d === "string");
  if (drops.length > 0) restoredAround(area, what, `${list.length} entries`, `${drops.join(", ")} dropped, the rest kept`);
  return fit.slice(0, maxItems);
}

/**
 * A view, screen, saved layout or group name as a rename would take it (one line
 * of at most MAX_VIEW_NAME characters), fitted rather than refused: a name that
 * is not text, or fits to nothing, is restored as `fallback` (the entry's id),
 * and either change is said on one line.
 */
export function restoredName(area: string, what: string, name: unknown, fallback: string): string {
  return fitRestoredName((w, v, o) => restoredAround(area, w, v, o), what, name, fallback);
}

/** restoredName, saying what it fits to `say` rather than to one store's area. */
export function fitRestoredName(say: RestoreSay, what: string, name: unknown, fallback: string): string {
  if (isOneLine(name, MAX_VIEW_NAME)) return name;
  if (typeof name !== "string") {
    say(what, name, `restored as "${fallback}"`);
    return fallback;
  }
  const fit = fitOneLine(name, MAX_VIEW_NAME) || fallback;
  say(what, name, `not one line of at most ${MAX_VIEW_NAME} characters; restored as "${fit}"`);
  return fit;
}

/** Refuse an object keyed by a name that reaches the prototype chain. */
export function safeKeys(obj: Record<string, unknown>, what: string): void {
  for (const k of Object.keys(obj)) if (!isSafeKey(k)) refuse(`${what} has a key that is not allowed ("${k}")`);
}

/** Refuse a list whose entries share an id. */
export function uniqueIds(entries: readonly Record<string, unknown>[], what: string): void {
  const seen = new Set<unknown>();
  for (const e of entries) {
    if (seen.has(e.id)) refuse(`${what} lists the id "${String(e.id).slice(0, 60)}" more than once`);
    seen.add(e.id);
  }
}

/** A list of entries, each an object with a text `id` and `name`, the shape
 *  most stores of the operator's named things share. */
export function namedEntries(raw: unknown, what: string): Record<string, unknown>[] {
  return asArray(raw, what).map((entry, i) => {
    const e = asObject(entry, `${what} entry ${i + 1}`);
    required(e.id, "string", `${what} entry ${i + 1}'s id`);
    required(e.name, "string", `${what} entry ${i + 1}'s name`);
    return e;
  });
}

/** Why an entry of a saved-layout or saved-group library is kept aside by its store,
 *  or null: a delete and the image prune read every entry's fields, which one
 *  that is not an object does not have. */
export function libraryProblem(e: unknown): string | null {
  return isRecord(e) ? null : "not an object";
}

/**
 * A saved-layout or saved-group library, restored around rather than refused: an
 * entry its store keeps aside (libraryProblem) is restored as it is (restoreKept);
 * an object with no text id, or whose `body` a reader cannot use, is left out,
 * and a name a rename would refuse is fitted (restoredName), each on one
 * [config-snapshot] line. Only a file that is not a list is refused.
 */
export function libraryEntries(raw: unknown, what: string, noun: string, body: (e: Record<string, unknown>) => boolean, file: string, keptAsIs: (sentence: string) => void): unknown[] {
  return restoreKept(asArray(raw, what), file, "layout-library", libraryProblem, keptAsIs, (entry, i) => {
    const e = entry as Record<string, unknown>;
    if (typeof e.id !== "string" || !body(e)) {
      restoredEntry("layout-library", whichEntry(file, i, e), `not a ${noun} a reader can use; left out`);
      return LEFT;
    }
    const name = restoredName("layout-library", `${noun} ${e.id}'s name`, e.name, e.id);
    return name === e.name ? e : { ...e, name };
  }).filter((e) => e !== LEFT);
}

/** An entry libraryEntries leaves out. */
const LEFT = Symbol("left out");

/**
 * A list whose store keeps aside the entries `problem` refuses (DataStore's
 * keepUnreadableEntries, with the same `problem`), restored the way that store
 * reads it: each such entry as it is, in its place, since the server the backup
 * came from kept it so and this one keeps it the same way, said per entry on
 * `area`'s line and in one sentence of the restore's reply. A backup of a server
 * holding one is never refused for it. `check` runs on every other entry, and may
 * refuse. At boot, over the file already on disk, the store's own line says it.
 */
export function restoreKept(
  list: readonly unknown[],
  file: string,
  area: string,
  problem: EntryProblem,
  keptAsIs: (sentence: string) => void,
  check: (entry: unknown, i: number) => unknown,
  leaveOutKept?: (sentence: string) => void,
): unknown[] {
  const kept = unreadIn(list, problem);
  const at = new Set(kept.map((k) => k.at));
  // A store that keeps credentials out of its file (`leaveOutKept`) takes no kept
  // entry from a backup: it cannot tell which fields of one it does not read are
  // credentials, so it fails closed. The rest of the backup restores.
  if (leaveOutKept) {
    if (kept.length > 0 && !checkingOnDisk) {
      for (const k of kept) restoredEntry(area, whichEntry(file, k.at, k.entry), `not restored (${k.why}): this file never takes a credential from a backup, and an entry it cannot read may hold one`);
      leaveOutKept(`${file}: not restored, as this file never takes a credential from a backup and an entry it cannot read may hold one: ${describeKept(kept)}.`);
    }
    return list.flatMap((entry, i) => (at.has(i) ? [] : [check(entry, i)]));
  }
  if (kept.length > 0 && !checkingOnDisk) {
    // Named by place, id and name, never shown: it may hold anything.
    for (const k of kept) restoredEntry(area, whichEntry(file, k.at, k.entry), `kept as it is; nothing reads it (${k.why})`);
    keptAsIs(`${file}: kept as it is, and read by nothing until it is fixed or removed: ${describeKept(kept)}.`);
  }
  return list.map((entry, i) => (at.has(i) ? entry : check(entry, i)));
}

/** Targets as the OSC, RossTalk and wireless routes keep them: a text name, a boolean
 *  `enabled`, an object `config`. One its store keeps aside (storedTargetProblem: no
 *  text id, or no config) is restored as it is (restoreKept), so a backup of a server
 *  holding one restores. A name or config text past what a route takes
 *  (fitTargetEntry, with the list's `configRules`) is fitted or dropped and said on
 *  `area`'s line, never refused. `each` checks a stored entry further. */
export function targetEntries(
  raw: unknown,
  what: string,
  area: string,
  configRules: Record<string, ConfigFieldRule>,
  file: string,
  keptAsIs: (sentence: string) => void,
  each: (t: Record<string, unknown>, i: number) => unknown = (t) => t,
  leaveOutKept?: (sentence: string) => void,
): unknown[] {
  const list = restoreKept(asArray(raw, what), file, area, storedTargetProblem, keptAsIs, (entry, i) => {
    const t = asObject(entry, `${what} entry ${i + 1}`);
    required(t.name, "string", `${what} entry ${i + 1}'s name`);
    optional(t.enabled, "boolean", `${what} entry ${i + 1}'s enabled`);
    return each(fitTargetEntry(t, configRules, (field, value, outcome) => restoredAround(area, `${field} in ${what}`, value, outcome)), i);
  }, leaveOutKept);
  return list;
}
