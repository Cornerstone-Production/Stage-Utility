// Persists the CONFIG portion of OSC targets (id, name, enabled, config).
// Runtime fields (connection/message) are never persisted.

import type { OscTargetConfig } from "../types/osc.js";
import { isRecord } from "../types/is-record.js";
import { DataStore } from "./data-store.js";
import { checked, targetEntries } from "./restore-check.js";
import { scrub } from "./scrub.js";

/**
 * Targets an earlier release wrote, read as switched on. That release sent to a
 * switched-off target all the same (and made every new target off), so one it
 * left off would go silent now that off means off. Every target saved since
 * carries `offMeansOff`, so one switched off after the upgrade stays off, and a
 * restored backup or an imported view carries its own answer. Only `enabled`
 * changes, in memory: a file keeps what it has until the next save. Total over
 * whatever it is handed, because a file or a view export can hold anything.
 *
 * @param from Where the targets came from, for the `[osc]` line naming them.
 */
export function readAsSwitchedOn(list: OscTargetConfig[], from: string): OscTargetConfig[] {
  if (!Array.isArray(list)) return list;
  const switched: unknown[] = [];
  const out = list.map((t) => {
    if (!isRecord(t) || t.offMeansOff === true) return t;
    if (t.enabled !== true) switched.push(t.name);
    return { ...t, enabled: true, offMeansOff: true as const };
  });
  if (switched.length > 0) {
    console.log(
      `[osc] ${scrub(from)}: switched on ${switched.length} target(s) an earlier release left off, which it still sent to: ${scrub(switched.join(", "))}`,
    );
  }
  return out;
}

/**
 * This IS the DataStore — there is no wrapper.
 *
 * The object that used to sit here forwarded load() and save() verbatim and
 * added nothing else, in seven files. It had to be edited every time the store's
 * own API grew, and it hid update() and reload() from callers for no reason.
 */
export const oscStore = new DataStore<OscTargetConfig[]>("osc-targets.json", [], "config", {
  restoreCheck: checked((raw) => targetEntries(raw, "the OSC targets")),
  normalize: (list) => readAsSwitchedOn(list, "osc-targets.json"),
});
