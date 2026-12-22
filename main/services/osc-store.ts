// Persists the CONFIG portion of OSC targets (id, name, enabled, config).
// Runtime fields (connection/message) are never persisted.

import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { OscTargetConfig } from "../types/osc.js";
import { isRecord } from "../types/is-record.js";
import { getUserDataPath } from "./app-paths.js";
import { DataStore } from "./data-store.js";
import { errorMessage, isNotFound } from "./errors.js";
import { parseJson } from "./parse-json.js";
import { checked, targetEntries } from "./restore-check.js";
import { OSC_CONFIG_RULES } from "./target-list.js";
import { scrub } from "./scrub.js";

const FILE = "osc-targets.json";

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

/**
 * The targets osc-targets.json holds that reading it switches on, judged against
 * the file as it is now: osc-manager init names them, or keeps them off (see
 * bridgeBeta4).
 *
 * Read from the file, not remembered from whichever read last normalized it. A
 * remembered answer outlived the list it described: a read, then a save that
 * marked the targets, left init applying the old answer to the new list.
 * `unreadable` is why the file could not be read, for the caller to say; a file
 * that does not exist switches nothing on.
 */
export async function readSwitchedOnTargets(): Promise<{ switchedOn: OscTargetConfig[]; unreadable?: string }> {
  let raw: unknown;
  try {
    raw = parseJson(await fs.readFile(path.join(getUserDataPath(), FILE), "utf-8"), FILE);
  } catch (err) {
    if (isNotFound(err)) return { switchedOn: [] };
    return { switchedOn: [], unreadable: errorMessage(err) };
  }
  if (!Array.isArray(raw)) return { switchedOn: [] };
  return { switchedOn: readAsSwitchedOn(raw.filter(isRecord) as unknown as OscTargetConfig[]).switchedOn };
}

/**
 * This IS the DataStore — there is no wrapper.
 *
 * The object that used to sit here forwarded load() and save() verbatim and
 * added nothing else, in seven files. It had to be edited every time the store's
 * own API grew, and it hid update() and reload() from callers for no reason.
 */
export const oscStore = new DataStore<OscTargetConfig[]>(FILE, [], "config", {
  restoreCheck: checked((raw) => targetEntries(raw, "the OSC targets", "osc", OSC_CONFIG_RULES)),
  normalize: (raw) => {
    // An entry that is not a target (a hand edit) is left out, and said once:
    // reading `host` off a null one made every boot exit.
    const targets = raw.filter(isRecord);
    if (targets.length !== raw.length) {
      console.warn(`[osc] osc-targets.json holds ${scrub(raw.length - targets.length)} entry(s) that are not targets; they are left out, and the next save of the targets drops them`);
    }
    return readAsSwitchedOn(targets).list;
  },
});
