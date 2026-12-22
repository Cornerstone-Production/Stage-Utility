// automation-once-store.ts — which service each once-per-service rule last ran in.
//
// Runtime, not config: it describes services that happened on this machine. Kept
// so a restart partway through a service does not let the rule run again. One
// entry per rule; the engine drops a rule's entry when the rule is removed. Pairs, not
// an object, so no stored rule id becomes a property name.

import { DataStore } from "./data-store.js";

/** [rule id, service occurrence] */
export const onceStore = new DataStore<[string, string][]>("automation-once-per-service.json", [], "runtime");

/** The readable [rule id, service] pairs in what the file holds, and how many
 *  entries were not one. DataStore moves aside a file that is not a list, but a
 *  hand edit can leave a list of anything, and nothing in it may stop the engine. */
export function oncePairs(stored: readonly unknown[]): { pairs: [string, string][]; skipped: number } {
  const pairs = stored.filter(
    (e): e is [string, string] => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string",
  );
  return { pairs, skipped: stored.length - pairs.length };
}
