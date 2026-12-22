// Persists View definitions (content, decoupled from physical screens).
//
// Storage shape:  View[]  in views.json
//
// Slot data lives in slots.json, keyed by board.

import type { View } from "../types/stage.js";
import { isSelectionList } from "../types/calendar.js";
import { isDisplayKind, isLayoutRev, isLayoutShape, isSlotsLayoutValue, layoutRevOf, MAX_NDI_SOURCE } from "../types/views.js";
import { DataStore, type KeepAside } from "./data-store.js";
import { fitOneLine, isOneLine, isRecord } from "../types/is-record.js";
import { scrub } from "./scrub.js";
import { asArray, checked, fitRestoredName, restoredAround, type RestoreSay } from "./restore-check.js";
import { adoptLegacyViewFields } from "./servicecue-legacy-names.js";
import { isSafeKey } from "./safe-key.js";
import { idNumberTooLarge, MAX_ID_NUMBER } from "./id-allocator.js";

/**
 * A restored views.json, read through the legacy-field adoption a load applies,
 * each view's fields held to checkViewFields and its id to the rules in
 * restoreViews. No id twice. What fails is cleaned or left out, never refused,
 * each on one [config-snapshot] line, and the views left out named in one
 * sentence in the restore's reply (past five, the rest counted).
 */
const restoreCheck = checked((raw, leaveOut) =>
  restoreViews(raw, (what, value, outcome) => restoredAround("stage-controller", what, value, outcome), leaveOut),
);

/**
 * What a restore makes of `raw` as views.json: the views to write, each change
 * told to `say` (which view, the value, what is done with it) and the views left
 * out whole told to `leaveOut` once, in one sentence for the operator. The one
 * verdict a restore writes by and a backup reports by (config-snapshot's
 * buildNow), so the two cannot disagree. Synchronous, and changes nothing it is given. Throws only
 * when `raw` is not a list, which refuses a restore.
 */
export function restoreViews(raw: unknown, say: RestoreSay, leaveOut: (sentence: string) => void): unknown[] {
  const views = adoptLegacyViewFields(asArray(raw, "the views"));
  // An entry that is not a view is restored as it is and kept aside by the
  // store (isViewEntry), as a load of the same file keeps it: one never refuses
  // a whole backup.
  views.forEach((v, i) => {
    if (!isViewEntry(v)) say(`views.json entry ${i + 1}`, v, "kept as it is; it is not a view, and nothing reads it");
  });
  // Every other field a save would refuse is restored as a load reads it: a
  // field the reader cannot use is dropped back to its default, and an entry no
  // screen can use (an id that is not allowed, or twice, or a kind this app
  // does not have) is left out. Nothing here refuses the backup.
  const seen = new Set<string>();
  const leftViews: LeftOutView[] = [];
  const kept = views.flatMap((raw) => {
    if (!isViewEntry(raw)) return [raw];
    const entry = raw as Record<string, unknown>;
    const id = entry.id as string;
    const named = typeof entry.name === "string" && entry.name ? entry.name.slice(0, 40) : "";
    const what = named ? `view "${named}" (${id.slice(0, 40)})` : `view "${id.slice(0, 40)}"`;
    const left = (why: string): [] => {
      leftViews.push({ name: named || id.slice(0, 40), why });
      return [];
    };
    // slots.json, notes and screens key on a view's id.
    if (!isSafeKey(id) || seen.has(id)) {
      const twice = seen.has(id);
      say(`${what}'s id`, id, twice ? "listed twice; the second left out" : "not allowed; the view left out");
      return left(twice ? "another view in the backup has the same id" : "its id is not one this version allows");
    }
    if (idNumberTooLarge("view", id)) {
      say(`${what}'s id`, id, `numbered past ${MAX_ID_NUMBER}, which Add view cannot count on from; the view left out`);
      return left(`its id is numbered past ${MAX_ID_NUMBER}`);
    }
    const v = checkViewFields(entry, (field, value, _problem, outcome) => say(`${what}'s ${field}`, value, outcome));
    if (!v) return left(isDisplayKind(entry.kind) ? "no screen can use it" : UNKNOWN_KIND);
    seen.add(id);
    v.name = fitRestoredName(say, `${what}'s name`, v.name, id);
    return [v];
  });
  if (leftViews.length > 0) leaveOut(leftOutSentence(leftViews));
  return kept;
}

/** A view a restore left out whole: its name (or id) and why, in words. */
type LeftOutView = { name: string; why: string };

const UNKNOWN_KIND = "this version does not know its kind";
/** Views named in the sentence; the rest are counted. */
const NAMED_LEFT_OUT = 5;

/**
 * Every view a restore left out, as ONE sentence for the operator: a toast
 * holding a sentence per view was an unreadable block. One view keeps its own
 * reason; several are named (the first five, then a count) under the reason
 * they share when every one is a kind this version does not know, and under
 * "cannot use" when the reasons differ or are another (an id twice, an id not
 * allowed, an id numbered too high, a kind no screen can use), which stays true
 * of each.
 */
function leftOutSentence(left: readonly LeftOutView[]): string {
  if (left.length === 1) return `Left out view "${left[0].name}": ${left[0].why}. It is still in the backup file.`;
  const names = left.slice(0, NAMED_LEFT_OUT).map((v) => `"${v.name}"`).join(", ");
  const more = left.length > NAMED_LEFT_OUT ? ` and ${left.length - NAMED_LEFT_OUT} more` : "";
  const why = left.every((v) => v.why === UNKNOWN_KIND) ? "does not know" : "cannot use";
  return `Left out ${left.length} views this version ${why}: ${names}${more}. They are still in the backup file.`;
}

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
  // Fitted, not dropped: an unset revision is what marks Home as never edited,
  // and dropping one would hand an operator's Home back to the default cards.
  if (v.layoutRev != null && !isLayoutRev(v.layoutRev)) {
    const held = v.layoutRev;
    v.layoutRev = layoutRevOf(held);
    bad("layoutRev", held, "must be a whole number of at least 0", `not a whole number of at least 0; restored as ${v.layoutRev}`);
  }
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

/**
 * Each view's layoutRev as the number layoutRevOf reads it ("3" is 3, else 0),
 * on load, so every reader (state, a save, an export) sees a number from the
 * first read after an upgrade, and the next save writes it so. An older build
 * could leave text there, which an import now refuses whole. Fitted, never
 * dropped: an unset revision is what marks Home as never edited, and stays
 * unset. A list with nothing to fit comes back as the same array.
 */
function fitStoredLayoutRevs(views: View[]): View[] {
  const off = views.filter((v) => v.layoutRev != null && !isLayoutRev(v.layoutRev));
  if (off.length === 0) return views;
  const fits = off.map((v) => `${JSON.stringify(v.name)} ${JSON.stringify(v.layoutRev)} as ${layoutRevOf(v.layoutRev)}`).join(", ");
  console.warn(`[stage-controller] views.json holds a layoutRev that is not a whole number on ${scrub(off.length)} views, read as a number (${scrub(fits, 500)}); written so on the next save`);
  return views.map((v) => (off.includes(v) ? { ...v, layoutRev: layoutRevOf(v.layoutRev) } : v));
}

export const viewsStore = new DataStore<View[]>("views.json", [], "config", {
  restoreCheck,
  keep,
  // A view saved before ServiceCue was renamed names its layout with the old
  // field; it is read as the new one and written as the new one on the next save.
  normalize: (views) => fitStoredLayoutRevs(adoptLegacyViewFields(views)),
});
