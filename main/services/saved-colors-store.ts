// Operator-mixed colours are config so backups carry them.
// The palette is shared across browsers so an operator can edit from either device.

import { isColorText } from "../types/css-color.js";
import { DataStore, keepUnreadableEntries } from "./data-store.js";
import { asArray, checked, restoreKept, restoredAround } from "./restore-check.js";

const DEFAULT: string[] = [];

const FILE = "saved-colors.json";

/** Why an entry of the palette is not one the picker reads, or null: its store
 *  keeps an entry that is not text aside. */
const colorProblem = (c: unknown): string | null => (typeof c === "string" ? null : "not text");

/** POST /api/saved-colors, restored around: an entry the store keeps aside (not
 *  text) is restored as it is (restoreKept); text that is not a colour the picker
 *  reads is dropped on one [config-snapshot] line, and only the newest
 *  MAX_SAVED_COLORS are kept. Only a file that is not a list is refused. */
const restoreCheck = checked((raw, _leaveOut, kept) => {
  const list = restoreKept(asArray(raw, "the saved colors"), FILE, "saved-colors", colorProblem, kept, (c) => c);
  let colors = 0;
  // add() keeps the newest MAX_SAVED_COLORS, newest first, and so does this.
  const out = list.filter((c) => colorProblem(c) !== null || (isColorText(c) && ++colors <= MAX_SAVED_COLORS));
  const dropped = list.length - out.length;
  if (dropped > 0) restoredAround("saved-colors", "the saved colors", `${list.length} entries`, `${dropped} that are not a color, or past the newest ${MAX_SAVED_COLORS}, dropped, the rest kept`);
  return out;
});

const store = new DataStore<string[]>(FILE, DEFAULT, "config", {
  restoreCheck,
  keep: keepUnreadableEntries(FILE, "saved-colors", colorProblem),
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
