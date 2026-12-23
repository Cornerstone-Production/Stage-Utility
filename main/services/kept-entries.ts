// kept-entries.ts — the entries of a stored list its store sets aside, as one
// definition for the store that keeps them (data-store.ts keepUnreadableEntries)
// and the restore that carries them (restore-check.ts restoreKept). No Node
// imports: the restore checks reach the renderer's bundle.

import { cutText, isRecord } from "../types/is-record.js";

/** Why an entry is one no reader can use, or null when it reads. */
export type EntryProblem = (entry: unknown) => string | null;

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
    const why = problem(entry);
    return why === null ? [] : [{ at, entry, why }];
  });
}

/** `entry 2 (id "x", "Name"): no config; …`: each kept entry, as the store's line
 *  and a restore's reply name it. */
export function describeKept(kept: readonly KeptEntry[]): string {
  return kept.map(({ at, entry, why }) => `entry ${at + 1}${entryLabel(entry)}: ${why}`).join("; ");
}

/** ` (id "x", "Name")` for an entry with a text id or name, else nothing. */
function entryLabel(entry: unknown): string {
  if (typeof entry !== "object" || entry === null) return "";
  const { id, name } = entry as Record<string, unknown>;
  const parts = [typeof id === "string" ? `id ${JSON.stringify(cutText(id, 80))}` : "", typeof name === "string" ? JSON.stringify(cutText(name, 80)) : ""].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}
