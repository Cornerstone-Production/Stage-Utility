// merge-records.ts — combine two recordings of the same service.
//
// The case this exists for: one service, two machines, neither with the whole
// thing. A box that restarted at 09:20 is missing twenty minutes another box has.
//
// Fill, never overwrite: only what this box lacks is taken, so the operation is
// safe to run twice. Where both sides recorded an item, the local SPL figures
// stay: two boxes on one service overlap, so combining them would count the same
// sound twice. (The raw CSVs merge by whole row, so a rebuild can recompute it.)

import { cellsUnder } from "../csv.js";
import { isRecord } from "../../types/is-record.js";
import type { AttendanceSample, UnreadableItems } from "../../types/history.js";
import { alignAttendance, attendanceStats, finiteOrNull, frameOffset, inServiceSamples, type FrameShift } from "../attendance-aggregate.js";
import { canonicalJson } from "../canonical-json.js";

/** Union two arrays of objects by a key field, keeping the local entry on a clash. */
export function mergeByKey<T>(mine: T[], theirs: T[], key: (v: T) => string | null | undefined): T[] {
  const seen = new Set(mine.map(key).filter((k): k is string => k != null));
  const extra = theirs.filter((t) => {
    const k = key(t);
    return k != null && !seen.has(k);
  });
  return [...mine, ...extra];
}

/**
 * Which of `theirs`' runs is the same run as one of `mine`'s: an item's nth run
 * in each, counted in the order each record lists them. Not by `sequence`: each
 * box numbers its own items. The one pairing for two recordings' runs: a merge
 * (which run it keeps), a History merge or import carrying a correction onto the
 * run it keeps, and a rebuild carrying what the stored record knew onto the
 * runs it derives.
 */
export function pairRuns<M extends { itemId: string }, T extends { itemId: string }>(mine: readonly M[], theirs: readonly T[]): Map<T, M> {
  const mineRuns = new Map<string, M[]>();
  for (const m of mine) {
    const list = mineRuns.get(m.itemId);
    if (list) list.push(m);
    else mineRuns.set(m.itemId, [m]);
  }
  const seen = new Map<string, number>();
  const pairs = new Map<T, M>();
  for (const t of theirs) {
    const n = seen.get(t.itemId) ?? 0;
    seen.set(t.itemId, n + 1);
    const m = mineRuns.get(t.itemId)?.[n];
    if (m) pairs.set(t, m);
  }
  return pairs;
}

/**
 * Union per-item entries, keeping the local entry where both sides have the
 * same RUN of the same item.
 *
 * Keyed on itemId + RUN INDEX (nth appearance), not sequence: each box numbers
 * its own items, so sequence would re-take a run both recorded. A disagreement on
 * run count can only lose a run of that item, never duplicate one.
 */
export function mergeItemRuns<T extends { itemId: string }>(mine: T[], theirs: T[]): T[] {
  const paired = pairRuns(mine, theirs);
  return [...mine, ...theirs.filter((t) => !paired.has(t))];
}

/**
 * Union two recordings' runs (mergeItemRuns) and number them in time order.
 * The one merge for item runs: History's merge and an archive import's.
 *
 * Each recording numbers its own items, so the two sides' sequences are two
 * schemes: sorted by them and kept, items came out of order and two runs of
 * one item could both be numbered 2. A run whose start cannot be read sorts
 * after every run whose start can, in the order given, so the order is total.
 *
 * Renumbers the run objects in place: a timeline merge finds each item time
 * correction by the object it was bound to before (mergeRunsKeepingCorrections),
 * so they must be the same objects.
 */
export function mergeRunsInTimeOrder<T extends { itemId: string; startedAt?: unknown; sequence?: number }>(
  mine: T[],
  theirs: T[],
): T[] {
  const keyed = mergeItemRuns(mine, theirs).map((run) => {
    const t = typeof run.startedAt === "string" ? Date.parse(run.startedAt) : Number.NaN;
    return { run, t: Number.isFinite(t) ? t : Infinity };
  });
  // Compared, not subtracted: two unreadable starts are both Infinity.
  keyed.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  return keyed.map(({ run }, i) => {
    run.sequence = i;
    return run;
  });
}

/** A run as a merge reads it. An import's records are unvalidated, so a stamp
 *  may be anything; every reader below checks it. */
interface RunStamps {
  startedAt?: unknown;
  endedAt?: unknown;
}
/** An item time correction as a merge reads it: which run, and the times it sets. */
interface RunCorrection extends RunStamps {
  itemId: string;
  sequence: number;
}

