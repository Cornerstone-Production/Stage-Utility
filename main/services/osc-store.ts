// Persists the CONFIG portion of OSC targets (id, name, enabled, config).
// Runtime fields (connection/message) are never persisted.

import type { OscTargetConfig } from "../types/osc.js";
import { isRecord } from "../types/is-record.js";
import { DataStore } from "./data-store.js";
import { checked, targetEntries } from "./restore-check.js";
import { scrub } from "./scrub.js";

/**
 * Targets an earlier release saved, read as switched on. Until a switched-off
 * target was sent nothing (1.29.1-beta.3), off did not silence a target, and
 * every new one was made off, so one saved off then would go silent now. Every
 * target saved since carries `offMeansOff`, so one switched off after the
 * upgrade stays off, and a restored backup or an imported view carries its own
 * answer. Only `enabled` changes, in memory: a file keeps what it has until the
 * next save. Total over whatever it is handed, because a file or a view export
 * can hold anything.
 *
 * @returns the list as read, and the targets it switched on.
 */
export function readAsSwitchedOn(list: OscTargetConfig[]): { list: OscTargetConfig[]; switchedOn: OscTargetConfig[] } {
  if (!Array.isArray(list)) return { list, switchedOn: [] };
  const switchedOn: OscTargetConfig[] = [];
  const read = list.map((t) => {
    if (!isRecord(t) || t.offMeansOff === true) return t;
    if (t.enabled !== true) switchedOn.push(t);
    return { ...t, enabled: true, offMeansOff: true as const };
  });
  return { list: read, switchedOn };
}

/** The `[osc]` line naming the targets readAsSwitchedOn switched on, read from `from`. */
export function logSwitchedOn(from: string, targets: readonly OscTargetConfig[]): void {
  if (targets.length === 0) return;
  console.log(
    `[osc] ${scrub(from)}: switched on ${scrub(targets.length)} target(s) an earlier release saved switched off: ${scrub(targets.map((t) => t.name).join(", "))}`,
  );
}

let switchedOnByRead: OscTargetConfig[] = [];

/** What the last read of osc-targets.json switched on, as the file had it, once:
 *  osc-manager init names them, or keeps them off (see bridgeBeta4). */
export function takeSwitchedOnByRead(): OscTargetConfig[] {
  const taken = switchedOnByRead;
  switchedOnByRead = [];
  return taken;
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
  normalize: (raw) => {
    // An entry that is not a target (a hand edit) is left out, and said once:
    // reading `host` off a null one made every boot exit.
    const targets = raw.filter(isRecord);
    if (targets.length !== raw.length) {
      console.warn(`[osc] osc-targets.json holds ${scrub(raw.length - targets.length)} entry(s) that are not targets; they are left out, and the next save of the targets drops them`);
    }
    const { list, switchedOn } = readAsSwitchedOn(targets);
    switchedOnByRead = switchedOn;
    return list;
  },
});
