// Persists View definitions (content, decoupled from physical screens).
//
// Storage shape:  View[]  in views.json
//
// Slot data for slots-kind Views is NOT stored here — it lives in slots.json
// (see slots-store.ts) keyed by the View id, so Views migrated 1:1 from the old
// per-display model reuse their existing slot storage with no rewrite.

import type { View } from "../types/stage.js";
import { isSelectionList } from "../types/calendar.js";
import { isDisplayKind, isLayoutShape, isSlotsLayoutValue, MAX_NDI_SOURCE } from "../types/views.js";
import { DataStore, type KeepAside } from "./data-store.js";
import { fitOneLine, isOneLine, isRecord } from "../types/is-record.js";
import { scrub } from "./scrub.js";
import { asArray, checked, restoredAround, restoredName } from "./restore-check.js";
import { adoptLegacyViewFields } from "./servicecue-legacy-names.js";
import { isSafeKey } from "./safe-key.js";

/**
 * A restored views.json, read through the legacy-field adoption a load applies
 * and held to what PATCH /api/views/:id checks of each field, through the same
 * predicates: a kind the app has (isDisplayKind), a layout of the layout shape,
 * `slotsLayout` an object or null, the slot board, the ServiceCue layout and
 * NDI source text or null, the two flags booleans, the calendar lists `{ id, name }` lists, the
 * surface display or console. No id twice. What fails is cleaned or left out,
 * never refused (below).
 */
const restoreCheck = checked((raw) => {
  const views = adoptLegacyViewFields(asArray(raw, "the views"));
  // An entry that is not a view is restored as it is and kept aside by the
  // store (isViewEntry), as a load of the same file keeps it: one never refuses
  // a whole backup.
  views.forEach((v, i) => {
    if (!isViewEntry(v)) restoredAround("stage-controller", `views.json entry ${i + 1}`, v, "kept as it is; it is not a view, and nothing reads it");
  });
  // Every other field a save would refuse is restored as a load reads it: a
  // field the reader cannot use is dropped back to its default, and an entry no
  // screen can use (an id that is not allowed, or twice, or a kind this app
  // does not have) is left out. Each on one [config-snapshot] line; nothing
  // here refuses the backup.
  const said = (what: string, v: unknown, outcome: string): void => restoredAround("stage-controller", what, v, outcome);
  const seen = new Set<string>();
  return views.flatMap((raw) => {
    if (!isViewEntry(raw)) return [raw];
    const v = { ...(raw as Record<string, unknown>) };
    const id = v.id as string;
    const what = `view "${typeof v.name === "string" && v.name ? v.name.slice(0, 40) : id.slice(0, 40)}"`;
    // slots.json, notes and screens key on a view's id.
    if (!isSafeKey(id) || seen.has(id)) {
      said(`${what}'s id`, id, seen.has(id) ? "listed twice; the second left out" : "not allowed; the view left out");
      return [];
    }
    if (!isDisplayKind(v.kind)) {
      said(`${what}'s kind`, v.kind, "not a kind this app has; the view left out");
      return [];
    }
    seen.add(id);
    const drop = (k: string, outcome = "dropped back to its default"): void => {
      said(`${what}'s ${k}`, v[k], outcome);
      delete v[k];
    };
    v.name = restoredName("stage-controller", `${what}'s name`, v.name, id);
    if (v.layout !== undefined && v.layout !== null && !isLayoutShape(v.layout)) drop("layout", "not a layout; dropped, so the view starts empty");
    if (v.slotsLayout !== undefined && !isSlotsLayoutValue(v.slotsLayout)) drop("slotsLayout");
    for (const k of ["boardId", "serviceCueLayoutId", "ndiSource"]) {
      if (v[k] !== undefined && v[k] !== null && typeof v[k] !== "string") drop(k);
    }
    if (typeof v.ndiSource === "string" && !isOneLine(v.ndiSource, MAX_NDI_SOURCE)) {
      const held = v.ndiSource;
      v.ndiSource = fitOneLine(held, MAX_NDI_SOURCE) || null;
      said(`${what}'s NDI source`, held, `not one line of at most ${MAX_NDI_SOURCE} characters; restored as ${JSON.stringify(v.ndiSource)}`);
    }
    if (typeof v.boardId === "string" && !isSafeKey(v.boardId)) drop("boardId", "not an allowed board id; dropped, so the view shows no board");
    for (const k of ["hideChrome", "showInSidebar"]) if (v[k] !== undefined && typeof v[k] !== "boolean") drop(k);
    for (const k of ["calendarSources", "calendarTags"]) if (v[k] !== undefined && !isSelectionList(v[k])) drop(k);
    if (v.surface !== undefined && v.surface !== "display" && v.surface !== "console") drop("surface");
    return [v];
  });
});

/**
 * This IS the DataStore — there is no wrapper.
 *
 * The object that used to sit here forwarded load() and save() verbatim and
 * added nothing else, in seven files. It had to be edited every time the store's
 * own API grew, and it hid update() and reload() from callers for no reason.
 */
/** An entry of views.json a reader can take as a view: an object with a text id. */
function isViewEntry(v: unknown): boolean {
  return isRecord(v) && typeof v.id === "string";
}

/**
 * Entries of views.json that are not views (a hand edit, a restore), held aside
 * and written back after the views on every save: the list every reader and
 * every migration sees holds views only, and no save drops what it never read.
 */
const keep: KeepAside<View[]> = {
  split(parsed) {
    const kept = parsed.filter((v) => !isViewEntry(v));
    if (kept.length === 0) return { value: parsed, kept: undefined };
    console.warn(`[stage-controller] views.json holds ${scrub(kept.length)} entry or entries that are not views; left out of every screen and kept in the file as they are`);
    return { value: parsed.filter(isViewEntry), kept };
  },
  join: (views, kept) => [...views, ...(kept as unknown[])],
};

export const viewsStore = new DataStore<View[]>("views.json", [], "config", {
  restoreCheck,
  keep,
  // A view saved before ServiceCue was renamed names its layout with the old
  // field; it is read as the new one and written as the new one on the next save.
  normalize: adoptLegacyViewFields,
});