/** A stamp Date can read, in ms, or NaN. */
function stampMs(v: unknown): number {
  return typeof v === "string" ? Date.parse(v) : Number.NaN;
}

/**
 * Whether a correction leaves its run a span: an end, where there is one,
 * strictly after the start. The one rule the edit route refuses by, a window
 * edit drops a clamped correction by, and a merge carries a correction by. A run
 * with no end (still live) and no end set has nothing to check.
 */
export function correctionFits(run: RunStamps, edit: RunStamps): boolean {
  const start = stampMs(edit.startedAt ?? run.startedAt);
  const end = stampMs(edit.endedAt ?? run.endedAt);
  const hasEnd = edit.endedAt != null || Number.isFinite(end);
  return !hasEnd || (Number.isFinite(start) && Number.isFinite(end) && end > start);
}

/**
 * Whether a correction keeps its run inside the record's window: its start and
 * end, set or recorded, at or between the record's start and end. A record with
 * no end has no upper bound, and a window stamp that cannot be read bounds
 * nothing. The edit route refuses by it; a merge carries by it.
 */
export function correctionInWindow(window: RunStamps, run: RunStamps, edit: RunStamps): boolean {
  const lo = stampMs(window.startedAt);
  const hi = window.endedAt ? stampMs(window.endedAt) : Number.POSITIVE_INFINITY;
  for (const v of [edit.startedAt ?? run.startedAt, edit.endedAt ?? run.endedAt]) {
    if (v == null) continue;
    const ms = stampMs(v);
    if (ms < lo || ms > hi) return false;
  }
  return true;
}

/** Where a run ended: its own end, or for a run left open, its record's end
 *  (it was live at most until the record closed), or never for a record still open. */
function runEndMs(run: RunStamps, recordEnd: unknown): number {
  if (run.endedAt != null) return stampMs(run.endedAt);
  const closed = stampMs(recordEnd);
  return Number.isFinite(closed) ? closed : Number.POSITIVE_INFINITY;
}

/**
 * Whether two recordings' runs of an item are the same moment: their recorded
 * spans overlap. Two recordings of one service take a run's start from the same
 * Planning Center go-live, so the same run starts within a poll of itself on
 * each and the spans overlap; a reprise only one of them caught starts after
 * the other's run ended. No tolerance is added: runs that only touch (one ends
 * as the other starts, a song and its reprise back to back) are two runs. A run
 * with no end ends where its record does (runEndMs). A start that cannot be
 * read says nothing, so it is not the same moment as anything.
 */
function sameMoment(a: RunStamps, aRecordEnd: unknown, b: RunStamps, bRecordEnd: unknown): boolean {
  const aStart = stampMs(a.startedAt);
  const bStart = stampMs(b.startedAt);
  const aEnd = runEndMs(a, aRecordEnd);
  const bEnd = runEndMs(b, bRecordEnd);
  if (![aStart, bStart, aEnd, bEnd].every((t) => !Number.isNaN(t))) return false;
  return aStart === bStart || (aStart < bEnd && bStart < aEnd);
}

/** One instant, however it is spelled ("…:00Z" and "…:00.000Z"); a stamp that
 *  cannot be read matches only itself. */
function sameStamp(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const ms = stampMs(a);
  return Number.isFinite(ms) && ms === stampMs(b);
}

/** Two corrections that set the same times. When each was made is not part of it. */
export function sameCorrection(a: RunStamps, b: RunStamps): boolean {
  return sameStamp(a.startedAt, b.startedAt) && sameStamp(a.endedAt, b.endedAt);
}

/**
 * Of the corrections on a record, the ones the edit route (setItemTimes) would
 * take on it: its run is in the record, it leaves the run a span
 * (correctionFits), and it lies inside the record's window
 * (correctionInWindow); the rest are refused. `record` is the record as it
 * will be written: its runs in their final numbering and its final window.
 *
 * The rule it holds: no writer of a History record stores a correction the
 * edit route would refuse. The edit route refuses it; History's merge
 * (mergeRunsKeepingCorrections), an archive import in any mode (its one write,
 * and again once it has closed a record that arrived open), and Rebuild from
 * raw each pass what they write through this and name what it left out. The
 * one write that does not is a merge's source-only MOVE (adoptIdentity, in
 * history-edit.ts): it copies the target's identity onto the source's record
 * and changes neither its runs nor its window, so its corrections, valid for
 * that record, still are. Two writes at start-up do not check either: closing
 * a record a crash left open, at the last moment its own stamps or a people
 * count show (closeOpenRecords), and the once-per-install repair of a record an
 * older version closed (repairBootCloseGaps). Either can end a run or the
 * record before a correction made on it, which then stays stored.
 */
