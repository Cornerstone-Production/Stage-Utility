// Close history records left open at boot. A live recorder reopens its record.
// End at the latest moment the occurrence's records show the service running.
// See repairOldBootCloses for records left half-closed by an earlier boot repair.

import type { ServiceAttendance, ServiceSplHistory, ServiceTimeline } from "../types/stage.js";
import { attendanceStore } from "./attendance-store.js";
import { errorMessage } from "./errors.js";
import { historyRepairsStore } from "./history-repairs-store.js";
import { scrub, scrubCause } from "./scrub.js";
import { splHistoryStore } from "./spl-history-store.js";
import { serviceTimelineStore } from "./service-timeline-store.js";
import { closeTimelineItem, closeTimelineItems, stampItemEnds } from "./service-recorder.js";

interface OpenRecord {
  serviceKey: string;
  startedAt: string;
  endedAt: string | null;
  samples?: { t: string }[];
  items?: { startedAt?: string; endedAt?: string | null }[];
}

/** Best "end" for an orphan from its own stamps = the latest timestamp it holds
 *  (last sample / item), falling back to when it started — never a boot-time
 *  "now" that could be days later than the real end. */
function latestOwnMs(rec: OpenRecord): number {
  let best = Date.parse(rec.startedAt);
  if (!Number.isFinite(best)) best = Date.now();
  for (const s of Array.isArray(rec.samples) ? rec.samples : []) {
    const p = s ? Date.parse(s.t) : NaN;
    if (Number.isFinite(p) && p > best) best = p;
  }
  for (const it of rec.items ?? []) {
    for (const v of [it.endedAt, it.startedAt]) {
      const p = v ? Date.parse(v) : NaN;
      if (Number.isFinite(p) && p > best) best = p;
    }
  }
  return best;
}

/**
 * Attendance keeps sampling through long items, where item timestamps only mark changes.
 * Use the last in-service sample per occurrence, including pre-roll before SERVICE START.
 * Exclude all `post` samples and any `pre` sample at or after serviceStartedAt.
 * Include closed attendance records and skip missing samples.
 */
function inServiceWitness(records: ServiceAttendance[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const rec of records) {
    const serviceStartMs = rec.serviceStartedAt ? Date.parse(rec.serviceStartedAt) : NaN;
    for (const s of rec.samples ?? []) {
      if (!s || s.phase === "post") continue;
      const t = Date.parse(s.t);
      if (!Number.isFinite(t)) continue;
      if (s.phase === "pre" && Number.isFinite(serviceStartMs) && t >= serviceStartMs) continue;
      if (t > (out.get(rec.serviceKey) ?? -Infinity)) out.set(rec.serviceKey, t);
    }
  }
  return out;
}

/** The same map, with the last tick each item recorder saw the service running. */
function withLastSeen(witness: Map<string, number>, records: { serviceKey: string; lastSeenLiveAt?: string }[]): Map<string, number> {
  for (const { serviceKey, lastSeenLiveAt } of records) {
    const t = Date.parse(lastSeenLiveAt ?? "");
    if (t > (witness.get(serviceKey) ?? -Infinity)) witness.set(serviceKey, t);
  }
  return witness;
}

/** End a record's open items by `close`, each marked an estimate: nobody saw them end, and a
 *  recorder that resumes the service may learn better (interrupted-item.ts). */
function closeEstimated(items: { endedAt: string | null; endEstimated?: true }[], close: () => void): void {
  const open = items.filter((it) => !it.endedAt);
  close();
  for (const it of open) it.endEstimated = true;
}

/** The end for an orphan, and whether a clock saw the service run up to it. */
function endFor(rec: OpenRecord, witness: Map<string, number>): { iso: string; measured: boolean } {
  const own = latestOwnMs(rec);
  const seen = witness.get(rec.serviceKey);
  const measured = seen != null && seen > own;
  return { iso: new Date(measured ? seen : own).toISOString(), measured };
}

/** Names the repair below in the marker store; a new repair gets a new id. */
const OLD_BOOT_CLOSE_REPAIR = "old-boot-close-gaps";
/** Each repaired record's file as it was is kept beside it under this suffix. */
export const REPAIR_BACKUP_SUFFIX = "before-repair";

/** What a repair did, record by record. `waiting` is why it wrote nothing. */
export interface GapRepairResult {
  repaired: string[];
  leftAsIs: string[];
  failed: string[];
  waiting: string | null;
}

