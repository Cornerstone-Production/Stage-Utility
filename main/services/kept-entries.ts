// kept-entries.ts — the entries of a stored list its store sets aside, as one
// definition for the store that keeps them (data-store.ts keepUnreadableEntries)
// and the restore that carries them (restore-check.ts restoreKept). No Node
// imports: the restore checks reach the renderer's bundle.

import { cutText, isRecord } from "../types/is-record.js";
import { withoutCredentials } from "./video/redact-url.js";

/** Why an entry is one no reader can use, or null when it reads. `at` and
 *  `list` are for a store whose rules read an entry against the entries before
 *  it (messaging.json: a name already taken, a list already full). */
export type EntryProblem = (entry: unknown, at: number, list: readonly unknown[]) => string | null;

/** The first test of most stores' EntryProblem: an entry is an object with a
 *  text id, else "not an object" or "no id". */
export function idProblem(entry: unknown): string | null {
  return !isRecord(entry) ? "not an object" : typeof entry.id !== "string" ? "no id" : null;
}

/** An entry a store sets aside: its place in the list, itself, and why. */
export interface KeptEntry {
  at: number;
  entry: unknown;
  why: string;
}

/** The entries of `list` that `problem` refuses, with their places. */
export function unreadIn(list: readonly unknown[], problem: EntryProblem): KeptEntry[] {
  return list.flatMap((entry, at) => {
    const why = problem(entry, at, list);
    return why === null ? [] : [{ at, entry, why }];
  });
}

/** `entry 2 (id "x", "Name"): no config; …`: each kept entry, as the store's line
 *  and a restore's reply name it. */
export function describeKept(kept: readonly KeptEntry[]): string {
  return kept.map(({ at, entry, why }) => `${whichEntry("", at, entry)}: ${why}`).join("; ");
}

/**
 * Which entry this is, for any line or message that names one: `<where> entry 2
 * (id "x", "Name")`, its id and name only when they are text, cut. Never what it
 * holds, which may be anything, a password included. The one place a line about
 * a stored entry says which; no line builds its own.
 */
export function whichEntry(where: string, at: number, entry: unknown, noun = "entry"): string {
  return `${where ? `${where} ` : ""}${noun} ${at + 1}${entryLabel(entry)}`;
}

/** ` (id "x", "Name")` for an entry with a text id or name, else nothing. */
function entryLabel(entry: unknown): string {
  if (typeof entry !== "object" || entry === null) return "";
  const { id, name } = entry as Record<string, unknown>;
  // Shown, so an operator can tell which entry: cut, and with any credential a
  // pasted address carries taken out, as the log takes it out of addresses.
  const shown = (text: string) => JSON.stringify(cutText(withoutCredentials(text), 80));
  const parts = [typeof id === "string" ? `id ${shown(id)}` : "", typeof name === "string" ? shown(name) : ""].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}