export function correctionsTheRecordTakes<E extends RunCorrection>(
  record: RunStamps & { items?: unknown[] },
  edits: readonly E[],
): { taken: E[]; refused: E[] } {
  const taken: E[] = [];
  const refused: E[] = [];
  // A record stored as it came (an import flags it) can hold an edit that is not
  // an object: it is refused and named by its position, never read.
  const runs = (record.items ?? []) as ({ itemId: string; sequence?: number } & RunStamps)[];
  edits.forEach((value, position) => {
    if (!isRecord(value as unknown)) {
      refused.push(notACorrection(position) as E);
      return;
    }
    const edit = value;
    const run = runs.find((x) => x.itemId === edit.itemId && x.sequence === edit.sequence);
    if (run && correctionFits(run, edit) && correctionInWindow(record, run, edit)) taken.push(edit);
    else refused.push(edit);
  });
  return { taken, refused };
}

/** What a merge or an import says of a value where a correction should be that
 *  is not one: its position in the record's list, never its content. */
export const NOT_A_CORRECTION = "(not a correction)";
export function notACorrection(position: number): RunCorrection {
  return { itemId: NOT_A_CORRECTION, sequence: position };
}

/** Two recordings' runs, unioned in time order, and the corrections that came through. */
export interface MergedRuns<I, E> {
  items: I[];
  /** Corrections on the merged runs, keyed by their new numbering: every one
   *  the edit route would take on the merged record (correctionsTheRecordTakes). */
  edits: E[];
  /** The incoming record's corrections that should have applied and did not,
   *  in the order it held them: the run was not in its own record, the
   *  correction did not fit the run it would land on (not the same moment, no
   *  span left, or outside the merged window), or the kept run has its own,
   *  different correction. One a later correction for the same run superseded,
   *  or the same one the kept run already carries, is not. */
  notApplied: E[];
  /** The kept record's own corrections that name no run in it, left out of
   *  the merged record as they always were. */
  orphaned: E[];
  /** The kept record's own corrections that no longer fit the merged record
   *  (its window closed or moved), in the order it held them. */
  ownRemoved: E[];
}

/** A record as the merge of corrections reads it. */
interface RunsRecord<I, E> {
  items?: I[];
  itemTimeEdits?: E[];
  startedAt?: unknown;
  endedAt?: unknown;
}

/**
 * Union two recordings' runs (mergeRunsInTimeOrder) and carry both sides'
 * item time corrections. `mine` keeps its runs and its corrections; a run both
 * recorded is `mine`'s (pairRuns), so a correction `theirs` made of it lands on
 * `mine`'s run when that run has none and the two runs are the same moment.
 *
 * Once the runs are merged, EVERY correction on them, either side's, goes
 * through correctionsTheRecordTakes (see the rule there) against the merged
 * runs and `window`, the merged record's final window (an import: this box's, a
 * gap filled from the archive's; History: the target's start to the later end).
 * Only what it takes is returned to be written.
 *
 * The one merge of corrections: History's merge and an archive import's.
 * Renumbers the run objects in place, as mergeRunsInTimeOrder does.
 */
export function mergeRunsKeepingCorrections<I extends { itemId: string; sequence?: number } & RunStamps, E extends RunCorrection>(
  mine: RunsRecord<I, E>,
  theirs: RunsRecord<I, E>,
  window: RunStamps = mine,
): MergedRuns<I, E> {
  const notApplied = new Set<E>();
  const orphaned = new Set<E>();
  // In each record's order, what was not applied of it: a value that is not
  // a correction (an import stores one as it came) named by its position.
  const inOrder = (rec: RunsRecord<I, E>, set: Set<E>) =>
    (rec.itemTimeEdits ?? []).flatMap((e, position) => (isRecord(e) ? (set.has(e) ? [e] : []) : [notACorrection(position) as E]));
  // Each record's corrections bound to the run objects they describe, before
  // anything renumbers them. Of two for one run the last wins, as overlaidTimeline applies it.
  const own = (rec: RunsRecord<I, E>, unbound: Set<E>) => {
    const byRun = new Map<I, E>();
    (rec.itemTimeEdits ?? []).forEach((edit) => {
      if (!isRecord(edit)) return; // named by inOrder
      const run = (rec.items ?? []).find((x) => x.itemId === edit.itemId && x.sequence === edit.sequence);
      if (run) byRun.set(run, edit);
      else unbound.add(edit);
    });
    return byRun;
  };
  const bound = own(mine, orphaned);
  const standsFor = pairRuns(mine.items ?? [], theirs.items ?? []);
  for (const [run, edit] of own(theirs, notApplied)) {
    const local = standsFor.get(run);
    if (!local) {
      bound.set(run, edit); // a run only theirs has: the union keeps it, and its correction with it
      continue;
    }
    const there = bound.get(local);
    if (there) {
      if (!sameCorrection(there, edit)) notApplied.add(edit);
    } else if (sameMoment(local, mine.endedAt, run, theirs.endedAt)) {
      bound.set(local, edit);
    } else {
      notApplied.add(edit);
    }
  }

  const items = mergeRunsInTimeOrder(mine.items ?? [], theirs.items ?? []);
  // Re-keyed onto the merged numbering, each remembering the correction it came from.
  const from = new Map<E, E>();
  for (const run of items) {
    const edit = bound.get(run);
    if (edit) from.set({ ...edit, itemId: run.itemId, sequence: run.sequence ?? edit.sequence }, edit);
  }
  const { taken, refused } = correctionsTheRecordTakes({ ...window, items }, [...from.keys()]);
  const ownRemoved = new Set<E>();
  for (const r of refused) {
    const original = from.get(r)!;
    if ((theirs.itemTimeEdits ?? []).includes(original)) notApplied.add(original);
    else ownRemoved.add(original);
  }
  return {
    items,
    edits: taken,
    notApplied: inOrder(theirs, notApplied),
    orphaned: inOrder(mine, orphaned),
    ownRemoved: (mine.itemTimeEdits ?? []).filter((e) => ownRemoved.has(e)),
  };
}

