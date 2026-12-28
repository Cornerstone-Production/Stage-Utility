// Persists RossTalk targets (config only — runtime connection/message never persist)
// and the global simulate flag.
//
// Simulate defaults to TRUE: a fresh install must not be able to command a switcher
// until someone deliberately turns simulation off.

import type { RossTalkTargetConfig } from "../types/rosstalk.js";
import { DataStore, keepUnreadableEntries } from "./data-store.js";
import { asObject, checked, optional, targetEntries } from "./restore-check.js";
import { ROSSTALK_CONFIG_RULES, storedTargetProblem } from "./target-list.js";

// The RossTalk target route checks no types on a PATCH; a restore holds the
// targets to the shape the OSC and wireless routes check for the same fields.
export const rosstalkTargets = new DataStore<RossTalkTargetConfig[]>("rosstalk-targets.json", [], "config", {
  restoreCheck: checked((raw, _leaveOut, kept) => targetEntries(raw, "the RossTalk targets", "rosstalk", ROSSTALK_CONFIG_RULES, "rosstalk-targets.json", kept)),
  keep: keepUnreadableEntries("rosstalk-targets.json", "rosstalk", storedTargetProblem),
});
// POST /api/rosstalk/simulate: a boolean.
export const rosstalkSettings = new DataStore<{ simulate: boolean }>("rosstalk-settings.json", { simulate: true }, "config", {
  restoreCheck: checked((raw) => {
    const s = asObject(raw, "the RossTalk settings");
    optional(s.simulate, "boolean", "simulate");
    return s;
  }),
});
