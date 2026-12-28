// Which context-bar items appear, and in what order.
// Shared by all devices.

import { DataStore, type KeepAside } from "./data-store.js";
import { scrub } from "./scrub.js";
import { asObject, boundedNames, checked, NOT_SHOWN, optional, restoredAround } from "./restore-check.js";
import { toError } from "./errors.js";

export interface BarConfig {
  items: string[];
  /** Stored in the same file so backups include it. An empty list follows the desktop bar. */
  mobileItems: string[];
  /** A stamp because the bar's contents cannot tell whether it was migrated. */
  schema?: number;
}

const SCHEMA = 1;

/** The renderer owns the defaults. The stamp lets a fresh install skip migration. */
const DEFAULT: BarConfig = { items: [], mobileItems: [], schema: SCHEMA };

/** How many context bar items a set may hold, and how long an item id may be: both sets
 *  ride every state broadcast. */
export const MAX_BAR_ITEMS = 100;
export const MAX_BAR_ITEM_LENGTH = 60;

/** POST /api/bar-items' bounds, restored around (see boundedNames). A set that
 *  is not a list at all is restored as it is and read as no items (see keep),
 *  as a load of the same file reads it, rather than refusing the whole backup. */
const restoreCheck = checked((raw) => {
  const file = { ...asObject(raw, "the bar") };
  for (const k of ["items", "mobileItems"] as const) {
    if (file[k] === undefined) continue;
    if (Array.isArray(file[k])) file[k] = boundedNames(file[k], `the bar's ${k}`, MAX_BAR_ITEMS, MAX_BAR_ITEM_LENGTH, "bar-config");
    else restoredAround("bar-config", `the bar's ${k}`, NOT_SHOWN, "not a list; kept as it is and read as no items, until the bar is next saved");
  }
  optional(file.schema, "number", "the bar's schema");
  return file;
});

const KNOWN = new Set(["items", "mobileItems", "schema"]);

type BarSet = "items" | "mobileItems";

/** The fields the file holds that the bar cannot read: an `items` or
 *  `mobileItems` that is not a list. Set by the last load; a set leaves it once
 *  a save of that set has landed. */
let unreadableLists: BarSet[] = [];

/** The sets the write in flight replaces. Set by that write's own mutator, in
 *  the store's queue, and taken off unreadableLists only when it lands: a save
 *  that failed took its set off first, and the next save of the other set wrote
 *  the empty list over what the file held. */
let replacing: readonly BarSet[] = [];

/**
 * What the bar does not read, kept in the file: fields this build does not know
 * (a newer build's, a hand edit's), and a list that is not a list until the
 * operator next saves that set. Written back under what a save writes.
 */
const keep: KeepAside<BarConfig> = {
  split(parsed) {
    const file = parsed as unknown as Record<string, unknown>;
    unreadableLists = (["items", "mobileItems"] as const).filter((k) => file[k] !== undefined && !Array.isArray(file[k]));
    const kept = Object.fromEntries(Object.entries(file).filter(([k]) => !KNOWN.has(k) || (unreadableLists as string[]).includes(k)));
    if (Object.keys(kept).length === 0) return { value: parsed, kept: undefined };
    console.warn(`[bar-config] bar-config.json holds ${scrub(Object.keys(kept).length)} field(s) the bar does not read; kept in the file as they are`);
    return { value: parsed, kept };
  },
  join(bar, kept) {
    const held = kept as Record<string, unknown>;
    const out: Record<string, unknown> = { ...held, ...bar };
    // A set the operator has not saved since is still the file's, not the empty one read for it.
    for (const k of unreadableLists) if (!replacing.includes(k)) out[k] = held[k];
    return out;
  },
};

const store = new DataStore<BarConfig>("bar-config.json", DEFAULT, "config", { restoreCheck, keep });
store.onSaved(() => {
  unreadableLists = unreadableLists.filter((k) => !replacing.includes(k));
  replacing = [];
});

let cache: BarConfig = DEFAULT;

/** Older files lack `mobileItems`, and DataStore leaves missing fields unset. */
function normalize(raw: BarConfig): BarConfig {
  return {
    items: Array.isArray(raw.items) ? raw.items : [],
    mobileItems: Array.isArray(raw.mobileItems) ? raw.mobileItems : [],
    schema: typeof raw.schema === "number" ? raw.schema : undefined,
  };
}

/** Stamp the split once so reads leave operator removals in place. Repeating it after stamp loss is safe. */
export function splitServiceType(items: readonly string[]): string[] {
  return items.flatMap((id, i) =>
    id === "plan" && items[i - 1] !== "service-type" ? ["service-type", id] : [id],
  );
}

/** What a stored bar reads as today: normalised, and migrated if an older build wrote it. */
function current(raw: unknown): BarConfig {
  const saved = normalize(raw as BarConfig);
  if (saved.schema === SCHEMA) return saved;
  return { items: splitServiceType(saved.items), mobileItems: splitServiceType(saved.mobileItems), schema: SCHEMA };
}

export const barConfigStore = {
  /** Returns a save failure. The migrated bar is served all the same, and kept
   *  by the next save, which builds on current() too. */
  async init(): Promise<Error | null> {
    const saved = normalize(await store.load());
    if (saved.schema === SCHEMA) {
      cache = saved;
      return null;
    }

    cache = current(saved);
    if (cache.items.length !== saved.items.length || cache.mobileItems.length !== saved.mobileItems.length) {
      console.log(
        `[bar-config] split the service type out of the plan item: desktop ${saved.items.length}→${cache.items.length} row(s), phone ${saved.mobileItems.length}→${cache.mobileItems.length}`,
      );
    }
    // Stamp unchanged bars too, so a later start leaves the operator's choices in place.
    try {
      cache = await store.update(current);
    } catch (err) {
      return toError(err);
    }
    return null;
  },

  get(): BarConfig {
    return cache;
  },

  async set(next: Partial<BarConfig>): Promise<BarConfig> {
    // Keep omitted lists key by key, since spreading an explicit undefined would overwrite them.
    //
    // Built inside the store's queue on what is committed then, so a save of the
    // other list landing meanwhile is kept, and served once it is on disk.
    // A set saved now replaces whatever the file held for it, readable or not,
    // once that save lands.
    const replaced = (["items", "mobileItems"] as const).filter((k) => next[k] !== undefined);
    try {
      cache = await store.update((raw) => {
        replacing = replaced;
        const base = current(raw);
        return normalize({
          items: next.items ?? base.items,
          mobileItems: next.mobileItems ?? base.mobileItems,
          schema: SCHEMA,
        });
      });
    } finally {
      // Failed, or changed nothing: the file's sets stay as they were. Another
      // save's mutator may have run since, so only this save's own mark is cleared.
      if (replacing === replaced) replacing = [];
    }
    return cache;
  },
};
