// rebuild.ts — recompute a service's derived record from its archived samples.
//
// The derived layer is a cache, not the only copy: after a crash (the recorder
// persists on a debounce) or a formula change (the SPL average moved from an
// arithmetic mean of decibels to an energy average) a record is rebuilt from the
// raw CSV. Services recorded before the archive shipped return null: there is
// nothing to rebuild from.

import type {
  ServiceItemTimeEdit,
  ServiceSplHistory,
  ServiceTimeline,
  ServiceTimelineItem,
  SplItemHistory,
} from "../../types/stage.js";
import { slugText } from "../slug.js";
import { foldReading } from "../spl-leq.js";
import { SERVICE_GAP_MS, closeTimelineItem, isStepBackTo, lastItemEntry, stampItemEnds } from "../service-recorder.js";
import { isSafeFieldName } from "../safe-key.js";
import { scrub } from "../scrub.js";
import { carryItemTimeEdits, logOrphanedItemTimeEdits } from "../history-item-times.js";
import { serviceDirPath } from "./archive-paths.js";
import { pairRuns } from "./merge-records.js";
import { readArchiveRows, readableStamp, rowsByTime, type ArchiveRow } from "./archive-rows.js";

/** How many SPL sample rows a service has archived, or 0 if none. */
export async function archivedSampleCount(serviceKey: string, serviceDate: string): Promise<number> {
  const rows = await readArchiveRows(serviceDirPath(serviceKey, serviceDate), "spl");
  return rows?.length ?? 0;
}

/**
 * Recompute the per-item SPL aggregates for a service from its archived samples.
 *
 * Null when the service has no archive; never writes.
 */
export async function rebuildSplItems(
  serviceKey: string,
  serviceDate: string,
): Promise<SplItemHistory[] | null> {
  const raw = await readArchiveRows(serviceDirPath(serviceKey, serviceDate), "spl");
  if (!raw || raw.length === 0) return null;
  // Time order, not file order: a column set that comes back resumes the earlier
  // file. A run splits on a gap of SERVICE_GAP_MS or more between an item's rows.
  const rows = rowsByTime(raw);

  /** The run of each item being accumulated, and when it last sampled: an item
   *  can run twice in one record (a reprise), as the live recorders'
   *  lastItemEntry/isStepBackTo handle. */
  const openRun = new Map<string, { item: SplItemHistory; lastAtMs: number }>();
  const items: SplItemHistory[] = [];
  let sequence = 0;
  let skipped = 0;

  for (const row of rows) {
    const itemId = row.itemId;
    if (!itemId) continue;
    // A row whose stamp cannot be read cannot start or end an item, or say
    // whether a run went on; its cells are as suspect as its stamp. Skipped
    // and counted, as the timing rebuild does.
    const at = readableStamp(row.at);
    if (at === null) {
      skipped += 1;
      continue;
    }
    const atMs = Date.parse(at);
    const open = openRun.get(itemId);
    const sameRun = open != null && atMs - open.lastAtMs < SERVICE_GAP_MS;
    let item = sameRun ? open!.item : undefined;
    if (!item) {
      item = {
        itemId,
        title: row.item ?? "",
        itemType: null,
        sequence: sequence++,
        // Keyed by the CSV's column names: no prototype for one to reach.
        metrics: Object.create(null) as SplItemHistory["metrics"],
        maxSpl: null,
        sampleCount: 0,
        startedAt: at,
        endedAt: null,
      };
      items.push(item);
    }
    openRun.set(itemId, { item, lastAtMs: atMs });
    item.endedAt = at;
    if (row.item && !item.title) item.title = row.item;

    // Every column that is not one of the three fixed ones is a metric.
    for (const [key, raw] of Object.entries(row)) {
      if (key === "at" || key === "itemId" || key === "item") continue;
      // See readArchiveRows: an import refuses a record holding either name.
      if (!isSafeFieldName(key)) continue;
      if (raw === "") continue;
      const v = Number(raw);
      if (!Number.isFinite(v)) continue;
      let st = item.metrics[key];
      if (!st) {
        st = { max: null, avg: null, leq: null, count: 0 };
        item.metrics[key] = st;
      }
      foldReading(st, v);
    }
  }
  if (skipped > 0) {
    console.warn(
      `[spl-history] rebuild of ${scrub(serviceKey)}: skipped ${scrub(skipped)} sample row(s) with an unreadable timestamp`,
    );
  }
  return items;
}

