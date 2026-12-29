// history-item-times.ts — an operator's correction of ONE recorded item's start
// and end, kept as an OVERLAY over the raw recording.
//
// The recorder writes what it observed, and `events.csv` keeps the same
// transitions as raw rows that `rebuildTimelineRecord` re-derives the items
// from. So a correction cannot be written INTO an item: the next rebuild would
// throw it away. Store it as itemTimeEdits and apply the overlay on every timeline read or push.
//
// Two things this deliberately does NOT do:
//
//   - Move the neighbours. Shortening an item leaves a gap before the next one,
//     and the table shows the gap. Closing it would invent timings nobody
//     observed for items the operator did not ask about.
//   - Touch the raw rows. `events.csv` and the sample archive are the evidence;
//     an edit is a statement about the summary, and Reset puts the summary back.

import { isRecord } from "../types/is-record.js";
import type { ServiceItemTimeEdit, ServiceTimeline, ServiceTimelineItem } from "../types/stage.js";
import { correctionFits, pairRuns } from "./archive/merge-records.js";
import { broadcast } from "./broadcaster.js";
import { clockOf, zonedDateKey } from "./app-timezone.js";
import { scrub } from "./scrub.js";

/** A run's identity as a map key. JSON rather than a joined string: an itemId is
 *  a Planning Center value, and any separator picked by hand is a separator two
 *  different runs could collide on. (An earlier version used a literal NUL,
 *  which worked and made grep treat this file as binary.) */
function runKey(run: { itemId: string; sequence: number }): string {
  return JSON.stringify([run.itemId, run.sequence]);
}

/** The record's corrections that can be read. An import by an older release, or a hand edit,
 *  can have stored an entry that is not an object, or no list at all: that corrects nothing,
 *  and one of them must not stop every service being listed. It stays in the record. */
function readableEdits(record: ServiceTimeline): ServiceItemTimeEdit[] {
  const edits: unknown = record.itemTimeEdits;
  return Array.isArray(edits) ? edits.filter((e): e is ServiceItemTimeEdit => isRecord(e)) : [];
}

/**
 * How long a run lasted, in whole seconds and never negative (Planning Center's
 * live_start_at can sit a moment ahead of this host's clock), or null when it
 * has no end or a stamp cannot be read. The one length rule: the recorders'
 * close, a rebuild, a window edit and an item-time correction all use it.
 */
export function runLengthSec(startedAt: string, endedAt: string | null): number | null {
  if (endedAt == null) return null;
  const s = Date.parse(startedAt);
  const e = Date.parse(endedAt);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return Math.max(0, Math.round((e - s) / 1000));
}

/** Undo an overlay already applied so feeding an overlaid record back in gives the same result. */
function rawItem(it: ServiceTimelineItem): ServiceTimelineItem {
  if (!it.editedFrom) return it;
  const { editedFrom, ...rest } = it;
  return {
    ...rest,
    startedAt: editedFrom.startedAt,
    endedAt: editedFrom.endedAt,
    actualDurationSec: editedFrom.actualDurationSec,
  };
}

/** The record as the operator should see it: raw items with the corrections on
 *  top. Pure. Recomputes actualDurationSec from the effective stamps so Actual
 *  and overrun follow the edit. An edit naming a run the record no longer has is
 *  not applied, and kept, so the run coming back restores the correction. */
export function overlaidTimeline(record: ServiceTimeline): ServiceTimeline {
  const items = record.items.map(rawItem);
  const edits = readableEdits(record);
  if (edits.length === 0) return { ...record, items };

  // At most ONE correction per run is applied, and it is the LAST.
  //
  // setItemTimes replaces rather than appends, so a well-formed record holds one
  // — but a merge, an import or a hand-edited file can produce two, and applying
  // them in sequence read the already-corrected item as "what was recorded" for
  // the second. `editedFrom` then held the FIRST correction's values, so Reset
  // put back a time that had never happened and the tooltip named it as the
  // recording. Last wins, computed once, against the raw item.
  const byRun = new Map<string, ServiceItemTimeEdit>();
  for (const e of edits) byRun.set(runKey(e), e);

  for (const edit of edits) {
    const i = items.findIndex((x) => x.itemId === edit.itemId && x.sequence === edit.sequence);
    if (i < 0) continue; // no such run now
    if (byRun.get(runKey(edit)) !== edit) continue; // superseded
    const raw = items[i];
    const startedAt = edit.startedAt ?? raw.startedAt;
    // An open or reopened item is on air. Keep its end override and apply it only when the item closes.
    const endedAt = raw.endedAt == null ? null : (edit.endedAt ?? raw.endedAt);
    // An override that restates the recorded value is not an edit, and marking
    // the row "edited" for it would be a lie in the UI.
    if (startedAt === raw.startedAt && endedAt === raw.endedAt) continue;
    items[i] = {
      ...raw,
      startedAt,
      endedAt,
      actualDurationSec: runLengthSec(startedAt, endedAt),
      editedFrom: { startedAt: raw.startedAt, endedAt: raw.endedAt, actualDurationSec: raw.actualDurationSec },
    };
  }
  return { ...record, items };
}

