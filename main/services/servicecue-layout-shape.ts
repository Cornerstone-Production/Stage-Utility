// servicecue-layout-shape.ts — what a stored ServiceCue layout may hold.
//
// One table, keyed by every field of ServiceCueLayout, so a field added to the type does
// not compile until it is given a check here. Two kinds of rule:
//
//   - its SHAPE (the type of each field): the save route refuses a layout that breaks it,
//     and the store's reader skips a stored one that does, so one bad entry can never stop
//     every read and save of the list;
//   - its SIZE (how long a text or list may be): checked on a save, only on a value the save
//     changes, and fitted on an import (fitLayoutsImport). A layout stored by an older build
//     over a size still reads, publishes and saves back as it is.
//
// A field the table does not name is dropped by every save, and said (withKnownFields).

import type { ServiceCueLayout } from "../types/stage.js";
import { isRecord } from "../types/is-record.js";
import { sameJson } from "./canonical-json.js";
import { MAX_LAYOUT_TEXT, type Reserved } from "./servicecue-slug.js";
import { scrub } from "./scrub.js";

/** At most this many layouts in a save that adds to the list. */
export const MAX_LAYOUTS = 200;
/** At most this many characters in a layout's id, name or slug (kept beside the slugs, in the public bundle). */
export { MAX_LAYOUT_TEXT };
/** At most this many characters in a role id or category name a layout names. Past any
 *  Planning Center category name, since those are matched whole and never cut. */
export const MAX_LAYOUT_COLUMN_TEXT = 500;
/** At most this many columns in a layout. */
export const MAX_LAYOUT_COLUMNS = 200;

type Check = (v: unknown) => boolean;

const text: Check = (v) => typeof v === "string";
const textOrNull: Check = (v) => v === null || text(v);
const textList: Check = (v) => Array.isArray(v) && v.every(text);
const flag: Check = (v) => typeof v === "boolean";
const ROW_COLORS: readonly unknown[] = ["pco", "category", "none"];

/** The shape of each field. Sorted, one field to a line. */
const FIELD_CHECKS = {
  accentDepartment: textOrNull,
  accentRole: textOrNull,
  autoNamed: flag,
  columnRoles: textList,
  columns: textList,
  id: (v) => text(v) && v !== "",
  name: text,
  order: (v) => typeof v === "number" && Number.isFinite(v),
  rowColor: (v) => ROW_COLORS.includes(v),
  showArrangement: flag,
  showBpm: flag,
  showClock: flag,
  showItemNotes: flag,
  showKey: flag,
  showLength: flag,
  showMaxSpl: flag,
  showMeter: flag,
  showTotalTime: flag,
  slug: text,
} satisfies Record<keyof ServiceCueLayout, Check>;

const within = (max: number): Check => (v) => typeof v !== "string" || v.length <= max;

/** The size of each text field that has one, checked only on a value a save changes. Sorted. */
const SIZE_CHECKS: Partial<Record<keyof ServiceCueLayout, Check>> = {
  accentDepartment: within(MAX_LAYOUT_COLUMN_TEXT),
  accentRole: within(MAX_LAYOUT_COLUMN_TEXT),
  id: within(MAX_LAYOUT_TEXT),
  name: within(MAX_LAYOUT_TEXT),
  slug: within(MAX_LAYOUT_TEXT),
};

const FIELDS = new Map<string, Check>(Object.entries(FIELD_CHECKS));
/** The list fields, sized item by item: a column the stored list already holds is not checked. */
const LIST_FIELDS = ["columnRoles", "columns"] as const;

/** The field `rowColor` shipped as; migrateLayouts renames it, and the reader still takes it. */
const LEGACY_ROW_COLOR = "rowColour";

/**
 * Why `raw` cannot be read as a layout, or null when it can, naming it as `which`: no text
 * id and name, or a known field of the wrong type. A field the table does not name is not a
 * problem: a layout saved by another build can carry one, and every save drops it.
 */
