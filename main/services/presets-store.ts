// Persists named slot presets (global — not per service type).

import type { SlotPreset } from "../types/stage.js";
import { DataStore } from "./data-store.js";
import { asArray, checked, namedEntries, refuse, restoredAround } from "./restore-check.js";
import { slotReadProblem } from "./slot-shape.js";

/** The preset routes: a name that is not blank, and a list of slots. One slot
 *  a reader cannot use never refuses the restore: it is kept as the backup
 *  holds it and named on a [config-snapshot] line, and recalling that layout
 *  is refused until it is saved over. */
const restoreCheck = checked((raw) => {
  namedEntries(raw, "the presets").forEach((p, i) => {
    if (!(p.name as string).trim()) refuse(`preset ${i + 1} has no name`);
    asArray(p.slots, `preset ${i + 1}'s slots`).forEach((slot, j) => {
      const problem = slotReadProblem(slot);
      if (problem) restoredAround("slots", `slot ${j + 1} of preset ${i + 1} (${problem})`, slot, "kept as it is, for the reader to skip");
    });
  });
  return raw;
});

/**
 * This IS the DataStore — there is no wrapper.
 *
 * The object that used to sit here forwarded load() and save() verbatim and
 * added nothing else, in seven files. It had to be edited every time the store's
 * own API grew, and it hid update() and reload() from callers for no reason.
 */
export const presetsStore = new DataStore<SlotPreset[]>("presets.json", [], "config", { restoreCheck });
