// Which context-bar items appear, and in what order.
//
// Operator config, so "config": someone arranged this bar to suit how they work,
// and losing it to a reinstall is losing their setup. Being config is also what
// puts it in every backup — the allowlist is derived from this classification.
//
// GLOBAL, not per-device, consistent with the server-as-source-of-truth model.
// That is deliberate: the bar is shared context, and two operators looking at
// two machines should be reading the same strip.

import { DataStore, type KeepAside } from "./data-store.js";
import { scrub } from "./scrub.js";
import { asObject, boundedNames, checked, optional, restoredAround } from "./restore-check.js";
import { toError } from "./errors.js";

export interface BarConfig {
  /** Item ids, in display order. Unknown ids are skipped by the renderer, so a
   *  downgrade or a removed integration cannot leave a hole in the bar. */
  items: string[];
  /**
   * The phone's own set, chosen independently of the one above.
   *
   * A SECOND LIST IN THE SAME STORE, deliberately, rather than a second store.
   * A store has to declare itself config and be carried by a snapshot, and the
   * standing failure in this repo is a new store that nobody remembers to
   * register — so it is silently absent from every backup until an operator
   * restores one and finds their work gone. A field inside a file that is
   * already classified config cannot go missing: it rides in bar-config.json,
   * which config-snapshot.test.ts already asserts by name.
   *
   * EMPTY MEANS "FOLLOW THE DESKTOP BAR", not "an empty bar on a phone" — the
   * same convention `items` already uses, where empty means the renderer
   * decides. It cannot be ambiguous: `normalizeBarRows` guarantees anything the
   * bar editor saves carries at least one spacer, so a saved mobile set is
   * never the empty array.
   *
   * That default is what stops an upgrade moving anybody's bar. An operator who
   * put integration health on their strip wants it on the phone they carry away
   * from the console most of all; a curated default would have quietly taken it
   * off for them.
   */
  mobileItems: string[];
  /**
   * Which rewrites this file has already had. Absent means "written before there
   * were any", which is every bar-config.json in existence before SCHEMA 1.
   *
   * A STAMP, not a guess from the contents. See `splitServiceType` for why the
   * contents cannot answer it.
   */
  schema?: number;
}

/**
 * The current shape of a saved bar.
 *
 *   1  The single "Service type and plan" item became two items, `service-type`
 *      and `plan`, so either can be placed without the other.
 */
const SCHEMA = 1;

/** Empty rather than a hard-coded default: the RENDERER owns what an
 *  unconfigured bar looks like, so the default lives next to the item catalogue
 *  instead of being duplicated here where it would drift.
 *
 *  Stamped with the current schema so a FRESH install needs no migration and no
 *  write: there is nothing older to rewrite. */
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
    else restoredAround("bar-config", `the bar's ${k}`, file[k], "kept as it is and read as no items, until the bar is next saved");
  }
  optional(file.schema, "number", "the bar's schema");
  return file;
});

const KNOWN = new Set(["items", "mobileItems", "schema"]);

/** The fields the file holds that the bar cannot read: an `items` or
 *  `mobileItems` that is not a list. Set by the last load. */
let unreadableLists: ("items" | "mobileItems")[] = [];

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
    for (const k of unreadableLists) out[k] = held[k];
    return out;
  },
};

const store = new DataStore<BarConfig>("bar-config.json", DEFAULT, "config", { restoreCheck, keep });

let cache: BarConfig = DEFAULT;

/**
 * Fill in a field a file written by an older build does not have.
 *
 * DataStore parses the JSON and casts it — it does NOT merge the default in — so
 * every bar-config.json saved before the phone got its own set has no
 * `mobileItems` at all. Left alone that is a `string[]` the type checker
 * believes in and the renderer would read `undefined.length` off. Healed here,
 * on the one path everything else reads through.
 */
function normalize(raw: BarConfig): BarConfig {
  return {
    items: Array.isArray(raw.items) ? raw.items : [],
    mobileItems: Array.isArray(raw.mobileItems) ? raw.mobileItems : [],
    schema: typeof raw.schema === "number" ? raw.schema : undefined,
  };
}

