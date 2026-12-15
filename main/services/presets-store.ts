// Persists named slot presets (global — not per service type).

import type { SlotPreset } from "../types/stage.js";
import { DataStore } from "./data-store.js";
import { asArray, checked, restoredAround } from "./restore-check.js";
import { fitOneLine, isOneLine, isRecord } from "../types/is-record.js";
import { slotReadProblem } from "./slot-shape.js";

/** Longest name a saved layout may carry. */
export const MAX_PRESET_NAME = 80;

/** The preset routes: an id, a non-empty single-line name of at most
 *  MAX_PRESET_NAME characters, and a list of slots.
 *  Nothing refuses the restore but a file that is not a list: an entry with no
 *  id is left out, a missing, blank, multi-line or over-long name fitted to one
 *  line (or restored as "Saved layout N" when nothing printable is left), and
 *  slots a reader cannot use (one slot, or a value that is not a list) kept as
 *  the backup holds them, recalling that layout refused until it is saved over.
 *  Each on one [config-snapshot] line. */
const restoreCheck = checked((raw) =>
  asArray(raw, "the presets").flatMap((p, i) => {
    const what = `preset ${i + 1}`;
    if (!isRecord(p) || typeof p.id !== "string" || !p.id) {
      restoredAround("slots", what, p, "not a saved layout with an id; left out");
      return [];
    }
    const entry = { ...p };
    if (typeof p.name !== "string" || !isOneLine(p.name, MAX_PRESET_NAME) || !p.name.trim()) {
      const fitted = typeof p.name === "string" ? fitOneLine(p.name, MAX_PRESET_NAME) : "";
      entry.name = fitted || `Saved layout ${i + 1}`;
      restoredAround("slots", `${what}'s name`, p.name, `restored as "${entry.name}": one line of 1 to ${MAX_PRESET_NAME} characters`);
    }
    if (!Array.isArray(p.slots)) {
      restoredAround("slots", `${what}'s slots`, p.slots, "kept as it is and read as no slots, so recalling it is refused until it is saved over");
    } else {
      p.slots.forEach((slot, j) => {
        const problem = slotReadProblem(slot);
        if (problem) restoredAround("slots", `slot ${j + 1} of ${what} (${problem})`, slot, "kept as it is, for the reader to skip");
      });
    }
    return [entry];
  }),
);

/**
 * This IS the DataStore — there is no wrapper.
 *
 * The object that used to sit here forwarded load() and save() verbatim and
 * added nothing else, in seven files. It had to be edited every time the store's
 * own API grew, and it hid update() and reload() from callers for no reason.
 */
export const presetsStore = new DataStore<SlotPreset[]>("presets.json", [], "config", { restoreCheck });