export function layoutProblem(raw: unknown, which: string): string | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") return `${which} needs an id and a name.`;
  for (const [key, value] of Object.entries(raw)) {
    const check = FIELDS.get(key) ?? (key === LEGACY_ROW_COLOR ? FIELD_CHECKS.rowColor : undefined);
    if (check && value !== undefined && !check(value)) return `${which}'s ${key} is not valid.`;
  }
  return null;
}

/** Why a save's list is refused for its shape, or null: a list, each entry passing layoutProblem. */
export function layoutsRefusal(raw: unknown): string | null {
  if (!Array.isArray(raw)) return "body.layouts (array) required";
  for (const [i, l] of raw.entries()) {
    const problem = layoutProblem(l, `Layout ${i + 1}`);
    if (problem) return problem;
  }
  return null;
}

/**
 * Why a save of `incoming` (already passing layoutsRefusal) is refused for a size, or null.
 * A value the stored layout of the same id already has is not checked, so what an older
 * build stored saves back as it is; and the count only when the save makes the list longer.
 */
export function layoutsSizeRefusal(incoming: readonly ServiceCueLayout[], stored: readonly ServiceCueLayout[]): string | null {
  if (incoming.length > MAX_LAYOUTS && incoming.length > stored.length) return `At most ${MAX_LAYOUTS} layouts.`;
  const before = new Map(stored.map((l) => [l.id, l as unknown as Record<string, unknown>]));
  for (const [i, l] of incoming.entries()) {
    const prev = before.get(l.id);
    for (const [key, fits] of Object.entries(SIZE_CHECKS)) {
      const value = (l as unknown as Record<string, unknown>)[key];
      if (value === undefined || fits(value)) continue;
      if (key === "id" ? prev !== undefined : prev !== undefined && sameJson(value, prev[key])) continue;
      return `Layout ${i + 1}'s ${key} is too long.`;
    }
    for (const key of LIST_FIELDS) {
      const value = l[key];
      if (!Array.isArray(value)) continue;
      const had = prev && Array.isArray(prev[key]) ? (prev[key] as unknown[]) : [];
      if (value.length > MAX_LAYOUT_COLUMNS && value.length > had.length) return `Layout ${i + 1} has more than ${MAX_LAYOUT_COLUMNS} ${key}.`;
      if (value.some((c) => c.length > MAX_LAYOUT_COLUMN_TEXT && !had.includes(c))) return `Layout ${i + 1}'s ${key} has one longer than ${MAX_LAYOUT_COLUMN_TEXT} characters.`;
    }
  }
  return null;
}

/** What an import changed of one layout to fit the limits, or why it left it out. */
export interface ImportCut {
  id: string;
  name: string;
  /** Left out, rather than cut to fit. */
  dropped: boolean;
  what: string;
}

/**
 * An import's layouts held to the limits a save is held to (layoutsSizeRefusal), for a file
 * that is never refused whole. Left out: a layout past `room` (what the list has left of
 * MAX_LAYOUTS), or whose id is past its limit (views name it by that, so it is not cut). Cut
 * to fit: a name past its limit is shortened; any other text past its limit goes (a slug is
 * given again from the name, an accent is none); a column past its limit goes, and the list
 * is cut to MAX_LAYOUT_COLUMNS. A role id or category is matched whole, so is never shortened.
 * Every change is in `cut`, for the import's report and its log line.
 */
export function fitLayoutsImport(incoming: readonly ServiceCueLayout[], room: number): { layouts: ServiceCueLayout[]; cut: ImportCut[] } {
  const layouts: ServiceCueLayout[] = [];
  const cut: ImportCut[] = [];
  for (const l of incoming) {
    const which = { id: l.id, name: l.name.slice(0, 60) };
    if (!SIZE_CHECKS.id?.(l.id)) {
      cut.push({ ...which, dropped: true, what: `its id is longer than ${MAX_LAYOUT_TEXT} characters` });
      continue;
    }
    if (layouts.length >= room) {
      cut.push({ ...which, dropped: true, what: `the list holds at most ${MAX_LAYOUTS} layouts` });
      continue;
    }
    const out = { ...l } as unknown as Record<string, unknown>;
    const fitted: string[] = [];
    for (const [key, fits] of Object.entries(SIZE_CHECKS)) {
      const value = out[key];
      if (value === undefined || fits(value)) continue;
      if (key === "name") out.name = (value as string).slice(0, MAX_LAYOUT_TEXT).replace(/[\uD800-\uDBFF]$/, "");
      else delete out[key];
      fitted.push(key);
    }
    for (const key of LIST_FIELDS) {
      const value = l[key];
      if (!Array.isArray(value)) continue;
      const kept = value.filter((c) => c.length <= MAX_LAYOUT_COLUMN_TEXT).slice(0, MAX_LAYOUT_COLUMNS);
      if (kept.length === value.length) continue;
      out[key] = kept;
      fitted.push(key);
    }
    if (fitted.length) cut.push({ ...which, dropped: false, what: `${fitted.join(", ")} cut to fit` });
    layouts.push(out as unknown as ServiceCueLayout);
  }
  return { layouts, cut };
}

