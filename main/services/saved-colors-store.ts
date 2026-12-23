// Operator-mixed colours are config so backups carry them.
// The palette is shared across browsers so an operator can edit from either device.

import { isColorText } from "../types/css-color.js";
import { DataStore, keepUnreadableEntries } from "./data-store.js";
import { asArray, checked, restoredAround } from "./restore-check.js";

const DEFAULT: string[] = [];

/** POST /api/saved-colors, restored around: an entry that is not a colour the
 *  picker reads is dropped on one [config-snapshot] line, and only the newest
 *  MAX_SAVED_COLORS are kept. Only a file that is not a list is refused. */
const restoreCheck = checked((raw) => {
  const list = asArray(raw, "the saved colors");
  const kept = list.filter(isColorText);
  if (kept.length < list.length) restoredAround("saved-colors", "the saved colors", `${list.length} entries`, `${list.length - kept.length} that are not a color dropped, the rest kept`);
  // add() keeps the newest MAX_SAVED_COLORS, newest first, and so does this.
  return kept.slice(0, MAX_SAVED_COLORS);
});

const store = new DataStore<string[]>("saved-colors.json", DEFAULT, "config", {
  restoreCheck,
  keep: keepUnreadableEntries("saved-colors.json", "saved-colors", (c) => (typeof c === "string" ? null : "not text")),
});

let cache: string[] = DEFAULT;

/**
 * A ceiling, and it is not a silent one.
 *
 * The list has to stop somewhere or the picker grows a scrolling wall of
 * near-identical greys. At the cap the OLDEST goes — and the caller is told, so
 * the UI can say so rather than quietly dropping something the operator saved.
 */
export const MAX_SAVED_COLORS = 24;

export const savedColorsStore = {
  async init(): Promise<void> {
    cache = await store.load();
  },

  all(): string[] {
    return cache;
  },

  async add(color: string): Promise<{ colors: string[]; dropped: string | null }> {
    let dropped: string | null = null;
    cache = await store.update((current) => {
      const next = [color, ...current.filter((c) => c !== color)];
      dropped = next.length > MAX_SAVED_COLORS ? next[next.length - 1]! : null;
      return next.slice(0, MAX_SAVED_COLORS);
    });
    return { colors: cache, dropped };
  },

  async remove(color: string): Promise<string[]> {
    // The draft itself when the colour is not kept: update() skips the write only for that.
    cache = await store.update((current) => (current.includes(color) ? current.filter((c) => c !== color) : current));
    return cache;
  },
};