/** Every push of this channel carries the overlay. */
export function broadcastTimeline(record: ServiceTimeline): void {
  broadcast("service-timeline:history", overlaidTimeline(record));
}

/** The result of carrying edits onto a freshly derived item list. */
export interface CarriedItemTimeEdits {
  /** Edits re-keyed onto the runs they belong to, in the new numbering. */
  edits: ServiceItemTimeEdit[];
  /** Edits whose run has no counterpart in the new list. The caller logs these
   *  and decides whether to keep them; nothing here throws them away. */
  orphaned: ServiceItemTimeEdit[];
}

/**
 * Carry edits from `prior` onto items derived fresh, pairing by RUN.
 *
 * Object identity is no help here: a rebuild from `events.csv` constructs new
 * item objects, so a merge's binding (mergeRunsKeepingCorrections) has nothing to bind to. The pairing is
 * the Nth run of an itemId to the Nth run of that itemId — exactly the rule
 * `rebuildTimelineRecord` already uses to carry the recorder's own `counted`
 * observation, and `rebuildSplRecord` to carry `itemType`.
 *
 * Carrying the edits UNCHANGED, as this used to, is silently wrong the moment
 * the rebuilt run list differs from the stored one. A record whose second run
 * of a song was corrected, rebuilt after an earlier item was added, moved that
 * correction onto whichever run inherited sequence 4 — the row read `edited`,
 * the operator's real correction was gone, and nothing was reported because the
 * sequence still matched something.
 *
 * `items` must already carry their FINAL sequence numbers.
 */
export function carryItemTimeEdits(
  prior: ServiceTimeline,
  items: ServiceTimelineItem[],
): CarriedItemTimeEdits {
  const edits = prior.itemTimeEdits ?? [];
  if (edits.length === 0) return { edits: [], orphaned: [] };

  // Keyed on the PRIOR numbering. Last wins, matching overlaidTimeline, so a
  // record that somehow holds two edits for one run carries the same one that
  // was being applied rather than a different one.
  const byRun = new Map<string, ServiceItemTimeEdit>();
  for (const e of edits) byRun.set(runKey(e), e);

  const priorRun = pairRuns(prior.items, items);

  const out: ServiceItemTimeEdit[] = [];
  const carried = new Set<ServiceItemTimeEdit>();
  for (const item of items) {
    const before = priorRun.get(item);
    if (!before) continue; // a run the prior record did not have — nothing to carry
    const edit = byRun.get(runKey({ itemId: item.itemId, sequence: before.sequence }));
    if (!edit) continue;
    carried.add(edit);
    out.push({ ...edit, itemId: item.itemId, sequence: item.sequence });
  }
  // byRun, not `edits`: a duplicate that lost to the last one was superseded, not orphaned.
  return { edits: out, orphaned: [...byRun.values()].filter((e) => !carried.has(e)) };
}

/**
 * Bring a record's corrections back inside its own window.
 *
 * `editServiceWindow` trims the items to the new window — dropping those that
 * start after the end, and pulling back an end that overruns it — but the
 * corrections sat outside that entirely. Trimming an 85-minute recording to 15
 * minutes left a correction saying an item ended at 21:32, so the row read
 * 85 minutes inside a 15-minute service, and the Actual tile with it. The route
 * refuses exactly this when the operator types it (`setItemTimes` validates
 * against the record's own window); a window edit could produce it by the back
 * door.
 *
 * Clamped the way the ITEMS are clamped, not dropped wholesale: an operator who
 * trims a trailing minute meant to trim the item too, and throwing their whole
 * correction away over one second would be its own kind of data loss. A
 * correction whose run is gone, or which cannot survive the clamp as a coherent
 * span, is dropped and returned so the caller can say so.
 *
 * Reads the record's window AFTER the caller has applied the new start/end.
 */