/** Every metric reading the items hold, counted as the recorder and the rebuild both count them. */
const readingsOf = (items: SplItemHistory[]) =>
  items.reduce((n, it) => n + Object.values(it.metrics).reduce((m, st) => m + st.count, 0), 0);

/**
 * Identity fields are not in the samples, so an existing record is required.
 *
 * Null when there is no archive, and when the raw rows hold fewer readings than
 * the record: some are not in this folder (moved by a merge a live recording
 * outran, or a raw write an import could not make), and a rebuild would replace
 * what is stored with less. As the baptism rebuild keeps a session newer in
 * the store, the record is kept, and an [spl-history] line says so.
 */
export async function rebuildSplRecord(record: ServiceSplHistory): Promise<ServiceSplHistory | null> {
  const items = await rebuildSplItems(record.serviceKey, record.serviceDate);
  if (!items) return null;
  const stored = readingsOf(record.items);
  const raw = readingsOf(items);
  if (raw < stored) {
    console.warn(
      `[spl-history] rebuild of ${scrub(record.serviceKey)}: its raw rows hold ${scrub(raw)} reading(s), fewer than the ` +
        `${scrub(stored)} its record holds, so the record is kept as stored rather than rebuilt from less`,
    );
    return null;
  }

  // Carry itemType (from the plan) and the primary-metric fields, which the raw
  // rows do not hold. Paired by RUN, not id: pairing on id alone would hand a
  // second run the first run's plan row.
  const priorRun = pairRuns(record.items, items);
  for (const it of items) {
    const prior = priorRun.get(it);
    if (prior) it.itemType = prior.itemType;
    const pk = record.metricKey;
    const m = pk ? it.metrics[pk] : undefined;
    if (m) {
      it.maxSpl = m.max;
      it.leqSpl = m.leq;
      it.sampleCount = m.count;
    }
  }
  // sequence is time order. The prior numbers are not carried: that needed a
  // uniquing pass (a collision collapses rows keyed on itemId + sequence) and put
  // a re-run at the bottom of the table.
  items.forEach((it, i) => (it.sequence = i));
  return { ...record, items };
}

// ── Timeline ────────────────────────────────────────────────────────────────
//
// Every summary must be derivable from the raw rows by the app: `events.csv`
// holds every transition even when a recorder bug has merged two services.

/** The kinds of the row that ends an item which changed while the server was down: at the next
 *  item's own start, or at the last moment the server saw it live. */
export const ITEM_END = "item-end";
export const ITEM_END_ESTIMATE = "item-end-estimate";

/** Close `item` at an end that is an estimate: no length when nothing saw it live past its start. */
function closeOnEstimate(item: ServiceTimelineItem, at: string): void {
  if (Date.parse(at) > Date.parse(item.startedAt)) closeTimelineItem(item, at);
  else stampItemEnds([item], at);
  item.endEstimated = true;
}

/** One row of `events.csv`, as readArchiveRows hands it back. */
export type EventRow = ArchiveRow;

/**
 * An id for a title no row named and no stored entry matches.
 *
 * Stable across rebuilds: the entry it creates carries this title, so the next
 * rebuild matches it by title and reuses the id.
 */
export function titleSlug(title: string, run = 0): string {
  const slug = slugText(title, { fallback: "untitled" });
  // The ordinal only appears past the first run.
  return run === 0 ? slug : `${slug}-${run + 1}`;
}

