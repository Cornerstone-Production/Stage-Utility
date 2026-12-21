// Persists View definitions (content, decoupled from physical screens).
//
// Storage shape:  View[]  in views.json
//
// Slot data lives in slots.json, keyed by board.

import type { View } from "../types/stage.js";
import { isSelectionList } from "../types/calendar.js";
import { isDisplayKind, isLayoutShape, isSlotsLayoutValue, MAX_NDI_SOURCE } from "../types/views.js";
import { DataStore, type KeepAside } from "./data-store.js";
import { fitOneLine, isOneLine, isRecord } from "../types/is-record.js";
import { scrub } from "./scrub.js";
import { asArray, checked, restoredAround, restoredName } from "./restore-check.js";
import { adoptLegacyViewFields } from "./servicecue-legacy-names.js";
import { isSafeKey } from "./safe-key.js";
import { idNumberTooLarge, MAX_ID_NUMBER } from "./id-allocator.js";

/**
 * A restored views.json, read through the legacy-field adoption a load applies,
 * each view's fields held to checkViewFields and its id to the rules below. No
 * id twice. What fails is cleaned or left out, never refused.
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
  const seen = new Set<string>();
  return views.flatMap((raw) => {
    if (!isViewEntry(raw)) return [raw];
    const entry = raw as Record<string, unknown>;
    const id = entry.id as string;
    const what = `view "${typeof entry.name === "string" && entry.name ? entry.name.slice(0, 40) : id.slice(0, 40)}"`;
    // slots.json, notes and screens key on a view's id.
    if (!isSafeKey(id) || seen.has(id)) {
      restoredAround("stage-controller", `${what}'s id`, id, seen.has(id) ? "listed twice; the second left out" : "not allowed; the view left out");
      return [];
    }
    if (idNumberTooLarge("view", id)) {
      restoredAround("stage-controller", `${what}'s id`, id, `numbered past ${MAX_ID_NUMBER}, which Add view cannot count on from; the view left out`);
      return [];
    }
    const said = (field: string, value: unknown, _problem: string, outcome: string): void => restoredAround("stage-controller", `${what}'s ${field}`, value, outcome);
    const v = checkViewFields(entry, said);
    if (!v) return [];
    seen.add(id);
    v.name = restoredName("stage-controller", `${what}'s name`, v.name, id);
    return [v];
  });
});

/** One field of a view that a save would not take: its name, the value, what is wrong with it, and what a restore does with it. */
export type ViewFieldProblem = (field: string, value: unknown, problem: string, outcome: string) => void;

/**
 * A view's fields held to what PATCH /api/views/:id checks of each, through the
 * same predicates: a kind the app has (isDisplayKind), a layout of the layout
 * shape, `slotsLayout` an object or null, the slot board, the ServiceCue layout
 * and NDI source text or null, the two flags booleans, the calendar lists
 * `{ id, name }` lists, the surface display or console.
 *
 * The one check a restore and an import share. Each field that fails is told to
 * `bad`, and the view comes back cleaned the way a restore cleans it (the field
 * dropped back to its default, an NDI source fitted), or null when no screen
 * can use it at all (a kind this app does not have). A restore keeps what comes
 * back; an import refuses the file on the first `bad`. The id and the name are
 * the caller's: a restore keeps them, an import mints the one and fits the other.
 */
export function checkViewFields(raw: Record<string, unknown>, bad: ViewFieldProblem): Record<string, unknown> | null {
  if (!isDisplayKind(raw.kind)) {
    bad("kind", raw.kind, "is not a kind this app has", "not a kind this app has; the view left out");
    return null;
  }
  const v = { ...raw };
  const drop = (k: string, problem: string, outcome = "dropped back to its default"): void => {
    bad(k, v[k], problem, outcome);
    delete v[k];
  };
  if (v.layout !== undefined && v.layout !== null && !isLayoutShape(v.layout)) drop("layout", "is a layout the renderer cannot draw", "not a layout; dropped, so the view starts empty");
  if (v.slotsLayout !== undefined && !isSlotsLayoutValue(v.slotsLayout)) drop("slotsLayout", "must be an object or null");
  for (const k of ["boardId", "serviceCueLayoutId", "ndiSource"]) {
    if (v[k] !== undefined && v[k] !== null && typeof v[k] !== "string") drop(k, "must be text or null");
  }
  if (typeof v.ndiSource === "string" && !isOneLine(v.ndiSource, MAX_NDI_SOURCE)) {
    const held = v.ndiSource;
    v.ndiSource = fitOneLine(held, MAX_NDI_SOURCE) || null;
    bad("NDI source", held, `must be one line of at most ${MAX_NDI_SOURCE} characters`, `not one line of at most ${MAX_NDI_SOURCE} characters; restored as ${JSON.stringify(v.ndiSource)}`);
  }
  if (typeof v.boardId === "string" && !isSafeKey(v.boardId)) drop("boardId", "is not an allowed board id", "not an allowed board id; dropped, so the view shows no board");
  for (const k of ["hideChrome", "showInSidebar"]) if (v[k] !== undefined && typeof v[k] !== "boolean") drop(k, "must be true or false");
  for (const k of ["calendarSources", "calendarTags"]) if (v[k] !== undefined && !isSelectionList(v[k])) drop(k, "must be a list of { id, name }");
  if (v.surface !== undefined && v.surface !== "display" && v.surface !== "console") drop("surface", "must be display or console");
  return v;
}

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