export function clampItemTimeEdits(record: ServiceTimeline): CarriedItemTimeEdits {
  const edits = record.itemTimeEdits ?? [];
  if (edits.length === 0) return { edits: [], orphaned: [] };

  const lo = Date.parse(record.startedAt);
  const hi = record.endedAt ? Date.parse(record.endedAt) : Number.POSITIVE_INFINITY;
  const clamp = (iso: string): string => {
    const t = Date.parse(iso);
    // An unparseable stamp is not evidence about where it belongs, and moving it
    // to a window edge would invent a time. Left for the drop test below.
    if (!Number.isFinite(t)) return iso;
    if (Number.isFinite(lo) && t < lo) return new Date(lo).toISOString();
    if (Number.isFinite(hi) && t > hi) return new Date(hi).toISOString();
    return iso;
  };

  const kept: ServiceItemTimeEdit[] = [];
  const orphaned: ServiceItemTimeEdit[] = [];
  for (const edit of edits) {
    if (!isRecord(edit)) {
      kept.push(edit); // corrects nothing (readableEdits), so the window has nothing to say about it
      continue;
    }
    const item = record.items.find((x) => x.itemId === edit.itemId && x.sequence === edit.sequence);
    if (!item) {
      orphaned.push(edit); // its run was trimmed away with the window
      continue;
    }
    const next: ServiceItemTimeEdit = { ...edit };
    if (next.startedAt != null) next.startedAt = clamp(next.startedAt);
    if (next.endedAt != null) next.endedAt = clamp(next.endedAt);
    // An edit that sets only a start still ends where the item itself ended, so
    // a start the clamp pulled onto or past that end is as collapsed as any.
    if (!correctionFits(item, next)) {
      orphaned.push(edit); // the clamp collapsed it; a zero or negative span is not a correction
      continue;
    }
    kept.push(next);
  }
  return { edits: kept, orphaned };
}

/** Why a merge did not apply a correction. One sentence for every cause, the
 *  same words on History's merge and an archive import's line. */
export const NOT_APPLIED_BECAUSE =
  "the run was gone after the merge, the correction did not fit the run it would land on, or";

/** A correction a merge or an import did not keep, with enough to enter it
 *  again: its run, the item's title, and the times it set, as stored. */
export interface RemovedCorrection {
  run: string;
  item: string;
  startedAt?: string;
  endedAt?: string;
}

/** The removed corrections as the reply carries them. `items` are the runs of
 *  both records, read for each item's title (the item id when none names it). */
export function removedCorrections(
  edits: readonly { itemId: string; sequence: number; startedAt?: unknown; endedAt?: unknown }[],
  items: readonly { itemId: string; title?: unknown }[],
): RemovedCorrection[] {
  return edits.map((e) => {
    const title = items.find((i) => i.itemId === e.itemId)?.title;
    // An itemId that is not text (a record stored as it came) is not shown.
    const id = typeof e.itemId === "string" ? e.itemId : "(content not shown)";
    const out: RemovedCorrection = { run: `${id}#${e.sequence}`, item: typeof title === "string" && title ? title : id };
    if (typeof e.startedAt === "string") out.startedAt = e.startedAt;
    if (typeof e.endedAt === "string") out.endedAt = e.endedAt;
    return out;
  });
}

/** How many removed corrections a log line names in full; the rest it counts
 *  (they are all in the reply). */
export const REMOVED_NAMED_IN_LOG = 5;
/** An item title as a removed correction's entry shows it, at most. */
export const REMOVED_TITLE_MAX = 60;
/** A run key, or a stamp that cannot be read, as an entry shows it, at most. */
const REMOVED_PART_MAX = 40;
/** The longest entry: a quoted title, its run, and both times, each capped
 *  (scrub adds one character, the ellipsis, to what it cuts). */
const REMOVED_ENTRY_MAX = 2 + (REMOVED_TITLE_MAX + 1) + 1 + (REMOVED_PART_MAX + 1) + 2 + "start ".length + (REMOVED_PART_MAX + 1) + ", end ".length + (REMOVED_PART_MAX + 1);
/** What a line's whole description can need: five full entries, their
 *  separators, and the count of the rest. The cap passed to scrub at the call,
 *  so it never cuts an entry. */
export const REMOVED_LINE_MAX = REMOVED_NAMED_IN_LOG * REMOVED_ENTRY_MAX + (REMOVED_NAMED_IN_LOG - 1) * 2 + "; and 9999999999 more".length;

/** The removed corrections for a log line: `"<item>" <run>: start <time>, end
 *  <time>` each, the time on the app zone's clock with the date in front when it
 *  is not the service's own day, the first REMOVED_NAMED_IN_LOG of them, then
 *  how many more. Each part is scrubbed and capped here, so five entries always
 *  fit in REMOVED_LINE_MAX: the caller passes that cap to its own scrub. */