/**
 * Recompute a service's item timings from its `events.csv` rows.
 *
 * Pure: no disk, no store, so it can compare a stored record against the raw
 * rows as well as replace one.
 *
 * The rules are the LIVE recorder's (`isStepBackTo`, `lastItemEntry`): an item
 * going live again within SERVICE_GAP_MS of its last entry closing reopens that
 * entry; anything later is a re-run. A step back is judged by the row's `at` in
 * place of PCO's `live_start_at`, which no raw row carries.
 *
 * Each entry ends when the next row fires, or at its own `item-end` row when it
 * changed while the server was down. The last ends at the record's own
 * `endedAt` (no length if the stored record had none), and stays open when the
 * record is open.
 *
 * Carried from `prior`: identity, window, `pacingResetAt`, the operator's
 * per-item `counted` override (a statement about the PLAN item, so it lands on
 * every entry for that id) and `itemTimeEdits`. The corrections are carried,
 * never applied: they are an overlay read back on by `overlaidTimeline`
 * (history-item-times.ts), and an edit written into the items would be undone by
 * the next rebuild. Pass the STORED record as `prior`.
 */
export function rebuildTimelineRecord(prior: ServiceTimeline, rows: EventRow[]): ServiceTimeline {
  const { record, orphaned } = rebuildTimeline(prior, rows);
  logOrphanedItemTimeEdits(prior.serviceKey, "rebuild from raw", orphaned);
  return record;
}

/**
 * rebuildTimelineRecord without its log line: the rebuilt record and the
 * corrections whose run the rows no longer produce, for a caller that names
 * them itself (History's rebuild names them with their times, on one line with
 * the rest it leaves out).
 */
