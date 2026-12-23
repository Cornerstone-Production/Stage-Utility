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

import type { ServiceItemTimeEdit, ServiceTimeline, ServiceTimelineItem } from "../types/stage.js";
import { broadcast } from "./broadcaster.js";
import { scrub } from "./scrub.js";

/** A run's identity as a map key. JSON rather than a joined string: an itemId is
 *  a Planning Center value, and any separator picked by hand is a separator two
 *  different runs could collide on. (An earlier version used a literal NUL,
 *  which worked and made grep treat this file as binary.) */
function runKey(run: { itemId: string; sequence: number }): string {
  return JSON.stringify([run.itemId, run.sequence]);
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
  const edits = record.itemTimeEdits ?? [];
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

/** A record's runs of each item, in the order the record lists them: the nth
 *  entry is the item's nth run, the pairing a merge (`mergeItemRuns`) and a
 *  rebuild use to say two records' runs are the same run. */
function runsByItemId(items: readonly ServiceTimelineItem[]): Map<string, ServiceTimelineItem[]> {
  const runs = new Map<string, ServiceTimelineItem[]>();
  for (const i of items) {
    const list = runs.get(i.itemId);
    if (list) list.push(i);
    else runs.set(i.itemId, [i]);
  }
  return runs;
}

/** Two corrections that set the same times. When each was made is not part of it. */
function sameCorrection(a: ServiceItemTimeEdit, b: ServiceItemTimeEdit): boolean {
  return a.startedAt === b.startedAt && a.endedAt === b.endedAt;
}

/**
 * Bind each record's edits to the ITEM OBJECTS they describe, before anything
 * renumbers them.
 *
 * `mergeServiceRecords` re-sorts the combined items by start time and assigns
 * `sequence = i`, so an edit keyed by (itemId, sequence) points at a different
 * row afterwards — the operator's correction would still be in the record and
 * silently land on the wrong item. `mergeItemRuns` returns the same object
 * references it was given, so object identity is the one handle that survives
 * the renumber.
 *
 * `kept` is the record whose runs the merge keeps (the target); `incoming` the
 * one merged into it. A run both recorded is the same itemId's nth run in each,
 * and the merge keeps `kept`'s, so an incoming correction of it is bound to
 * `kept`'s run: kept when that run has none, one copy when it has the same, and
 * returned unbound when it has a different one (the target's own wins). Of two
 * corrections of one run in one record the last wins, as in overlaidTimeline;
 * the earlier is superseded, not unbound.
 */
export function bindItemTimeEdits(kept: ServiceTimeline, incoming?: ServiceTimeline): BoundItemTimeEdits {
  const unbound: ServiceItemTimeEdit[] = [];
  const own = (rec: ServiceTimeline) => {
    const byItem = new Map<ServiceTimelineItem, ServiceItemTimeEdit>();
    for (const edit of rec.itemTimeEdits ?? []) {
      const item = rec.items.find((x) => x.itemId === edit.itemId && x.sequence === edit.sequence);
      if (item) byItem.set(item, edit);
      else unbound.push(edit);
    }
    return byItem;
  };
  const byItem = own(kept);
  if (!incoming) return { byItem, unbound };

  const keptRuns = runsByItemId(kept.items);
  const incomingRuns = runsByItemId(incoming.items);
  for (const [item, edit] of own(incoming)) {
    const counterpart = keptRuns.get(item.itemId)?.[incomingRuns.get(item.itemId)!.indexOf(item)];
    const onto = counterpart ?? item; // no counterpart: the merge adds this run, and its correction rides along
    const there = byItem.get(onto);
    if (!there) byItem.set(onto, edit);
    else if (!sameCorrection(there, edit)) unbound.push(edit);
  }
  return { byItem, unbound };
}

/** Edits bound to item objects, and those not bound: their run was not in their
 *  own record, or the kept record's run has a different correction. */
export interface BoundItemTimeEdits {
  byItem: Map<ServiceTimelineItem, ServiceItemTimeEdit>;
  unbound: ServiceItemTimeEdit[];
}

/** Re-key bound edits onto the items' CURRENT sequence numbers. An edit whose
 *  item did not survive the merge, or that never bound, is returned orphaned
 *  for the caller to log as not applied. */
export function rekeyItemTimeEdits(bound: BoundItemTimeEdits, items: ServiceTimelineItem[]): CarriedItemTimeEdits {
  const edits: ServiceItemTimeEdit[] = [];
  const landed = new Set<ServiceItemTimeEdit>();
  for (const item of items) {
    const edit = bound.byItem.get(item);
    if (!edit) continue;
    edits.push({ ...edit, itemId: item.itemId, sequence: item.sequence });
    landed.add(edit);
  }
  const orphaned = [...bound.unbound, ...[...bound.byItem.values()].filter((e) => !landed.has(e))];
  return { edits, orphaned };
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
 * item objects, so `bindItemTimeEdits` has nothing to bind to. The pairing is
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

  const priorRuns = runsByItemId(prior.items);

  const out: ServiceItemTimeEdit[] = [];
  const carried = new Set<ServiceItemTimeEdit>();
  const runIndex = new Map<string, number>();
  for (const item of items) {
    const n = runIndex.get(item.itemId) ?? 0;
    runIndex.set(item.itemId, n + 1);
    const before = priorRuns.get(item.itemId)?.[n];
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
    const item = record.items.find((x) => x.itemId === edit.itemId && x.sequence === edit.sequence);
    if (!item) {
      orphaned.push(edit); // its run was trimmed away with the window
      continue;
    }
    const next: ServiceItemTimeEdit = { ...edit };
    if (next.startedAt != null) next.startedAt = clamp(next.startedAt);
    if (next.endedAt != null) next.endedAt = clamp(next.endedAt);
    const effStart = Date.parse(next.startedAt ?? item.startedAt);
    // An edit that sets only a start still ends where the item itself ended, so
    // a start the clamp pulled onto or past that end is as collapsed as any.
    const effEnd = Date.parse(next.endedAt ?? item.endedAt ?? "");
    const hasEnd = next.endedAt != null || Number.isFinite(effEnd);
    if (hasEnd && !(Number.isFinite(effStart) && Number.isFinite(effEnd) && effEnd > effStart)) {
      orphaned.push(edit); // the clamp collapsed it; a zero or negative span is not a correction
      continue;
    }
    kept.push(next);
  }
  return { edits: kept, orphaned };
}

/** The operator's counted override of each item a record's runs carry, by
 *  itemId. A statement about the plan item, not one run (setItemCounted sets
 *  every run); the recorder's own `counted: false` is not one. The last run wins. */
export function operatorCounted(items: readonly ServiceTimelineItem[]): Map<string, boolean> {
  const overrides = new Map<string, boolean>();
  for (const i of items) if (i.counted != null && i.countedByOperator) overrides.set(i.itemId, i.counted);
  return overrides;
}

/**
 * After a merge, an override of an item only one of the two records set, on
 * every run of that item. Where both recorded a run the merge keeps the kept
 * record's run object, so an incoming override would go with the run it rode
 * on; and a run the incoming record adds would not carry the kept record's.
 * Where both set one, each run keeps its own: which the item follows is not
 * the merge's to decide. Changes `merged` in place.
 */
export function carryOperatorCounted(merged: ServiceTimelineItem[], incoming: readonly ServiceTimelineItem[]): void {
  const fromIncoming = new Set(incoming);
  const kept = operatorCounted(merged.filter((i) => !fromIncoming.has(i)));
  const theirs = operatorCounted(incoming);
  const oneSided = [...kept].filter(([id]) => !theirs.has(id)).concat([...theirs].filter(([id]) => !kept.has(id)));
  for (const [itemId, counted] of oneSided) {
    for (const it of merged) {
      if (it.itemId !== itemId) continue;
      it.counted = counted;
      it.countedByOperator = true;
    }
  }
}

/** Report orphaned edits where they occur in a rebuild, merge or window edit to avoid repeated warnings on reads. */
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
