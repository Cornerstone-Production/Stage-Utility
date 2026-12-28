// history-milestones-store.ts — the dates worth marking on the Trends chart.
//
// "Moved to two services", "new building", "Kickoff 2026". A trend line without
// them says attendance jumped 300 one week in March and offers no reason; the
// reason is the only part anybody wants.
//
// Operator config, so "config": somebody typed these, one at a time, and losing
// them to a reinstall is losing their work. Being config is also what puts them
// in every backup — the snapshot allowlist is derived from this classification.
//
// GLOBAL, not per-browser, for the same reason the saved colours are: the same
// person adds one from the booth laptop and reads the chart from the tablet by
// the desk, and a list that existed on only one of them would read as having
// lost the entry.
//
// The Trends chart draws these ALONGSIDE automatic marks it derives itself,
// where a plan's series title changes between consecutive recordings of one
// type — see renderer/settings/sections/history-trends/trends.ts. Those are not
// stored: they are a fact about the recordings, re-derived on every read, and
// writing them down would leave them behind when a recording is corrected.

import { createHash, randomUUID } from "node:crypto";

import { DataStore } from "./data-store.js";
import { asArray, checked, NOT_SHOWN, restoredAround, restoredEntry } from "./restore-check.js";
import { withoutCredentials } from "./video/redact-url.js";
import { isWireId } from "./field-rules.js";
import { fitOneLine, isOneLine, isRecord, UNSAFE_TEXT } from "../types/is-record.js";
import { isCalendarDate } from "./calendar-date.js";
import { MAX_LABEL_LENGTH } from "./history-milestone-limits.js";
import { errorMessage } from "./errors.js";
import { scrub, scrubCause } from "./scrub.js";
import { WriteQueue } from "./write-queue.js";

/** One dated mark under the Trends chart. */
export interface HistoryMilestone {
  id: string;
  /** Local calendar date, `YYYY-MM-DD`. A milestone is a DAY, not an instant —
   *  "we moved to two services" did not happen at 14:32. */
  date: string;
  label: string;
  /** Limits the mark to one service type's series. Null = every type. */
  serviceTypeId: string | null;
}

/** A label as a line shows it: text without the user and password an address in it
 *  may carry, anything else not shown. */
const shownText = (v: unknown): unknown => (typeof v === "string" ? withoutCredentials(v) : NOT_SHOWN);

/**
 * A restored file, restored around rather than refused: a row's label that is not one
 * line (milestoneProblem's rule) is read as one, and an id `save` would not mint is
 * dropped for the reader to derive one, each on a [config-snapshot] line. A row the
 * reader cannot draw (no date, a blank label) stays in the file for it to skip, and
 * is named. Only a file that is not a list is refused. The service type is not
 * checked against the recorded history, which a restore onto another box does not
 * carry.
 */
const restoreCheck = checked((raw) =>
  asArray(raw, "the milestones").map((entry, i) => {
    if (!isRecord(entry)) return entry;
    const row = fitMilestone(entry, `milestone ${i + 1}`);
    const problem = milestoneProblem(row, null);
    if (problem) restoredAround("history", `milestone ${i + 1}`, shownText(entry.label), `${problem}; kept as it is, for the reader to skip`);
    return row;
  }),
);

/**
 * `row` with what a save would refuse for its label or id made to fit, never refused:
 * a label becomes one line (line breaks and the like a space), an id that is not a
 * wire id is dropped. Said on a [config-snapshot] line, as a restore says it.
 */
function fitMilestone(row: Record<string, unknown>, who: string): Record<string, unknown> {
  let out = row;
  if (typeof row.label === "string" && row.label.trim() !== "" && !isOneLine(row.label.trim(), row.label.trim().length)) {
    const label = fitOneLine(row.label, MAX_LABEL_LENGTH) || row.label;
    restoredAround("history", `${who}'s label`, withoutCredentials(row.label), `not one line; kept as "${withoutCredentials(label)}"`);
    out = { ...out, label };
  }
  if (row.id !== undefined && row.id !== "" && !isWireId(row.id)) {
    // Shown only when it is text an operator could have typed; anything else is named, never shown.
    if (typeof row.id === "string") restoredAround("history", `${who}'s id`, withoutCredentials(row.id), "not an id this app mints; dropped, so the reader derives one");
    else restoredEntry("history", `${who}'s id`, "not an id this app mints; dropped, so the reader derives one");
    const { id: _dropped, ...rest } = out;
    out = rest;
  }
  return out;
}