/** The fields of a readable layout that the type names, in the order it has them, `rowColour` carried as `rowColor`; anything else is dropped. */
export function knownFields(raw: Record<string, unknown>): ServiceCueLayout {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) if (FIELDS.has(key) && value !== undefined) out[key] = value;
  if (out.rowColor === undefined && raw[LEGACY_ROW_COLOR] !== undefined) out.rowColor = raw[LEGACY_ROW_COLOR];
  return out as unknown as ServiceCueLayout;
}

/** The field names `raw` holds that a layout does not have. */
export function unknownFields(raw: Record<string, unknown>): string[] {
  return Object.keys(raw).filter((k) => !FIELDS.has(k) && k !== LEGACY_ROW_COLOR);
}

/**
 * A stored list split into the layouts that can be read and the entries that cannot, with
 * why. An unreadable entry is not the operator's to lose: the store writes it back
 * untouched with every save, and only the reader leaves it out.
 */
export function splitStored(list: readonly unknown[]): { readable: Record<string, unknown>[]; unreadable: unknown[]; problems: string[] } {
  const readable: Record<string, unknown>[] = [];
  const unreadable: unknown[] = [];
  const problems: string[] = [];
  list.forEach((entry, i) => {
    // Named by id rather than place, so the once-per-outage line is not news again each time a layout is added ahead of it.
    const id = isRecord(entry) && typeof entry.id === "string" ? `"${entry.id.slice(0, MAX_LAYOUT_TEXT)}"` : `${i + 1}`;
    const problem = layoutProblem(entry, `Stored layout ${id}`);
    if (problem) {
      unreadable.push(entry);
      problems.push(problem);
    } else readable.push(entry as Record<string, unknown>);
  });
  return { readable, unreadable, problems };
}

/** The ids, names and well-formed addresses the unreadable entries still hold (Reserved). */
export function reservedBy(unreadable: readonly unknown[]): Reserved {
  const text = (key: string) => unreadable.flatMap((e) => (isRecord(e) && typeof e[key] === "string" ? [e[key]] : []));
  return { ids: text("id"), names: text("name"), slugs: text("slug").filter((slug) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) };
}

/** The names of dropped fields a log line shows, and how many characters of each. */
const DROPPED_SHOWN = 10;
const DROPPED_NAME_MAX = 40;

/**
 * Layouts on their way into the store, each cut to the fields a layout has (knownFields).
 * A field dropped is said on one `[servicecue]` line naming them, for `what` ("a layout
 * save", "a view import"): a layout from another build can carry one, and refusing it would
 * stop the operator saving their layouts.
 */
export function withKnownFields(layouts: readonly Record<string, unknown>[], what: string): ServiceCueLayout[] {
  const dropped = [...new Set(layouts.flatMap(unknownFields))];
  if (dropped.length) {
    const shown = dropped.slice(0, DROPPED_SHOWN).map((k) => k.slice(0, DROPPED_NAME_MAX)).join(", ");
    const more = dropped.length > DROPPED_SHOWN ? ` and ${dropped.length - DROPPED_SHOWN} more` : "";
    console.warn(`[servicecue] ${scrub(what)} dropped fields a layout does not have: ${scrub(shown + more)}`);
  }
  return layouts.map(knownFields);
}
