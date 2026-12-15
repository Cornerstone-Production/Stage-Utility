// automation-once-store.ts — which service each once-per-service rule last ran in.
//
// Runtime, not config: it describes services that happened on this machine. Kept
// so a restart partway through a service does not let the rule run again. One
// entry per rule; the engine drops entries for rules that are gone. Pairs, not an object, so no stored
// rule id becomes a property name.

import { DataStore } from "./data-store.js";

/** [rule id, service occurrence] */
export const onceStore = new DataStore<[string, string][]>("automation-once-per-service.json", [], "runtime");