/**
 * `unknown[]`, not `HistoryMilestone[]`: what goes to disk is every milestone
 * this module understands PLUS every row it does not, carried verbatim. The
 * reading side (`partitionMilestones`) is what narrows it, and it is the only
 * thing that may.
 */
const store = new DataStore<unknown[]>("history-milestones.json", [], "config", { restoreCheck });

export { MAX_LABEL_LENGTH };

/**
 * Why a milestone cannot be saved, or null: a calendar date, a label that is
 * not blank and at most MAX_LABEL_LENGTH, and — when `knownTypeIds` is given —
 * a service type with recorded history. What `save` refuses, and what a restore
 * refuses a row for.
 */
function milestoneProblem(
  input: { id?: unknown; date?: unknown; label?: unknown; serviceTypeId?: unknown },
  knownTypeIds: readonly string[] | null,
): string | null {
  if (!isCalendarDate(input.date)) return `"${String(input.date)}" is not a date (YYYY-MM-DD)`;
  const label = String(input.label ?? "").trim();
  if (!label) return "a milestone needs a label";
  if (label.length > MAX_LABEL_LENGTH) {
    return `a milestone label is at most ${MAX_LABEL_LENGTH} characters (this one is ${label.length})`;
  }
  if (!isOneLine(label, MAX_LABEL_LENGTH)) return "a milestone label is one line, with no line break or control character";
  if (input.id && !isWireId(input.id)) return "a milestone id is 1 to 64 letters, digits, - or _";
  const serviceTypeId = typeof input.serviceTypeId === "string" && input.serviceTypeId ? input.serviceTypeId : null;
  if (serviceTypeId && knownTypeIds && !knownTypeIds.includes(serviceTypeId)) {
    return `no service type "${serviceTypeId}" has a recorded service to mark`;
  }
  return null;
}

/**
 * The entries that can be drawn, and the labels of the ones that cannot.
 *
 * Pure and exported so the rule is testable without a store or a disk. A bad
 * date is SKIPPED rather than dropped from the file: the operator's entry stays
 * where they put it, and they get a log line naming it instead of an entry that
 * silently disappeared. Nothing here deletes anybody's row.
 */
export function partitionMilestones(raw: unknown): {
  valid: HistoryMilestone[];
  /** The labels of the rows that cannot be drawn — for the log line. */
  skipped: string[];
  /** Those rows, VERBATIM. Carried back onto every write, so a row the operator
   *  put in the file is still there after an unrelated save. */
  skippedRows: unknown[];
} {
  const valid: HistoryMilestone[] = [];
  const skipped: string[] = [];
  const skippedRows: unknown[] = [];
  if (!Array.isArray(raw)) return { valid, skipped, skippedRows };
  const seen = new Map<string, number>();
  for (const row of raw) {
    if (!row || typeof row !== "object") {
      // Named, not merely kept. A row that is a string or a null is skipped for
      // the same reason a bad date is, and an operator looking for a mark that
      // never appeared needs a line about it just as much — it was kept in the
      // file and mentioned nowhere.
      // Never its content: a row that is not an object has no label to quote.
      skipped.push("");
      skippedRows.push(row);
      continue;
    }
    const r = row as Partial<HistoryMilestone>;
    const label = typeof r.label === "string" ? r.label : "";
    if (!isCalendarDate(r.date)) {
      skipped.push(label);
      skippedRows.push(row);
      continue;
    }
    valid.push({
      id: isWireId(r.id) ? r.id : idFor(r, seen),
      date: r.date,
      // One line, as a save holds it: a row from before that rule is drawn read as one.
      // Only a label that breaks it: fitting also folds runs of spaces, which a save keeps.
      label: UNSAFE_TEXT.test(label) ? fitOneLine(label, label.length) : label,
      serviceTypeId: typeof r.serviceTypeId === "string" && r.serviceTypeId ? r.serviceTypeId : null,
    });
  }
  return { valid, skipped, skippedRows };
}

/**
 * The id for a row stored without one (a hand edit, an old file): the same on
 * every read, so a page holding the list from before a restart can still
 * delete it. Derived rather than written back: the file stays as the operator
 * left it until they change the list. `seen` tells identical rows apart.
 */
