// automation-once-store.ts — which service each once-per-service rule last ran in.
//
// Runtime, not config: it describes services that happened on this machine. Kept
// so a restart partway through a service does not let the rule run again. One
// entry per rule; the engine drops entries for rules that are gone. Pairs, not
// an object, so no stored rule id becomes a property name.

import { DataStore } from "./data-store.js";

/** [rule id, service occurrence] */
export const onceStore = new DataStore<[string, string][]>("automation-once-per-service.json", [], "runtime");

/** The readable [rule id, service] pairs in what the file holds, and how many
 *  entries were not one. A hand-edited or truncated file can hold any JSON (an
 *  object, a list of anything), and nothing in it may stop the engine. */
export function oncePairs(raw: unknown): { pairs: [string, string][]; skipped: number } {
  if (!Array.isArray(raw)) return { pairs: [], skipped: 1 };
  const pairs = raw.filter(
    (e): e is [string, string] => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string",
  );
  return { pairs, skipped: raw.length - pairs.length };
}