/** Carry another record's unreadable items into the one it merges into. `again` when
 *  the two are copies of one recording: only what `into` does not hold yet. */
export function carryUnreadableItems(into: UnreadableItems, from: UnreadableItems, again = false): void {
  const held = again ? (into.unreadableItems ?? []).map((u) => canonicalJson(u.entry)) : [];
  const more = (from.unreadableItems ?? []).filter((u) => {
    const i = held.indexOf(canonicalJson(u.entry));
    if (i >= 0) held.splice(i, 1);
    return i < 0;
  });
  if (more.length) into.unreadableItems = [...(into.unreadableItems ?? []), ...more];
}

/** Fill fields that are null/undefined locally from the incoming record. Never
 *  replaces a value this box actually has. */
export function fillMissingFields<T extends Record<string, unknown>>(mine: T, theirs: T, skip: string[] = []): T {
  const out = { ...mine };
  for (const [k, v] of Object.entries(theirs)) {
    if (skip.includes(k)) continue;
    // Defined, not assigned: `theirs` is uploaded, and assigning a "__proto__"
    // key would set out's prototype rather than a field.
    if (!Object.hasOwn(out, k) || out[k] === null || out[k] === undefined) {
      Object.defineProperty(out, k, { value: v, writable: true, enumerable: true, configurable: true });
    }
  }
  return out;
}

interface SplStat {
  max?: number | null;
  leq?: number | null;
  count?: number;
}
/** What carryPrimaryReading reads and sets on a run. */
interface PrimaryReading {
  metrics?: Record<string, SplStat>;
  maxSpl?: number | null;
  leqSpl?: number | null;
  sampleCount?: number;
}
interface SplItem extends PrimaryReading {
  itemId: string;
  sequence?: number;
  startedAt?: unknown;
}
interface SplRecord extends UnreadableItems {
  items?: SplItem[];
  metricKey?: string | null;
  [k: string]: unknown;
}

/**
 * Put runs recorded under one primary metric (`from`) into a record whose
 * primary metric is `to`. An item's maxSpl, leqSpl and sampleCount are the
 * reading of its record's metricKey, and History reads them as that metric
 * wherever the item's `metrics` lacks it: two machines set to different
 * primary readings (LAeq on one, Peak on the other) would show the other
 * machine's Peak as this record's LAeq.
 *
 * So the reading is carried by name: an item that holds `from` only in the
 * single-metric fields (a record older than per-metric stats) gets it in
 * `metrics` under its own name, and the single-metric fields are set from
 * `metrics[to]`, or emptied when the item never read `to`. Changes the items
 * in place; returns how many have no reading of `to`.
 */