function idFor(row: Partial<HistoryMilestone>, seen: Map<string, number>): string {
  const content = JSON.stringify([row.date, row.label ?? null, row.serviceTypeId ?? null]);
  const n = seen.get(content) ?? 0;
  seen.set(content, n + 1);
  return `row-${createHash("sha256").update(`${content}#${n}`).digest("hex").slice(0, 16)}`;
}

/** Log each entry skipped on the way in. `scrub` because the label is operator
 *  input and `/log` is one record per line — a newline in it would forge one. */
function reportSkipped(skipped: string[]): void {
  for (const label of skipped) {
    // A row with no label (a null, a number, or an entry without one) has none to quote.
    if (!label) {
      console.log("[history] a milestone entry with no label has no valid date, skipped");
      continue;
    }
    // Without the user and password an address in it may carry.
    console.log(`[history] milestone "${scrub(withoutCredentials(label))}" has no valid date, skipped`);
  }
}

/** Newest first — a chart is read from the recent end, and so is this list. */
function byDateDesc(a: HistoryMilestone, b: HistoryMilestone): number {
  return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
}

let cache: HistoryMilestone[] = [];
/**
 * The rows on disk this module could not read, kept verbatim and written back
 * out beside the ones it could.
 *
 * The comment on `partitionMilestones` says a bad row is "SKIPPED rather than
 * dropped from the file", and it was not: the next write persisted `cache`,
 * which never held it, so adding one good milestone silently deleted the
 * operator's unreadable one and the log line naming it stopped appearing.
 * Deleting an operator's data to tidy something up is not a thing this repo
 * does — the row stays where they put it, and a hand edit or a restore can
 * still fix it. It is still skipped on the way back IN, so it never draws.
 */
let unreadable: unknown[] = [];

const writes = new WriteQueue();

/**
 * Change the list, one change at a time, and serve the new list only once it
 * is on disk, with everything this module does not understand untouched. A
 * list changed before a save that failed read as saved until the next restart
 * dropped it. `change` answers null to change nothing.
 */
function commit<R extends HistoryMilestone[] | null>(change: (current: HistoryMilestone[]) => R): Promise<R> {
  return writes.enqueue(async () => {
    const next = change(cache);
    if (next === null) return next;
    try {
      await store.save([...next, ...unreadable]);
    } catch (err) {
      console.error(`[history] milestones could not be saved, so the change was not kept: ${scrubCause(errorMessage(err))}`);
      throw err;
    }
    cache = next;
    return next;
  });
}

export const historyMilestonesStore = {
  async init(): Promise<void> {
    const { valid, skipped, skippedRows } = partitionMilestones(await store.load());
    reportSkipped(skipped);
    cache = valid.sort(byDateDesc);
    unreadable = skippedRows;
  },

  all(): HistoryMilestone[] {
    return cache;
  },

  /**
   * Add one, or replace the one with the same id.
   *
   * THROWS on a date that is not a calendar date rather than storing it and
   * logging on the way back out — a milestone the operator cannot see is worse
   * than a form that refuses. The log line above is for a file that already
   * contains one: a hand edit, or a restored backup from a version that was
   * less careful.
   */
  async save(
    input: Omit<HistoryMilestone, "id"> & { id?: string },
    /** Every service type the history knows, or null to accept any. A mark
     *  scoped to a type that does not exist draws on nothing and is silently
     *  invisible, which is the failure the caller is refused for. */
    knownTypeIds: readonly string[] | null = null,
  ): Promise<HistoryMilestone[]> {
    const problem = milestoneProblem(input, knownTypeIds);
    if (problem) throw new Error(problem);
    const label = String(input.label ?? "").trim();
    const serviceTypeId = input.serviceTypeId || null;
    const entry: HistoryMilestone = {
      id: input.id || randomUUID(),
      date: input.date,
      label,
      serviceTypeId,
    };
    return commit((current) => [...current.filter((m) => m.id !== entry.id), entry].sort(byDateDesc));
  },

  /**
   * Forget one, or `null` when there was no such id. Awaited, like every write
   * of the operator's own work: a save that silently failed would read as saved
   * until the next restart.
   *
   * The null is what lets the route answer 404 rather than 200 for a deletion
   * that did not happen.
   */
  async remove(id: string): Promise<HistoryMilestone[] | null> {
    return commit((current) => {
      const next = current.filter((m) => m.id !== id);
      return next.length === current.length ? null : next;
    });
  },
};
