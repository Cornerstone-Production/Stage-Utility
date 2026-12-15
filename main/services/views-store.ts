// Persists View definitions (content, decoupled from physical screens).
//
// Storage shape:  View[]  in views.json
//
// Slot data for slots-kind Views is NOT stored here — it lives in slots.json
// (see slots-store.ts) keyed by the View id, so Views migrated 1:1 from the old
// per-display model reuse their existing slot storage with no rewrite.

import type { View } from "../types/stage.js";
import { isSelectionList } from "../types/calendar.js";
import { isDisplayKind, isLayoutShape, isSlotsLayoutValue } from "../types/views.js";
import { DataStore, type KeepAside } from "./data-store.js";
import { isRecord } from "../types/is-record.js";
import { scrub } from "./scrub.js";
import { asArray, checked, namedEntries, optional, refuse, restoredAround, textOrNull, uniqueIds } from "./restore-check.js";
import { adoptLegacyViewFields } from "./servicecue-legacy-names.js";
import { isSafeKey } from "./safe-key.js";

/**
 * A restored views.json, read through the legacy-field adoption a load applies
 * and held to what PATCH /api/views/:id checks of each field, through the same
 * predicates: a kind the app has (isDisplayKind), a layout of the layout shape,
 * `slotsLayout` an object or null, the slot board, the ServiceCue layout and
 * NDI source text or null, the two flags booleans, the calendar lists `{ id, name }` lists, the
 * surface display or console. No id twice.
 */
const restoreCheck = checked((raw) => {
  const views = adoptLegacyViewFields(asArray(raw, "the views"));
  // An entry that is not a view is restored as it is and kept aside by the
  // store (isViewEntry), as a load of the same file keeps it: one never refuses
  // a whole backup.
  views.forEach((v, i) => {
    if (!isViewEntry(v)) restoredAround("stage-controller", `views.json entry ${i + 1}`, v, "kept as it is; it is not a view, and nothing reads it");
  });
  const list = namedEntries(views.filter(isViewEntry), "the views");
  list.forEach((v, i) => {
    const what = `view "${String(v.name).slice(0, 40) || i + 1}"`;
    // slots.json, notes and screens key on a view's id.
    if (!isSafeKey(v.id as string)) refuse(`${what}'s id is not allowed`);
    if (!isDisplayKind(v.kind)) refuse(`${what} has a kind this app does not have`);
    if (v.layout !== undefined && v.layout !== null && !isLayoutShape(v.layout)) refuse(`${what}'s layout is not a layout`);
    if (v.slotsLayout !== undefined && !isSlotsLayoutValue(v.slotsLayout)) refuse(`${what}'s slots layout must be an object or null`);
    textOrNull(v.boardId, `${what}'s slot board`);
    if (typeof v.boardId === "string" && !isSafeKey(v.boardId)) refuse(`${what}'s slot board id is not allowed`);
    textOrNull(v.serviceCueLayoutId, `${what}'s ServiceCue layout`);
    textOrNull(v.ndiSource, `${what}'s NDI source`);
    optional(v.hideChrome, "boolean", `${what}'s hideChrome`);
    optional(v.showInSidebar, "boolean", `${what}'s showInSidebar`);
    for (const k of ["calendarSources", "calendarTags"] as const) {
      if (v[k] !== undefined && !isSelectionList(v[k])) refuse(`${what}'s ${k} must be a list of { id, name }`);
    }
    if (v.surface !== undefined && v.surface !== "display" && v.surface !== "console") {
      refuse(`${what}'s surface must be display or console`);
    }
  });
  uniqueIds(list, "the views");
  return views;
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
    console.warn(`[stage-controller] views.json holds ${scrub(kept.length)} entr${kept.length === 1 ? "y" : "ies"} that ${kept.length === 1 ? "is not a view" : "are not views"}; left out of every screen and kept in the file as ${kept.length === 1 ? "it is" : "they are"}`);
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