/** The latest moment any of these items holds, start or end. */
function latestItemStampMs(items: { startedAt?: string | null; endedAt?: string | null }[]): number {
  let best = -Infinity;
  for (const it of items) {
    for (const v of [it.startedAt, it.endedAt]) {
      const ms = v ? Date.parse(v) : NaN;
      if (Number.isFinite(ms) && ms > best) best = ms;
    }
  }
  return best;
}

/** A later of two ISO stamps (the first when the second cannot be read). */
function laterIso(a: string, b: string | null): string {
  const bMs = b ? Date.parse(b) : NaN;
  return Number.isFinite(bMs) && bMs > Date.parse(a) ? b! : a;
}

/**
 * Repair a boot-close gap in closed history, optionally limited to imported or rebuilt keys.
 * A gap is an open SPL item or a timeline item with no end or a readable start and no length.
 *
 * Repair only the item that was on air. SPL uses its sole open item. Timeline uses the
 * gap item with no end or with an end at the latest item timestamp. A step back can
 * reopen an earlier entry with its original start, so start order would pick the wrong item.
 * Leave ambiguous matches and gaps on other items alone.
 *
 * End at the later of the record's latest timestamp and last in-service attendance sample.
 * A timeline gets a length only when attendance measured it. Preserve an existing item
 * end when unmeasured and preserve any later record end, including an operator edit.
 *
 * Open records belong to the live recorder or reconcileOpenRecords. Write nothing
 * while attendance is unreadable, since a short repair could hide the gap permanently.
 */
export async function repairBootCloseGaps(only?: ReadonlySet<string>): Promise<GapRepairResult> {
  const result: GapRepairResult = { repaired: [], leftAsIs: [], failed: [], waiting: null };
  const attendance = await attendanceStore.list();
  const attendanceUnread = attendanceStore.unreadable();
  if (attendanceUnread) {
    result.waiting = scrubCause(attendanceUnread.message);
    console.log(`[reconcile] records closed at boot are not repaired while an attendance record cannot be read: ${result.waiting}`);
    return result;
  }
  const witness = inServiceWitness(attendance);
  const say = (key: string, line: string) => console.log(`[reconcile] ${scrub(key)}: ${line}`);
  const leave = (key: string, why: string) => {
    result.leftAsIs.push(key);
    say(key, `closed at boot with ${why}, so it is left as it is`);
  };
  const endPhrase = (end: { iso: string; measured: boolean }) =>
    `${end.iso} (${end.measured ? "the last in-service people count" : "the latest stamp its items hold"})`;
  const save = async <T extends { serviceKey: string }>(
    store: { replaceKeepingPrior(r: T, suffix: string): Promise<boolean> },
    next: T,
    done: string,
  ): Promise<void> => {
    try {
      const copied = await store.replaceKeepingPrior(next, REPAIR_BACKUP_SUFFIX);
      result.repaired.push(next.serviceKey);
      say(
        next.serviceKey,
        `repaired a record closed at boot: ${done}; ${copied ? "the file as it was is kept" : "an earlier copy of it is already kept, and stays"} beside it as *.${REPAIR_BACKUP_SUFFIX}`,
      );
    } catch (err) {
      result.failed.push(next.serviceKey);
      say(next.serviceKey, `could not repair a record closed at boot (${scrubCause(errorMessage(err))}), so it is left as it is`);
    }
  };
  const wanted = (key: string) => !only || only.has(key);

  for (const rec of await splHistoryStore.list()) {
    if (rec.endedAt == null || !wanted(rec.serviceKey)) continue;
    const gap = rec.items.filter((it) => it.endedAt == null);
    if (gap.length === 0) continue;
    if (gap.length > 1) {
      leave(rec.serviceKey, `${gap.length} items with no end, more than the one any close leaves`);
      continue;
    }
    const end = endFor(rec, witness);
    const next: ServiceSplHistory = structuredClone(rec);
    stampItemEnds([next.items[rec.items.indexOf(gap[0]!)]!], end.iso);
    next.endedAt = laterIso(end.iso, rec.endedAt);
    await save(splHistoryStore, next, `the SPL item it left running closed at ${endPhrase(end)}`);
  }

  for (const rec of await serviceTimelineStore.list()) {
    if (rec.endedAt == null || !wanted(rec.serviceKey)) continue;
    const { items } = rec;
    const unmeasured = items.filter(
      (it) => it.endedAt == null || (it.actualDurationSec == null && Number.isFinite(Date.parse(it.startedAt))),
    );
    if (unmeasured.length === 0) continue;
    const latest = latestItemStampMs(items);
    const onAir = unmeasured.filter((it) => it.endedAt == null || Date.parse(it.endedAt) === latest);
    const others = unmeasured.length - onAir.length;
    if (onAir.length !== 1) {
      leave(
        rec.serviceKey,
        onAir.length > 1
          ? `${onAir.length} items with no end or no length at its end, more than the one any close leaves`
          : `${others} item(s) with no length that were not on air at its end, which nothing measured`,
      );
      continue;
    }
    const gapItem = onAir[0]!;
    const othersNote = others > 0 ? `; ${others} other item(s) with no length, not on air at its end, left as they are` : "";
    const end = endFor(rec, witness);
    if (!end.measured && gapItem.endedAt != null) {
      leave(rec.serviceKey, `no length on the item that was on air, and no in-service people count after that item began${othersNote}`);
      continue;
    }
    const next: ServiceTimeline = structuredClone(rec);
    const item = next.items[rec.items.indexOf(gapItem)]!;
    // Closed from the start, as the recorder's close does: the end the old
    // close gave it was a guess this rule does not make.
    if (end.measured) closeTimelineItem(item, end.iso);
    else stampItemEnds([item], end.iso);
    next.endedAt = laterIso(end.iso, rec.endedAt);
    const length =
      item.actualDurationSec != null ? `a length of ${item.actualDurationSec} s` : end.measured ? "no length (its start cannot be read)" : "no length (nothing counted people past its start)";
    await save(serviceTimelineStore, next, `the timeline item that was on air closed at ${endPhrase(end)} with ${length}${othersNote}`);
  }
  return result;
}