export function rebuildTimeline(prior: ServiceTimeline, rows: EventRow[]): { record: ServiceTimeline; orphaned: ServiceItemTimeEdit[] } {
  const items: ServiceTimelineItem[] = [];
  /** Messages already warned about. */
  const warned = new Set<string>();
  let open: ServiceTimelineItem | null = null;

  /** Stored entries per title, in sequence order. */
  const priorByTitle = new Map<string, ServiceTimelineItem[]>();
  for (const i of prior.items) {
    const list = priorByTitle.get(i.title);
    if (list) list.push(i);
    else priorByTitle.set(i.title, [i]);
  }
  /** Entries CREATED per title so far — "the Nth run of this title". */
  const runsByTitle = new Map<string, ServiceTimelineItem[]>();
  /** Warn once per distinct `what`, however many rows cause it. The message
   *  carries its title, so two titles stay apart. `what` is scrubbed here. */
  const warnOnce = (what: string) => {
    if (warned.has(what)) return;
    warned.add(what);
    console.warn(`[service-timeline] rebuild: ${scrub(what)}`);
  };

  let skipped = 0;
  for (const row of rowsByTime(rows)) {
    const ends = row.kind === ITEM_END || row.kind === ITEM_END_ESTIMATE;
    if (row.kind !== "item" && !ends) continue;
    // An unparseable stamp cannot be ordered, end the entry before it, or judge a
    // step back; taken anyway it corrupted startedAt and the previous endedAt.
    // Counted, not logged per row.
    const at = readableStamp(row.at);
    if (at === null) {
      skipped += 1;
      continue;
    }
    if (ends) {
      if (open?.itemId === row.itemId) {
        if (row.kind === ITEM_END) closeTimelineItem(open, at);
        else closeOnEstimate(open, at);
        open = null;
      }
      continue;
    }
    const atMs = Date.parse(at);
    let title = row.detail ?? "";

    // Close the on-air entry before deciding what this row does, in the live
    // recorder's order: the step-back test reads endedAt.
    if (open) closeTimelineItem(open, at);

    // Old rows predate the itemId column, so a title is the only handle. A
    // title-only row is matched to the Nth stored item with that title (a plan
    // can hold two items with one title), degrading to a numbered id when the
    // counts disagree. An empty title carries no identity: never matched to
    // another empty row, recovered by position against the stored record, and
    // numbered only when none exists.
    let itemId = row.itemId ?? "";
    let forceNew = false;
    if (!itemId) {
      const runs = runsByTitle.get(title) ?? [];
      const openRun = runs[runs.length - 1];
      const sameTitle = priorByTitle.get(title) ?? [];
      if (!title) {
        const byPosition = prior.items[items.length];
        if (byPosition) {
          title = byPosition.title;
          itemId = byPosition.itemId;
          warnOnce("a row has no title, matched by position");
        } else {
          itemId = titleSlug("", items.length);
          forceNew = true; // nothing to prove two blank rows are the same item
          warnOnce("a row has no title and no stored item to match it to");
        }
      } else if (openRun && isStepBackTo(openRun, atMs)) {
        itemId = openRun.itemId; // same run — whatever that run was given
      } else if (sameTitle.length > 1) {
        itemId = sameTitle[runs.length]?.itemId ?? titleSlug(title, runs.length);
        warnOnce(`"${title}" is not unique in this record, matched by position`);
      } else {
        itemId = sameTitle[0]?.itemId ?? titleSlug(title);
        warnOnce(`no item id for "${title}", matched by title`);
      }
    }

    const priorEntry = lastItemEntry(prior.items, itemId);
    const plannedCol = row.plannedLengthSec ? Number(row.plannedLengthSec) : NaN;
    const planned = Number.isFinite(plannedCol) ? plannedCol : (priorEntry?.plannedLengthSec ?? null);
    const preService =
      row.preService === "true" ? true
      : row.preService === "false" ? false
      : (priorEntry?.preService ?? false);

    const last = forceNew ? undefined : lastItemEntry(items, itemId);
    if (last && isStepBackTo(last, atMs)) {
      if (title) last.title = title;
      if (planned != null) last.plannedLengthSec = planned;
      last.endedAt = null;
      last.actualDurationSec = null;
      open = last;
      continue;
    }
    const entry: ServiceTimelineItem = {
      itemId,
      title,
      sequence: items.length,
      plannedLengthSec: planned,
      startedAt: at,
      endedAt: null,
      actualDurationSec: null,
      preService,
    };
    items.push(entry);
    // Tracked under the title the ROW carried: the next title-only row looks itself up by it.
    const runs = runsByTitle.get(row.detail ?? "");
    if (runs) runs.push(entry);
    else runsByTitle.set(row.detail ?? "", [entry]);
    open = entry;
  }

  if (skipped > 0) {
    console.warn(
      `[service-timeline] rebuild: skipped ${scrub(skipped)} event row(s) with an unreadable timestamp`,
    );
  }

  // A closed record ends its last item; an open one leaves it running. No length
  // when the stored record had none for that run: a boot-close end is a guess
  // (repairBootCloseGaps, reconcile-records.ts, fills the gap).
  if (open && prior.endedAt) {
    const stored = lastItemEntry(prior.items, open.itemId);
    if (stored?.endedAt != null && stored.actualDurationSec == null) stampItemEnds([open], prior.endedAt);
    else closeTimelineItem(open, prior.endedAt);
  }

  // `counted` is not in the raw rows. The OPERATOR's override applies to every run
  // of the plan item (as setItemCounted does); the RECORDER's `counted: false`
  // observes ONE run, so it goes back onto the Nth run only (the pairing
  // rebuildSplRecord uses), and a run with no prior counterpart keeps the auto
  // default.
  const operatorOverrides = new Map<string, boolean>();
  for (const i of prior.items) {
    if (i.counted != null && i.countedByOperator) operatorOverrides.set(i.itemId, i.counted);
  }
  const priorRun = pairRuns(prior.items, items);
  for (const it of items) {
    const operator = operatorOverrides.get(it.itemId);
    if (operator != null) {
      it.counted = operator;
      it.countedByOperator = true;
      continue;
    }
    const sameRun = priorRun.get(it);
    if (sameRun?.counted != null) it.counted = sameRun.counted;
  }

  items.forEach((it, i) => (it.sequence = i));

  // Corrections are keyed by (itemId, sequence) and the sequences were just
  // renumbered, so they are paired by RUN, the Nth-to-Nth rule `counted` uses.
  const carried = carryItemTimeEdits(prior, items);
  const out: ServiceTimeline = { ...prior, items };
  if (carried.edits.length) out.itemTimeEdits = carried.edits;
  else delete out.itemTimeEdits;
  return { record: out, orphaned: carried.orphaned };
}
