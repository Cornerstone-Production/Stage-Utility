// field-rules.ts — what a field off the wire must be: one rule per kind of value,
// shared by the routes, the restore checks and import.
//
// A rule throws Refused (400) naming the field, so a route lets it throw; a restore
// check runs inside checked(), where the same throw is its refusal. Not under
// main/types: a type module imports nothing from services, and the ServiceCue
// Worker must not take this file.

import { isOneLine } from "../types/is-record.js";
import { Refused } from "./refused.js";
import { isSafeKey } from "./safe-key.js";

/** The shape of every id Planning Center issues: a run of digits. */
const PCO_ID = /^\d{1,20}$/;

/** An id this server hands out or keys a file by: letters, digits, `_` and `-`. */
const WIRE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Is `value` shaped like an id Planning Center issues? */
export function isPcoId(value: unknown): value is string {
  return typeof value === "string" && PCO_ID.test(value);
}

/** Is `value` one to 64 letters, digits, `_` or `-`? For an id only looked up in a Map. */
export function isWireId(value: unknown): value is string {
  return typeof value === "string" && WIRE_ID.test(value);
}

/** isWireId, for an id used as a property name: `__proto__` passes the pattern, so
 *  isSafeKey's names are refused too. */
export function isWireKey(value: unknown): value is string {
  return isWireId(value) && isSafeKey(value);
}

/** `v` when it is one line of at most `max` characters (isOneLine), else a refusal naming `what`. */
export function oneLine(v: unknown, what: string, max: number): string {
  if (!isOneLine(v, max)) throw new Refused(`${what} must be one line of at most ${max} characters`);
  return v;
}

/** oneLine, or undefined when `v` is absent. */
export function optionalOneLine(v: unknown, what: string, max: number): string | undefined {
  return v === undefined ? undefined : oneLine(v, what, max);
}

/** `v` when it is one of `values`, else a refusal naming `what` and listing them. */
export function oneOf<const T extends string>(v: unknown, what: string, values: readonly T[]): T {
  if (!values.includes(v as T)) throw new Refused(`${what} must be one of ${values.join(", ")}`);
  return v as T;
}

/** The longest instant taken, in characters: an ISO instant with an offset is 29. */
const INSTANT_CHARS = 40;

/** An ISO date with a time on it. A bare date would be read as midnight UTC,
 *  which is the evening before across the Americas. */
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** The ISO instant `v` names, in toISOString's one spelling, so the same instant
 *  always stores, compares and sorts the same; null for anything else (not text,
 *  over 40 characters, no time on it, or one Date cannot read). */
export function canonicalInstant(v: unknown): string | null {
  const at = typeof v === "string" && v.length <= INSTANT_CHARS && DATE_TIME.test(v) ? Date.parse(v) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}