/**
 * SCHEMA 1 — rewrite the old compound `plan` item as the pair that replaced it.
 *
 * `plan` used to draw the service-type name AND the plan title. It now draws the
 * title alone, and `service-type` draws the other half. Every bar saved before
 * that split names `plan` and expects both readings, so the pair is written in
 * where the one item was: nobody's bar loses a reading to a refactor.
 *
 * These two ids are renderer vocabulary — the catalogue is BAR_ITEMS in
 * renderer/app/bar-items.tsx — but the migration belongs to the FILE, so it runs
 * once, on the server, and is stamped. Doing it on read instead cannot be made
 * safe: an operator who then drags the service type off their bar saves a list
 * naming `plan` alone, and a read-time rule has no way to tell that from a bar
 * that was never migrated. It would put the item straight back, every load, and
 * the removal would look broken rather than undone.
 *
 * IDEMPOTENT ON ITS OWN as well as behind the stamp, and the two cover different
 * failures. The stamp is what stops the rewrite re-running after a deliberate
 * removal. This is what stops a double insert if the stamp is ever lost — a
 * hand-edited file, or a config snapshot restored from a build in between — where
 * `["service-type","plan"]` must come back unchanged rather than as
 * `["service-type","service-type","plan"]`.
 */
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
  /**
   * Load the saved bar, rewriting it if an older build wrote it.
   *
   * Returns the migration's failure rather than throwing it, and rather than
   * logging and moving on. A data directory that has filled up is a real state,
   * and it must not take the server down over the context bar: the rewrite is
   * already in `cache`, so this session's bar is correct, and the next start
   * tries the write again. The caller decides what to tell the operator.
   */
  async init(): Promise<Error | null> {
    const saved = normalize(await store.load());
    if (saved.schema === SCHEMA) {
      cache = saved;
      return null;
    }

    cache = current(saved);
    // Only when a bar actually changed. Every install crosses this once and most
    // of them have nothing to rewrite; a line on every start would be noise, and
    // a line on the one start that moved somebody's bar is the thing you want to
    // find at 9am. No operator data in it — counts only.
    if (cache.items.length !== saved.items.length || cache.mobileItems.length !== saved.mobileItems.length) {
      console.log(
        `[bar-config] split the service type out of the plan item: desktop ${saved.items.length}→${cache.items.length} row(s), phone ${saved.mobileItems.length}→${cache.mobileItems.length}`,
      );
    }
    // Stamped even when nothing changed. An unconfigured install has no `plan`
    // to rewrite, but leaving it unstamped would mean the next bar it saves —
    // one that deliberately carries `plan` alone — gets "migrated" on the
    // following start.
    try {
      await store.save(cache);
    } catch (err) {
      return toError(err);
    }
    return null;
  },

  get(): BarConfig {
    return cache;
  },

  /**
   * Replace one or both orders. Awaited — this is the operator's arrangement,
   * and a write that silently failed would read as saved until the next restart.
   *
   * Each list is optional and an omitted one is KEPT. The bar editor edits one
   * set at a time, and a caller that had to send both would send whatever it
   * last read for the other — so a second operator's edit to the desktop bar
   * would be undone by the next save from a phone.
   */
  async set(next: Partial<BarConfig>): Promise<BarConfig> {
    // KEY BY KEY, NOT BY SPREAD. `{ ...cache, ...next }` looks like it keeps what
    // the caller left out, and does not: a key that is PRESENT AND UNDEFINED —
    // which is exactly what `{ items: body.items }` produces when the body had no
    // `items` — overwrites the kept value with undefined, and normalising then
    // turned it into an empty list. Saving a phone set wiped the desktop bar and
    // every operator's arrangement with it. Guarded in bar-config-store.test.ts.
    //
    // Built inside the store's queue on what is committed then, so a save of the
    // other list landing meanwhile is kept, and served once it is on disk.
    // A set saved now replaces whatever the file held for it, readable or not.
    unreadableLists = unreadableLists.filter((k) => next[k] === undefined);
    cache = await store.update((raw) => {
      const base = current(raw);
      return normalize({
        items: next.items ?? base.items,
        mobileItems: next.mobileItems ?? base.mobileItems,
        // Re-stamped on every write: what this file now holds is what the bar
        // editor just saved against the current catalogue, whether or not `init`
        // managed to write its stamp.
        schema: SCHEMA,
      });
    });
    return cache;
  },
};
