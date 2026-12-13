// servicecue-layout-shape.ts — what a stored ServiceCue layout may hold.
//
// One table, keyed by every field of ServiceCueLayout, so a field added to the type does
// not compile until it is given a check here. The save route refuses a layout that fails
// it and drops a field the table does not name; the store's reader skips a stored one that
// fails it, so a single bad entry can never stop every read and save of the list.

import type { ServiceCueLayout } from "../types/stage.js";
import { isRecord } from "../types/is-record.js";
import { scrub } from "./scrub.js";

/** At most this many layouts in one save. */
export const MAX_LAYOUTS = 200;
/** At most this many characters in a layout's id, name, slug or any role or category name. */
export const MAX_LAYOUT_TEXT = 200;
/** At most this many columns in a layout. */
export const MAX_LAYOUT_COLUMNS = 200;

type Check = (v: unknown) => boolean;

const text: Check = (v) => typeof v === "string" && v.length <= MAX_LAYOUT_TEXT;
const textOrNull: Check = (v) => v === null || text(v);
const textList: Check = (v) => Array.isArray(v) && v.length <= MAX_LAYOUT_COLUMNS && v.every(text);
const flag: Check = (v) => typeof v === "boolean";
const ROW_COLORS: readonly unknown[] = ["pco", "category", "none"];

/** Sorted, one field to a line. */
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

const FIELDS = new Map<string, Check>(Object.entries(FIELD_CHECKS));
/** The field `rowColor` shipped as; migrateLayouts renames it, and the reader still takes it. */
const LEGACY_ROW_COLOR = "rowColour";

/**
 * Why `raw` cannot be read as a layout, or null when it can, naming it as `which`: a known field
 * of the wrong type or size. A field the table does not name is not a problem: a layout
 * saved by another build can carry one, and every reader and save drops it (knownFields).
 */
export function layoutProblem(raw: unknown, which: string): string | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") return `${which} needs an id and a name.`;
  for (const [key, value] of Object.entries(raw)) {
    const check = FIELDS.get(key) ?? (key === LEGACY_ROW_COLOR ? FIELD_CHECKS.rowColor : undefined);
    if (check && value !== undefined && !check(value)) return `${which}'s ${key} is not valid.`;
  }
  return null;
}

/** Why a save's list is refused, or null: a list of at most MAX_LAYOUTS layouts, each passing layoutProblem. */
export function layoutsRefusal(raw: unknown): string | null {
  if (!Array.isArray(raw)) return "body.layouts (array) required";
  if (raw.length > MAX_LAYOUTS) return `At most ${MAX_LAYOUTS} layouts.`;
  for (const [i, l] of raw.entries()) {
    const problem = layoutProblem(l, `Layout ${i + 1}`);
    if (problem) return problem;
  }
  return null;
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