export function carryPrimaryReading(items: PrimaryReading[], from: string | null | undefined, to: string | null | undefined): number {
  if (!to || from === to) return 0;
  let without = 0;
  for (const item of items) {
    const metrics: Record<string, SplStat> =
      item.metrics && typeof item.metrics === "object" ? item.metrics : (Object.create(null) as Record<string, SplStat>);
    if (from && !Object.hasOwn(metrics, from) && item.maxSpl != null) {
      Object.defineProperty(metrics, from, {
        value: { max: item.maxSpl, avg: null, leq: item.leqSpl ?? null, count: item.sampleCount ?? 0 },
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    item.metrics = metrics;
    const stat = Object.hasOwn(metrics, to) ? metrics[to] : undefined;
    item.maxSpl = stat?.max ?? null;
    item.leqSpl = stat?.leq ?? null;
    item.sampleCount = stat?.count ?? 0;
    if (!stat) without += 1;
  }
  return without;
}

/** What an SPL merge produced. */
export interface MergedSplRecord {
  record: SplRecord;
  /** Runs taken from a recording with another primary metric that never read
   *  this record's: no single reading, theirs kept by name (carryPrimaryReading). */
  withoutPrimaryReading: number;
}

/**
 * Runs this box never recorded are taken; runs it has are left untouched. The
 * record's primary metric is this box's, or the archive's when this box has
 * none, and every run is put in it (carryPrimaryReading).
 */
export function mergeSplRecord(mine: SplRecord, theirs: SplRecord): MergedSplRecord {
  // Copies: the import compares the archive's records against this box's after
  // this returns, and the runs are renumbered and re-read in place.
  const a = structuredClone(mine);
  const b = structuredClone(theirs);
  const record: SplRecord = fillMissingFields(a, b, ["items", "unreadableItems"]);
  carryUnreadableItems(record, b, true);
  const items = mergeRunsInTimeOrder(a.items ?? [], b.items ?? []);
  const fromMine = new Set(a.items ?? []);
  const withoutPrimaryReading =
    carryPrimaryReading(items.filter((i) => fromMine.has(i)), a.metricKey, record.metricKey) +
    carryPrimaryReading(items.filter((i) => !fromMine.has(i)), b.metricKey, record.metricKey);
  record.items = items;
  return { record, withoutPrimaryReading };
}

/** An attendance record as a bundle carries it: unvalidated, so every field
 *  this reads is checked rather than trusted. */
interface AttendanceRecord {
  samples?: AttendanceSample[];
  attendanceBaseline?: number | null;
  peakAttendance?: number;
  peakOccupancy?: number;
  minOccupancy?: number | null;
  lastAttendance?: number;
  lastOccupancy?: number;
  totalAttendance?: number;
  attendanceUnaligned?: true;
  [k: string]: unknown;
}

/** What an attendance merge produced, and what it could not do. */
export interface MergedAttendanceRecord {
  record: AttendanceRecord;
  /** "unknown" when a baseline is present but not a number, and
   *  "implausible" when the two baselines cannot both be right (see
   *  framesDisagree) or one side already holds recordings joined without
   *  aligning: either way the two series were joined as they stood,
   *  unshifted. Returned so the import can say so. */
  frames: "aligned" | "unknown" | "implausible";
  /** One side's attendance was converted to raw counts to join a record
   *  with no baseline (see alignAttendance). */
  convertedToRaw?: boolean;
  /** For "implausible": the numbers that gave it away. */
  implausible?: string;
  /** Incoming samples left out because they were not readings: no string
   *  stamp, or an attendance or occupancy that is not a number. */
  skippedSamples: number;
}

/** Readings with a stamp Date can read, oldest first, as [ms, raw counter]. */
function rawSeries(r: AttendanceRecord, base: number): [number, number][] {
  return (Array.isArray(r.samples) ? r.samples : [])
    .filter(isReading)
    .map((x): [number, number] => [Date.parse(x.t), base + x.attendance])
    .filter(([t]) => Number.isFinite(t))
    .sort((x, y) => x[0] - y[0]);
}

/** Two readings this close together read the counter at nearly one moment. */
const PAIR_MS = 15_000;

/**
 * Why two records' baselines cannot be aligned on, or null when they can (or
 * when there is nothing to judge by, and the baselines are trusted).
 *
 * Where the recordings overlap, readings within 15 s of each other must agree on
 * baseline + sample; a median disagreement over max(20, 5% of level) means one
 * baseline is wrong, and which cannot be told. A window trim, split save or crash
 * leaves both agreeing, so none of those is flagged.
 *
 * Without an overlap, only the copied-baseline signature is judged: a baseline
 * equal to the record's first sample, with a daily total well above baseline +
 * its latest sample. Such a record is joined unshifted, with a log line. A
 * record a later edit re-based is not recognised without an overlap.
 */
export function framesDisagree(mine: AttendanceRecord, theirs: AttendanceRecord): string | null {
  // A record with no baseline holds raw counts: its frame is 0, and an overlap
  // that contradicts that is caught here like any other wrong baseline.
  const mineBase = frameOffset(mine);
  const theirBase = frameOffset(theirs);
  if (mineBase == null || theirBase == null) return null;
  const a = rawSeries(mine, mineBase);
  const b = rawSeries(theirs, theirBase);
  if (!a.length || !b.length) return null;

  // A reading at an instant the archive also holds is a copy an earlier aligned
  // import took from it; pairing it would measure the archive against itself, so
  // only this box's own readings are paired. (Unaligned records are never judged.)
  const theirStamps = new Set(b.map(([t]) => t));
  const own = a.filter(([t]) => !theirStamps.has(t));
  const diffs: number[] = [];
  const levels: number[] = [];
  for (const [t, raw] of b) {
    let best: [number, number] | null = null;
    for (const p of own) {
      if (Math.abs(p[0] - t) <= PAIR_MS && (best == null || Math.abs(p[0] - t) < Math.abs(best[0] - t))) best = p;
    }
    if (best) {
      diffs.push(Math.abs(best[1] - raw));
      levels.push(Math.max(best[1], raw));
    }
  }
  if (diffs.length >= 3) {
    const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
    const off = median(diffs);
    if (off > Math.max(20, median(levels) * 0.05)) {
      return `where the two recordings overlap their counts disagree by about ${off} people (baselines ${mineBase} and ${theirBase})`;
    }
    return null;
  }

  const signature = (r: AttendanceRecord, base: number, series: [number, number][], who: string): string | null => {
    const total = finiteOrNull(r.totalAttendance);
    const readings = (Array.isArray(r.samples) ? r.samples : []).filter(isReading).filter((x) => Number.isFinite(Date.parse(x.t)));
    const first = readings.reduce<AttendanceSample | null>((m, x) => (m == null || Date.parse(x.t) < Date.parse(m.t) ? x : m), null);
    if (total == null || total <= 0 || first == null || base !== first.attendance) return null;
    const latest = series[series.length - 1][1];
    if (total - latest <= Math.max(10, Math.round(total * 0.02))) return null;
    return `${who}'s baseline ${base} equals its first sample, and baseline + its latest sample is ${latest} while its daily total reads ${total}`;
  };
  return signature(mine, mineBase, a, "this box's record") ?? signature(theirs, theirBase, b, "the archive's record");
}

/**
 * The merge for a pair whose baselines cannot both be right: samples unioned
 * unshifted (this box's on a clash), peaks recomputed over in-service samples and
 * never lowered, everything else filled. Departures: this box's baseline is kept;
 * the lowest room count and raw daily total take what either machine saw; and
 * the result is marked attendanceUnaligned, as its samples are in more than one
 * frame.
 */
function fillOnlyAttendance(mine: AttendanceRecord, theirs: AttendanceRecord, readings: AttendanceSample[]): AttendanceRecord {
  const own = Array.isArray(mine.samples) ? mine.samples : [];
  const samples = mergeByKey(own, readings, (x) => x.t).sort((a, b) => a.t.localeCompare(b.t));
  const out: AttendanceRecord = { ...fillMissingFields(mine, theirs, ["samples", "attendanceBaseline"]), samples, attendanceUnaligned: true };
  // The room count and the raw daily total depend on no baseline, so the
  // lowest and the total take what either machine saw.
  // A stored minimum counts only from a record with in-service samples, as on
  // the aligned path: a ramp- or taper-only record's stored 0 means "none".
  const mins = [
    inServiceSamples(own).length ? mine.minOccupancy : null,
    inServiceSamples(readings).length ? theirs.minOccupancy : null,
  ].map(finiteOrNull).filter((v): v is number => v != null);
  if (mins.length) out.minOccupancy = Math.min(...mins);
  const totals = [mine.totalAttendance, theirs.totalAttendance].map(finiteOrNull).filter((v): v is number => v != null);
  if (totals.length) out.totalAttendance = Math.max(...totals);
  const svc = inServiceSamples(samples);
  if (svc.length) {
    const peakOf = (field: "attendance" | "occupancy") =>
      svc.reduce((m, x) => Math.max(m, finiteOrNull(x[field]) ?? 0), 0);
    out.peakAttendance = Math.max(finiteOrNull(mine.peakAttendance) ?? 0, peakOf("attendance"));
    out.peakOccupancy = Math.max(finiteOrNull(mine.peakOccupancy) ?? 0, peakOf("occupancy"));
  }
  return out;
}

/** A sample an import can take: a stamp and two numbers. */
function isReading(s: unknown): s is AttendanceSample {
  if (typeof s !== "object" || s === null) return false;
  const r = s as Record<string, unknown>;
  return typeof r.t === "string" && finiteOrNull(r.attendance) != null && finiteOrNull(r.occupancy) != null;
}

/**
 * Samples from both recordings in ONE frame, oldest first, with the figures
 * re-derived over the filled gaps.
 *
 * Series are shifted into the earlier baseline (alignAttendance, shared with
 * History's merge). Only IN-SERVICE samples feed the figures: ramp and taper
 * samples are tagged with a `phase` so they do not set the peak.
 *
 * A stored figure bounds the result: the recorder takes peak and lowest off every
 * reading but keeps a sample only every 30 s, so a recompute over samples alone
 * could lower a peak this box saw. Peaks never fall below, nor the lowest rise
 * above, what either recording stored; stored figures are shifted into the merged
 * frame and count only from a recording with in-service samples (a ramp-only
 * record's stored 0 means "none"). Last is the later recording's own;
 * totalAttendance takes the larger. A union with no in-service samples keeps this
 * box's figures.
 *
 * Incoming samples are unvalidated: a non-reading is left out and counted. The
 * samples are not re-based to their first reading (History's recomputeAttendance
 * does that); the merged frame is the earlier record's own.
 */
export function mergeAttendanceRecord(mine: AttendanceRecord, theirs: AttendanceRecord): MergedAttendanceRecord {
  const incoming: unknown[] = Array.isArray(theirs.samples) ? theirs.samples : [];
  const readings = incoming.filter(isReading);
  const skippedSamples = incoming.length - readings.length;
  // A record joined without aligning holds more than one frame and is never
  // aligned on again, so re-imports and chains through a third machine decide
  // the way the first join did.
  const already = mine.attendanceUnaligned
    ? "this box's record already holds recordings joined without aligning them"
    : theirs.attendanceUnaligned
      ? "the archive's record already holds recordings joined without aligning them"
      : null;
  const disagree = already ?? framesDisagree(mine, { ...theirs, samples: readings });
  if (disagree) {
    return { record: fillOnlyAttendance(mine, theirs, readings), frames: "implausible", implausible: disagree, skippedSamples };
  }
  const aligned = alignAttendance(mine, { ...theirs, samples: readings });
  if (aligned.frames === "unknown") {
    return { record: fillOnlyAttendance(mine, theirs, readings), frames: "unknown", skippedSamples };
  }
  const out: AttendanceRecord = {
    ...fillMissingFields(mine, theirs, ["samples", "attendanceBaseline"]),
    samples: aligned.samples,
    attendanceBaseline: aligned.attendanceBaseline,
  };
  const totals = [mine.totalAttendance, theirs.totalAttendance].map(finiteOrNull).filter((v): v is number => v != null);
  if (totals.length) out.totalAttendance = Math.max(...totals);
  const done = { record: out, frames: aligned.frames, skippedSamples, ...(aligned.convertedToRaw ? { convertedToRaw: true } : {}) };

  if (inServiceSamples(aligned.samples).length === 0) return done;

  const side = (r: AttendanceRecord, samples: AttendanceSample[], shift: FrameShift) => {
    const svc = inServiceSamples(samples);
    return { r, shift, svc: svc.length > 0, lastT: svc.length ? Date.parse(svc[svc.length - 1].t) : Number.NaN };
  };
  const here = side(mine, Array.isArray(mine.samples) ? mine.samples : [], aligned.intoShift);
  const there = side(theirs, readings, aligned.fromShift);
  const stored = (field: "peakAttendance" | "peakOccupancy" | "minOccupancy", shifted: boolean) =>
    [here, there].flatMap(({ r, shift, svc }) => {
      const v = svc ? finiteOrNull(r[field]) : null;
      return v == null ? [] : [shifted ? shift(v) : v];
    });

  const stats = attendanceStats(aligned.samples);
  out.peakAttendance = Math.max(stats.peakAttendance, ...stored("peakAttendance", true));
  out.peakOccupancy = Math.max(stats.peakOccupancy, ...stored("peakOccupancy", false));
  const floors = [stats.minOccupancy, ...stored("minOccupancy", false)].filter((v): v is number => v != null);
  out.minOccupancy = floors.length ? Math.min(...floors) : null;

  // Last is the later recording's own last reading, which is up to 30 seconds
  // newer than its last sample; the samples answer only when it stored none.
  const later = there.svc && (!here.svc || there.lastT > here.lastT) ? there : here;
  const lastA = later.svc ? finiteOrNull(later.r.lastAttendance) : null;
  const lastO = later.svc ? finiteOrNull(later.r.lastOccupancy) : null;
  out.lastAttendance = lastA == null ? stats.lastAttendance : Math.max(0, later.shift(lastA));
  out.lastOccupancy = lastO ?? stats.lastOccupancy;
  return done;
}

interface TimelineItem {
  itemId: string;
  sequence?: number;
  startedAt?: unknown;
  endedAt?: unknown;
}
interface TimelineItemTimeEdit {
  itemId: string;
  sequence: number;
  [k: string]: unknown;
}
interface TimelineRecord extends UnreadableItems {
  items?: TimelineItem[];
  itemTimeEdits?: TimelineItemTimeEdit[];
  [k: string]: unknown;
}

/** What a timeline merge produced, and what it could not keep. */
export interface MergedTimelineRecord {
  record: TimelineRecord;
  /** The archive's corrections that should have applied and did not
   *  (MergedRuns.notApplied). Returned rather than dropped in silence — they are
   *  the operator's work, and the import reports them. */
  droppedItemTimeEdits: TimelineItemTimeEdit[];
  /** This box's own corrections the merged record does not take: one naming no
   *  run in it, or one that no longer fits it. Reported apart from the archive's. */
  ownItemTimeEditsDropped: TimelineItemTimeEdit[];
}

/**
 * Union two timelines, and carry BOTH sides' item time corrections, by the
 * same rules as History's merge (mergeRunsKeepingCorrections): this box keeps
 * its runs and its corrections, and the archive's correction of a run both
 * recorded comes across when this box has none, the runs are the same moment,
 * and it fits this box's run.
 */
export function mergeTimelineRecord(theMine: TimelineRecord, theTheirs: TimelineRecord): MergedTimelineRecord {
  // Copies, as mergeSplRecord: the runs are renumbered in place.
  const mine = structuredClone(theMine);
  const theirs = structuredClone(theTheirs);
  // itemTimeEdits is set below, not filled: fillMissingFields would adopt the
  // incoming array wholesale and by value.
  const filled = fillMissingFields(mine, theirs, ["items", "itemTimeEdits", "unreadableItems"]);
  carryUnreadableItems(filled, theirs, true);
  // The merged record's window: this box's, with a gap (an open record's end)
  // filled from the archive's, as every other field is.
  const merged = mergeRunsKeepingCorrections(mine, theirs, { startedAt: filled.startedAt, endedAt: filled.endedAt });
  const record: TimelineRecord = { ...filled, items: merged.items };
  if (merged.edits.length) record.itemTimeEdits = merged.edits;
  else delete record.itemTimeEdits;
  return { record, droppedItemTimeEdits: merged.notApplied, ownItemTimeEditsDropped: [...merged.orphaned, ...merged.ownRemoved] };
}

/**
 * Union two CSV texts as multisets of whole rows: each distinct row ends up with
 * max(copies here, copies incoming) copies. Re-importing a box's own archive
 * changes nothing (equal counts); two different rows stamped in the same
 * millisecond both survive (a redundant pair recording one service); and a row
 * that is genuinely there twice (two presses logged in one millisecond) is never
 * collapsed to one, whichever side holds both. A doubled row on a retry is
 * acceptable, a lost one is not. Sorted by the first column (the timestamp). Returns null when the headers disagree, since rows written
 * against different column sets cannot be interleaved: the import refuses the
 * archive before writing anything (see csvMergeFault in archive-bundle.ts) rather
 * than keep one side's file.
 */
export function mergeCsv(mine: string, theirs: string, parse: (t: string) => string[][], encode: (r: (string | number | null)[]) => string): string | null {
  const a = parse(mine);
  const b = parse(theirs);
  if (a.length === 0) return theirs;
  if (b.length === 0) return mine;
  const header = a[0];
  if (header.length !== b[0].length || !header.every((h, i) => h === b[0][i])) return null;

  // Keyed on the cells under the header (a torn row's glued tail cut, as
  // History Merge's rewrite cuts it), so a row an earlier merge trimmed still
  // matches the untrimmed copy in an older archive.
  const rowKey = (r: string[]) => JSON.stringify(cellsUnder(header, r));
  // Copies of each row this box holds that an incoming copy has not yet matched.
  const unmatched = new Map<string, number>();
  for (const r of a.slice(1)) unmatched.set(rowKey(r), (unmatched.get(rowKey(r)) ?? 0) + 1);
  const extra = b.slice(1).filter((r) => {
    const k = rowKey(r);
    const n = unmatched.get(k) ?? 0;
    if (n === 0) return true;
    unmatched.set(k, n - 1);
    return false;
  });
  const rows = [...a.slice(1), ...extra].sort((x, y) => x[0].localeCompare(y[0]));
  return [header, ...rows].map((r) => encode(r)).join("");
}