/** Repair imported or rebuilt records. Clear the boot marker on failure so the next boot retries. */
export async function repairArrivedRecords(keys: ReadonlySet<string>): Promise<GapRepairResult> {
  const retryAtNextStart = async () => {
    await historyRepairsStore.update((done) => {
      const rest = { ...done };
      delete rest[OLD_BOOT_CLOSE_REPAIR];
      return rest;
    });
    console.log("[reconcile] what could not be repaired is tried again when the server next starts");
  };
  let result: GapRepairResult;
  try {
    result = await repairBootCloseGaps(keys);
  } catch (err) {
    // A marker that cannot be taken back stays set, so the next start skips the
    // repair: both failures go to the caller, which would otherwise report a retry
    // that will not happen.
    try {
      await retryAtNextStart();
    } catch (markerErr) {
      throw new AggregateError(
        [err, markerErr],
        `${errorMessage(err)}; not tried again at the next start either: ${errorMessage(markerErr)}`,
        { cause: markerErr },
      );
    }
    throw err;
  }
  if (result.waiting || result.failed.length) await retryAtNextStart();
  return result;
}

/** Repair every record once per install. Mark completion only after all reads and saves
 *  succeed, so boot retries failures and skips rechecking gaps it cannot measure. */
async function repairOldBootCloses(): Promise<GapRepairResult | null> {
  if ((await historyRepairsStore.load())[OLD_BOOT_CLOSE_REPAIR]) return null;
  const result = await repairBootCloseGaps();
  if (result.waiting) return result;
  const unread = splHistoryStore.unreadable() ?? serviceTimelineStore.unreadable();
  if (unread) {
    console.log(`[reconcile] the repair of records an older version closed at boot runs again next boot: ${scrubCause(unread.message)}`);
  } else if (result.failed.length === 0) {
    await historyRepairsStore.update((done) => ({ ...done, [OLD_BOOT_CLOSE_REPAIR]: new Date().toISOString() }));
  }
  return result;
}

/** The records in `listed` still open, each fetched again as get()'s copy. */
async function openRecords<T extends { serviceKey: string; endedAt?: string | null }>(
  store: { get(key: string): Promise<T | null> },
  listed: readonly T[],
): Promise<T[]> {
  const open: T[] = [];
  for (const r of listed) {
    if (r.endedAt != null) continue;
    const copy = await store.get(r.serviceKey);
    if (copy) open.push(copy);
  }
  return open;
}

/** An open record closed by closeOpenRecords, and the end it was given. */
export interface ClosedRecord {
  serviceKey: string;
  store: "attendance" | "spl" | "timeline";
  endedAt: string;
  /** True when an in-service people count or a recorder's last tick saw the service run to that end. */
  measured: boolean;
}