export function describeRemoved(list: readonly RemovedCorrection[], serviceDate: string): string {
  const at = (v: string) => {
    const ms = Date.parse(v);
    if (!Number.isFinite(ms)) return scrub(v, REMOVED_PART_MAX);
    const day = zonedDateKey(ms);
    return `${day === serviceDate ? "" : `${day} `}${clockOf(ms)}`;
  };
  const one = (c: RemovedCorrection) => {
    const times = [c.startedAt != null ? `start ${at(c.startedAt)}` : "", c.endedAt != null ? `end ${at(c.endedAt)}` : ""].filter(Boolean);
    return `"${scrub(c.item, REMOVED_TITLE_MAX)}" ${scrub(c.run, REMOVED_PART_MAX)}: ${times.join(", ") || "no times"}`;
  };
  const more = list.length - REMOVED_NAMED_IN_LOG;
  return list.slice(0, REMOVED_NAMED_IN_LOG).map(one).join("; ") + (more > 0 ? `; and ${more} more` : "");
}

/** Report the source's corrections a History merge did not apply, once per merge. */
export function logNotAppliedByMerge(sourceKey: string, targetKey: string, notApplied: readonly RemovedCorrection[], serviceDate: string): void {
  if (notApplied.length === 0) return;
  console.warn(
    `[history] merge of ${scrub(sourceKey)} into ${scrub(targetKey)}: ${scrub(notApplied.length)} item time correction(s) ` +
      `were not applied (${scrub(describeRemoved(notApplied, serviceDate), REMOVED_LINE_MAX)}): ` +
      `${scrub(NOT_APPLIED_BECAUSE)} the target has its own correction for it.`,
  );
}

/** Report the target's own corrections a History merge removed because the
 *  merged record does not take them (no run in it, or no longer inside it), once per merge. */
export function logOwnRemovedByMerge(sourceKey: string, targetKey: string, removed: readonly RemovedCorrection[], serviceDate: string): void {
  if (removed.length === 0) return;
  console.warn(
    `[history] merge of ${scrub(sourceKey)} into ${scrub(targetKey)}: ${scrub(removed.length)} of this service's own item time ` +
      `correction(s) no longer fit the merged record and were removed (${scrub(describeRemoved(removed, serviceDate), REMOVED_LINE_MAX)}); ` +
      "re-enter them in Edit times if they still apply.",
  );
}

/** Report the corrections a Rebuild from raw left out of the rebuilt record:
 *  one whose run the rows no longer produce, or one that no longer fits it. */
export function logRemovedByRebuild(serviceKey: string, removed: readonly RemovedCorrection[], serviceDate: string): void {
  if (removed.length === 0) return;
  console.warn(
    `[history] ${scrub(serviceKey)}: a rebuild from raw removed ${scrub(removed.length)} item time correction(s) whose run is gone ` +
      `or that no longer fit the rebuilt record (${scrub(describeRemoved(removed, serviceDate), REMOVED_LINE_MAX)}); re-enter them in Edit times if they still apply.`,
  );
}

/** Report, once per merge, the items whose counted setting on the source the
 *  merged record does not hold. The merge keeps counted as it always has (the
 *  target's run wins); until it can ask, the operator learns of it here. */
export function logCountedNotKept(sourceKey: string, targetKey: string, runs: readonly ServiceTimelineItem[]): void {
  if (runs.length === 0) return;
  const items = [...new Set(runs.map((r) => r.title || r.itemId))];
  console.warn(
    `[history] merge of ${scrub(sourceKey)} into ${scrub(targetKey)}: the merged record does not keep the source's counted setting ` +
      `for ${scrub(items.join(", "))}; set it again in Edit times if it should apply.`,
  );
}

/** Report orphaned edits where they occur in a rebuild or window edit to avoid repeated warnings on reads. */
export function logOrphanedItemTimeEdits(
  serviceKey: string,
  cause: string,
  orphaned: readonly ServiceItemTimeEdit[],
): void {
  if (orphaned.length === 0) return;
  // Joined and scrubbed INSIDE the interpolation: log-injection.test.ts reads
  // the source, and a value pre-scrubbed into a local reads to it as raw.
  const runs = orphaned.map((e) => e.itemId + "#" + String(e.sequence));
  console.warn(
    `[history] ${scrub(serviceKey)}: ${scrub(cause)} left ${scrub(orphaned.length)} item time ` +
      `correction(s) with no run to apply to (${scrub(runs.join(", "))}) — dropped.`,
  );
}