/** What closeOpenRecords did: each record closed, and each whose save failed, with why. */
export interface CloseResult {
  closed: ClosedRecord[];
  failed: { serviceKey: string; store: ClosedRecord["store"]; reason: string }[];
}

/**
 * Close the open records no recorder is writing, at the end endFor gives them:
 * the last moment their own stamps, an in-service people count or a recorder's
 * last tick show the service running, never "now". `only` limits it to those keys (an import's);
 * a key `held` answers true for is left open, since a recorder here is writing
 * it. A save that fails is returned in `failed` and the rest still closed.
 */
export async function closeOpenRecords(
  opts: { only?: ReadonlySet<string>; held?: (serviceKey: string) => boolean } = {},
): Promise<CloseResult> {
  const attendance = await attendanceStore.list();
  const witness = withLastSeen(inServiceWitness(attendance), [...(await splHistoryStore.list()), ...(await serviceTimelineStore.list())]);
  const wanted = (key: string) => (!opts.only || opts.only.has(key)) && !opts.held?.(key);
  const result: CloseResult = { closed: [], failed: [] };
  const save = async <T extends { serviceKey: string }>(
    store: ClosedRecord["store"],
    upsert: (r: T) => Promise<void>,
    rec: T,
    end: { iso: string; measured: boolean },
  ) => {
    try {
      await upsert(rec);
      result.closed.push({ serviceKey: rec.serviceKey, store, endedAt: end.iso, measured: end.measured });
    } catch (err) {
      result.failed.push({ serviceKey: rec.serviceKey, store, reason: errorMessage(err) });
    }
  };

  // Each open record is fetched with get(), which hands out a copy: list()
  // answers the cached records, and closing one of those in place before a
  // save that failed left it served as closed until the next restart.
  for (const rec of await openRecords(attendanceStore, attendance.filter((r) => wanted(r.serviceKey)))) {
    const end = endFor(rec, witness);
    rec.endedAt = end.iso;
    await save("attendance", (r) => attendanceStore.upsert(r), rec, end);
  }
  for (const rec of await openRecords(splHistoryStore, (await splHistoryStore.list()).filter((r) => wanted(r.serviceKey)))) {
    const end = endFor(rec, witness);
    closeEstimated(rec.items, () => stampItemEnds(rec.items, end.iso));
    rec.endedAt = end.iso;
    await save("spl", (r) => splHistoryStore.upsert(r), rec, end);
  }
  for (const rec of await openRecords(serviceTimelineStore, (await serviceTimelineStore.list()).filter((r) => wanted(r.serviceKey)))) {
    const end = endFor(rec, witness);
    const unended = rec.items.some((it) => !it.endedAt);
    closeEstimated(rec.items, () => (end.measured ? closeTimelineItems(rec.items, end.iso) : stampItemEnds(rec.items, end.iso)));
    if (unended && !end.measured) {
      // Nothing saw the last item run past its own start, so its length is
      // unknown, and stays null rather than reading as a two-second item.
      console.log(
        `[reconcile] ${scrub(rec.serviceKey)}: nothing saw the service running after the last item change, so that item is closed with no length`,
      );
    }
    rec.endedAt = end.iso;
    await save("timeline", (r) => serviceTimelineStore.upsert(r), rec, end);
  }
  return result;
}

export async function reconcileOpenRecords(): Promise<void> {
  // Repair earlier closes first and defer any repair failure until open records are closed.
  let repairFailure: unknown = null;
  try {
    const repair = await repairOldBootCloses();
    if (repair && repair.repaired.length + repair.leftAsIs.length + repair.failed.length > 0) {
      console.log(
        `[reconcile] records an older version closed at boot: ${repair.repaired.length} repaired, ${repair.leftAsIs.length} left as they are, ${repair.failed.length} could not be saved`,
      );
    }
  } catch (err) {
    console.log(`[reconcile] the repair of records an older version closed at boot failed, and runs again next boot: ${scrubCause(errorMessage(err))}`);
    repairFailure = err;
  }
  const { closed, failed } = await closeOpenRecords();
  if (closed.length > 0) console.log(`[reconcile] closed ${closed.length} orphaned open record(s) from a prior run`);
  if (repairFailure) throw repairFailure;
  if (failed.length > 0) {
    throw new Error(`could not save ${failed.length} closed record(s), first ${failed[0]!.serviceKey}: ${failed[0]!.reason}`);
  }
}
