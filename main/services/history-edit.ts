// history-edit.ts — Post-hoc correction of finalized service records. Recordings
// are otherwise write-once; these let an operator fix a bad capture (e.g. a service
// that kept "recording" through a parked Stream Buffer) instead of only deleting it.
//
// All three records (timeline, attendance, SPL) share a serviceKey, so editing the
// service window applies to each: the raw samples are kept, so aggregates re-derive.

import { ATTENDANCE_REMOVED_CHANNEL, TIMELINE_REMOVED_CHANNEL, type AttendanceSample } from "../types/history.js";
import type { BaptismSession, ServiceAttendance, ServiceItemTimeEdit, ServiceTimeline } from "../types/stage.js";
import { serviceDirPath } from "./archive/archive-paths.js";
import { alignAttendance, recomputeAttendance, type RebaseSkipped } from "./attendance-aggregate.js";
import { readArchiveRows } from "./archive/archive-rows.js";
import { mergeItemRuns } from "./archive/merge-records.js";
import { rebuildSplRecord, rebuildTimelineRecord } from "./archive/rebuild.js";
import { rebuildBaptismSessions, readBaptismRows, type BaptismRow } from "./archive/rebuild-baptism.js";
import { sampleArchive } from "./archive/sample-archive.js";
import { errorMessage } from "./errors.js";
import { scrub, scrubCause } from "./scrub.js";
import { serviceTimelineStore } from "./service-timeline-store.js";
import { attendanceStore } from "./attendance-store.js";
import { baptismStore, MAX_SESSIONS as MAX_BAPTISM_SESSIONS } from "./baptism-store.js";
import { baptismTimerService } from "./baptism-timer-service.js";
import { settingsStore, DEFAULT_TAPER_WINDOW } from "./settings-store.js";
import { splHistoryStore } from "./spl-history-store.js";
import { broadcast } from "./broadcaster.js";
import { deleteAnnounced } from "./history-removed.js";
import {
  bindItemTimeEdits,
  broadcastTimeline,
  clampItemTimeEdits,
  logOrphanedItemTimeEdits,
  overlaidTimeline,
  rekeyItemTimeEdits,
} from "./history-item-times.js";
import { clockOf } from "./app-timezone.js";
import { repairArrivedRecords } from "./reconcile-records.js";
import { plural } from "./plural.js";
import { WriteQueue } from "./write-queue.js";
import { attendanceRecorder } from "./attendance-recorder.js";
import { clampItemsToWindow, closeTimelineItem, laterEnd } from "./service-recorder.js";
import { splRecorder } from "./spl-recorder.js";
import { serviceTimelineRecorder } from "./service-timeline-recorder.js";

/** Every recorder that holds a copy of a service record. Named once: each of the
 *  three has to be released before any edit here, and doing it per-store was how
 *  two of these paths ended up without a forget() at all. */
const RECORDERS = [serviceTimelineRecorder, attendanceRecorder, splRecorder];

/** Thrown past the route handlers so remote-server can answer 409. */
export class ServiceIsLiveError extends Error {
  readonly status = 409;
  /** Machine-readable, alongside the human sentence in `message` — a 409
   *  is a decision, not a failure, and a caller that needs to tell THIS
   *  decision from NoRawRowsError's own 409 (both refuse to rebuild, for
   *  opposite reasons) cannot do that from the status code alone. See
   *  `error()` in routes/context.ts, which is what actually puts this on
   *  the wire. */
  readonly code = "live";
  constructor(action: string) {
    super(`That service is recording right now — it cannot be ${action} until it ends.`);
    this.name = "ServiceIsLiveError";
  }
}

/** Thrown when a recorder is holding a closed record it could not save yet. */
export class ServiceNotSavedError extends Error {
  readonly status = 409;
  readonly code = "unsaved";
  constructor(action: string, serviceKey: string) {
    super(
      `The service ${scrub(serviceKey)} has not been saved yet — the disk refused its last save, which keeps being retried. It cannot be ${action} until it is saved.`,
    );
    this.name = "ServiceNotSavedError";
  }
}

/**
 * Refuse a service a recorder is holding unsaved (see saveClosed in
 * service-recorder.ts). The store has an older copy or none, so an edit
 * would work from that and forget() would drop the only current one.
 */
export function assertSaved(action: string, ...serviceKeys: string[]): void {
  for (const k of serviceKeys) if (RECORDERS.some((r) => r.isHolding(k))) throw new ServiceNotSavedError(action, k);
}

/**
 * Whether any recorder is actively writing this serviceKey right now — the
 * ONE definition of "live" for a service. `assertNotLive` refuses on it, and
 * `GET /api/history/live` (history-routes.ts) answers it directly, so the
 * route and the refusal are always asking the identical question at the
 * instant either one runs — the server cannot disagree with itself the way a
 * client-side approximation once could (reading a just-ended service as still
 * live until the next unrelated tick, or a live one as safe the moment any
 * OTHER service's record happened to broadcast).
 *
 * A CLIENT that asks this over HTTP can still hold a stale answer for as long
 * as it takes to ask again — the network round trip and the time between asks
 * are real. That is what the header's own re-ask schedule (on mount, on a
 * target change, on every relevant push, and a slow backstop interval) is
 * for, and why it re-asks once more immediately before posting rather than
 * trusting whatever it last heard.
 */
export function isServiceLive(serviceKey: string): boolean {
  return RECORDERS.some((r) => r.isRecording(serviceKey));
}

/**
 * Refuse to touch a record the recorders are still writing.
 *
 * Every function in this file rewrites a stored record, and a recorder holding
 * the same record will persist its own copy over the result on its next
 * debounce. forget() releases that copy, but for a LIVE service it only moves
 * the problem: the next tick re-establishes the same key and starts a fresh,
 * empty record seconds later — a delete that appeared to work and then came
 * back, looking to the operator like a bad capture rather than their own click.
 *
 * There is no ordering that wins this. The operator's edit and the live tick are
 * both correct about the record they hold. So the answer is not to race: while
 * the service is running, its history is not editable. Correcting a recording
 * is a post-hoc repair — that is what this whole file is for — and the service
 * ending is minutes away.
 */
export function assertNotLive(serviceKey: string, action: string): void {
  if (isServiceLive(serviceKey)) throw new ServiceIsLiveError(action);
}

/**
 * Refuse to touch a service that is live, held unsaved by a recorder, or whose
 * record is on disk and could not be read. Every edit here reads the record and
 * writes back what it derived, and one it could not read answers as absent (see
 * keyed-record-store.ts), so the edits stay off it until the server restarts
 * with it readable.
 */
async function assertEditable(action: string, ...serviceKeys: string[]): Promise<void> {
  for (const k of serviceKeys) assertNotLive(k, action);
  assertSaved(action, ...serviceKeys);
  for (const store of [serviceTimelineStore, attendanceStore, splHistoryStore]) {
    for (const k of serviceKeys) await store.assertReadable(k);
  }
}

/** Release every recorder's copy of these keys. Called BEFORE the first awaited
 *  write, never after: a debounce that fires mid-await writes the pre-edit
 *  record back over the one just saved. Checks again that none is held
 *  unsaved, with no await in between: a split during assertEditable's awaits
 *  can hold one, and forget() would drop the only current copy. */
function forgetAll(...serviceKeys: string[]): void {
  assertSaved("changed", ...serviceKeys);
  for (const r of RECORDERS) for (const k of serviceKeys) r.forget(k);
}

/**
 * The edits below each read their records with get(), which hands out copies,
 * and write them back. Run one at a time, so an edit arriving while another is
 * saving reads the record after that save rather than before it, and does not
 * save over it: two checkboxes clicked in quick succession both stick. Delete
 * runs on the same queue, or an edit read before it would write the deleted
 * record back after it.
 */
const edits = new WriteQueue();
function oneEditAtATime<A extends unknown[], R>(edit: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return (...args) => edits.enqueue(() => edit(...args));
}

/**
 * Delete a service recording — all three records, in one place.
 *
 * The three stores were deleted by three separate routes, and the History panel
 * called exactly one of them, so "Delete recording" removed the timeline and
 * left the SPL and attendance records behind: invisible, undeletable through
 * the UI, and counted by every aggregate that reads those stores. The two
 * settings panels that called the other two routes were removed as unreachable
 * dead code, which is what took the last callers with them.
 *
 * The raw archive is deliberately NOT removed. It is the source of truth the
 * records are derived from, a delete of it cannot be undone, and nothing reads
 * it for a service with no record. Removing an operator's raw samples is a
 * bigger decision than "delete this recording" asks for.
 */
export const deleteServiceRecords = oneEditAtATime(async function deleteServiceRecords(
  serviceKey: string,
): Promise<{ deleted: boolean; records: string[] }> {
  await assertEditable("deleted", serviceKey);
  forgetAll(serviceKey);
  // Each one gone is announced, so an open History page on another screen drops
  // the row (this one's page already has). SPL has no live list to drop it from.
  const stores = [
    ["timeline", serviceTimelineStore, TIMELINE_REMOVED_CHANNEL],
    ["attendance", attendanceStore, ATTENDANCE_REMOVED_CHANNEL],
    ["spl", splHistoryStore, null],
  ] as const;
  // Settled, not all: a store that fails does not stop the others' deletes or
  // their announcements. The first failure is still the caller's.
  const gone = await Promise.allSettled(stores.map(([, store, channel]) => deleteAnnounced(store, channel, serviceKey)));
  const failed = gone.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  const records = stores.filter((_, i) => (gone[i] as PromiseFulfilledResult<boolean>).value).map(([name]) => name as string);
  return { deleted: records.length > 0, records };
});

/** The ramp/taper windows the recorder samples with, in ms. */
async function taperMs(): Promise<{ pre: number; post: number }> {
  const tw = (await settingsStore.get()).taperWindow ?? DEFAULT_TAPER_WINDOW;
  return { pre: Math.max(0, tw.preMin) * 60_000, post: Math.max(0, tw.postMin) * 60_000 };
}

/**
 * Re-window a record's samples WITHOUT throwing the ramp and taper away.
 *
 * A sample is an observation; the window is metadata about it. The arrival ramp
 * and the emptying-room taper live OUTSIDE the window on purpose — the recorder
 * tags them `pre`/`post` for exactly that reason, and `recomputeAttendance`
 * already keeps tagged samples out of Peak/Lowest/Last while leaving them in
 * the curve.
 *
 * This used to be a filter to the window itself, followed by an upsert. So the
 * first time anyone corrected an end time by a minute, every ramp and taper
 * sample was deleted from the stored record — the fade they were looking at
 * vanished, permanently, as a side effect of a timing fix.
 *
 * What survives is anything inside the ramp/taper windows, re-tagged against
 * the NEW window. A genuine trim still drops what falls outside those, which is
 * what trimming a bad capture is for.
 */
function rewindowSamples(att: ServiceAttendance, taper: { pre: number; post: number }): AttendanceSample[] {
  const start = Date.parse(att.startedAt);
  const end = att.endedAt ? Date.parse(att.endedAt) : Number.NaN;
  const lo = Number.isFinite(start) ? start - taper.pre : -Infinity;
  const hi = Number.isFinite(end) ? end + taper.post : Infinity;

  const out: AttendanceSample[] = [];
  for (const s of att.samples) {
    const t = Date.parse(s.t);
    // An unparseable stamp is not evidence the sample is unwanted, and dropping
    // it would be the same silent deletion in a smaller coat.
    if (!Number.isFinite(t)) { out.push(s); continue; }
    if (t < lo || t > hi) continue;
    const phase = Number.isFinite(start) && t < start ? "pre"
      : Number.isFinite(end) && t > end ? "post"
      : undefined;
    // Rebuilt rather than mutated: phase has to be ABSENT in-service, and
    // assigning undefined leaves the key present for anything reading `in`.
    const next: AttendanceSample = { t: s.t, attendance: s.attendance, occupancy: s.occupancy };
    if (phase) next.phase = phase;
    out.push(next);
  }
  return out;
}

/** What a window edit deleted, or would have: per record, what fell outside. */
export interface WindowTrim {
  /** Timeline items that started after the new end. */
  items: number;
  /** Item time corrections whose run went with them. */
  itemTimeEdits: number;
  /** Attendance samples outside the new window and its ramp and taper. */
  samples: number;
  /** SPL items that started after the new end. */
  splItems: number;
}

function trimTotal(t: WindowTrim): number {
  return t.items + t.itemTimeEdits + t.samples + t.splItems;
}

/** "3 items, 1 item time correction and 240 attendance samples" — nonzero parts only. */
function describeTrim(t: WindowTrim): string {
  const parts = ([
    [t.items, "timeline item"],
    [t.itemTimeEdits, "item time correction"],
    [t.samples, "attendance sample"],
    [t.splItems, "SPL item"],
  ] as const).filter(([n]) => n > 0).map(([n, noun]) => plural(n, noun));
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts.join("");
}

/** A window that would delete recorded data, sent without saying that is meant.
 *  409 with a code, so the page can name what would go and ask. */
export class WindowTrimsDataError extends Error {
  readonly status = 409;
  readonly code = "trims-data";
  constructor(readonly trim: WindowTrim) {
    super(`That window would delete ${describeTrim(trim)} recorded outside it. Nothing was changed.`);
    this.name = "WindowTrimsDataError";
  }
}

/** A window that is not one: an unreadable stamp, or an end not after its start. */
export class InvalidWindowError extends Error {
  readonly status = 400;
  readonly code = "invalid-window";
  constructor(message: string) {
    super(message);
    this.name = "InvalidWindowError";
  }
}

/**
 * Adjust a service's start/end window across all three records: drop timeline
 * and SPL items that start after the new end and close those still running at
 * it (clampItemsToWindow, one rule for both), re-window the attendance samples,
 * and recompute derived values. Either stamp may be omitted to leave it
 * unchanged.
 *
 * Trimming is what this is for — a capture that kept recording through a parked
 * Stream Buffer is cut back to the service — and it deletes recorded data.
 * Rebuild from raw can re-derive the items from the raw rows, but it
 * re-derives attendance from these same stored samples, so a dropped sample
 * does not come back. So an edit that would drop anything is
 * REFUSED unless `trim` says it is meant, and the refusal names what would go.
 * Without that, a browser that sent the window back a day out (its calendar
 * past the app zone's) deleted a whole service on a Save nobody had changed
 * anything in.
 *
 * Everything is derived first and written only once the edit is allowed; the
 * records come from get(), which hands out copies, so a refusal changes nothing.
 */
export const editServiceWindow = oneEditAtATime(async function editServiceWindow(
  serviceKey: string,
  opts: { startedAt?: string; endedAt?: string; trim?: boolean },
): Promise<WindowTrim> {
  for (const [name, iso] of [["start", opts.startedAt], ["end", opts.endedAt]] as const) {
    if (iso != null && !Number.isFinite(Date.parse(iso))) {
      throw new InvalidWindowError(`The ${name} time is not a time, so the window was not changed.`);
    }
  }
  await assertEditable("re-windowed", serviceKey);

  const endMs = opts.endedAt ? Date.parse(opts.endedAt) : null;
  const trim: WindowTrim = { items: 0, itemTimeEdits: 0, samples: 0, splItems: 0 };
  const rewindow = <T extends { startedAt: string; endedAt?: string | null }>(next: T | null): T | null => {
    if (!next) return null;
    if (opts.startedAt) next.startedAt = opts.startedAt;
    if (opts.endedAt) next.endedAt = opts.endedAt;
    const s = Date.parse(next.startedAt);
    const e = next.endedAt ? Date.parse(next.endedAt) : Number.NaN;
    if (Number.isFinite(s) && Number.isFinite(e) && e <= s) {
      throw new InvalidWindowError("The end has to be after the start, so the window was not changed.");
    }
    return next;
  };

  const tl = rewindow(await serviceTimelineStore.get(serviceKey));
  let orphaned: ServiceItemTimeEdit[] = [];
  if (tl) {
    if (endMs != null) {
      const fit = clampItemsToWindow(tl.items, endMs, closeTimelineItem);
      tl.items = fit.kept;
      trim.items = fit.dropped;
    }
    // The items have been trimmed to the new window; the corrections OVER them
    // had not been, so a recording trimmed to fifteen minutes could still show
    // an eighty-five minute item. Clamped the same way the items just were.
    const clamped = clampItemTimeEdits(tl);
    orphaned = clamped.orphaned;
    trim.itemTimeEdits = orphaned.length;
    if (clamped.edits.length) tl.itemTimeEdits = clamped.edits;
    else delete tl.itemTimeEdits;
  }

  const att = rewindow(await attendanceStore.get(serviceKey));
  let attSkipped: RebaseSkipped | null = null;
  if (att) {
    const before = att.samples.length;
    att.samples = rewindowSamples(att, await taperMs());
    trim.samples = before - att.samples.length;
    attSkipped = recomputeAttendance(att);
  }

  const spl = rewindow(await splHistoryStore.get(serviceKey));
  if (spl && endMs != null) {
    // Closed the way the timeline's items just were: an SPL item still running
    // at the new end ends there too, rather than past the service its timeline
    // twin was cut back to. Its levels are not re-derived (see clampItemsToWindow).
    const fit = clampItemsToWindow(spl.items, endMs, (it, endIso) => { it.endedAt = endIso; });
    spl.items = fit.kept;
    trim.splItems = fit.dropped;
  }

  if (trimTotal(trim) > 0) {
    if (!opts.trim) {
      console.warn(
        `[history] ${scrub(serviceKey)}: refused a window edit that would delete ${scrub(describeTrim(trim))} — not sent as a trim.`,
      );
      throw new WindowTrimsDataError(trim);
    }
    console.warn(`[history] ${scrub(serviceKey)}: window edit trimmed ${scrub(describeTrim(trim))}.`);
  }

  // The delete and merge paths were given this when a record was found
  // resurrecting itself; the two edit paths were missed, so a trimmed window
  // survived only until the recorder's next debounce wrote the untrimmed copy
  // back over it. After every refusal above, so a refused edit changes nothing,
  // and before the first write, as forgetAll requires.
  forgetAll(serviceKey);

  if (tl) {
    logOrphanedItemTimeEdits(tl.serviceKey, "the new service window", orphaned);
    await serviceTimelineStore.upsert(tl);
    broadcastTimeline(tl);
  }
  if (att) {
    await attendanceStore.upsert(att);
    broadcast("attendance:history", att);
    sayNotRebased(serviceKey, "window edit", attSkipped);
  }
  if (spl) {
    await splHistoryStore.upsert(spl);
    broadcast("spl:history", spl);
  }
  return trim;
});

/** Set a per-item override for whether it counts toward the service timers (wins
 *  over the auto buffer/pre-service default).
 *
 *  A plan item can appear in a record more than once — reprised, or run again in
 *  a second service that landed here before the occurrence split caught up. The
 *  override is a statement about the PLAN item, so it applies to every entry for
 *  that id; `find` would have set it on one and left the row the operator clicked
 *  unchanged. */
export const setItemCounted = oneEditAtATime(async function setItemCounted(serviceKey: string, itemId: string, counted: boolean): Promise<void> {
  await assertEditable("edited", serviceKey);
  forgetAll(serviceKey); // see editServiceWindow
  const tl = await serviceTimelineStore.get(serviceKey);
  if (!tl) return;
  const hits = tl.items.filter((x) => x.itemId === itemId);
  if (hits.length === 0) return;
  // Marked as the OPERATOR's, not the recorder's. The recorder writes `counted:
  // false` by itself for an item carried over from an earlier session, and with
  // one unmarked field a rebuild could not tell the two apart — so it spread an
  // observation about one run onto every run of the item.
  for (const it of hits) {
    it.counted = counted;
    it.countedByOperator = true;
  }
  await serviceTimelineStore.upsert(tl);
  broadcastTimeline(tl);
});

/** A correction the record itself refuses. 400, not 500: the request was
 *  well-formed and the operator is being told what is wrong with it. */
export class ItemTimeEditError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "ItemTimeEditError";
  }
}

/**
 * Refuse a correction, and leave a line saying why.
 *
 * The operator sees the sentence in a toast; nobody else does. A refusal is a
 * decision this server made about the operator's work, and at 9am on a Sunday
 * "I typed a time and it did not save" with nothing in /log is the whole story
 * they can tell. Logged here rather than at each throw site so the reason and
 * the run always travel together.
 */
function refuseItemTimes(serviceKey: string, run: string, reason: string): never {
  console.warn(`[history] ${scrub(serviceKey)}: refused a time correction for ${scrub(run)} — ${scrub(reason)}`);
  throw new ItemTimeEditError(reason);
}

/** "20:15:00 → 20:26:22", or "20:15:00 → (open)" for an item still running. */
function span(startedAt: string, endedAt: string | null): string {
  const s = Date.parse(startedAt);
  const e = endedAt ? Date.parse(endedAt) : NaN;
  return `${Number.isFinite(s) ? clockOf(s) : "?"}–${Number.isFinite(e) ? clockOf(e) : "(open)"}`;
}

/**
 * Correct ONE run of ONE item's recorded start and/or end.
 *
 * `null` for a field clears that override; clearing both removes the correction
 * entirely and the row goes back to what the recorder saw. The recorded stamps
 * are never touched — see history-item-times.ts for why this is an overlay and
 * not a rewrite.
 *
 * Unlike setItemCounted, this is keyed by (itemId, sequence) rather than itemId
 * alone. `counted` is a statement about the PLAN item and applies to every run
 * of it; a timing is a statement about ONE run, and a reprise that genuinely ran
 * nine minutes must not be shortened because the first run was mis-recorded.
 */
export const setItemTimes = oneEditAtATime(async function setItemTimes(
  serviceKey: string,
  itemId: string,
  sequence: number,
  /**
   * The three states of each field are distinct and all three are used:
   *
   *   ABSENT (`undefined`, or the key not present) — leave whatever override
   *     this run already has. The panel saves one field without discarding the
   *     other; `"startedAt" in times` is what distinguishes this from null, so a
   *     caller that spreads `{ startedAt: undefined }` gets "absent", which is
   *     the same answer.
   *   `null` — clear this field's override; the recorded value comes back.
   *   an ISO string — override this field with it.
   */
  times: { startedAt?: string | null; endedAt?: string | null },
): Promise<ServiceTimeline> {
  await assertEditable("edited", serviceKey);
  // Names the RUN, not just the item: an item can appear twice in one record, and
  // a log line naming only the title cannot tell an operator which row moved.
  const run = `${itemId}#${sequence}`;
  const tl = await serviceTimelineStore.get(serviceKey);
  if (!tl) refuseItemTimes(serviceKey, run, `No recording found for "${serviceKey}".`);
  const item = tl.items.find((x) => x.itemId === itemId && x.sequence === sequence);
  if (!item) {
    refuseItemTimes(serviceKey, run, "That item is no longer in this recording — reload the service and try again.");
  }

  // A field the caller did not mention keeps whatever override it already had;
  // an explicit null clears it. Distinguishing "absent" from "null" is what lets
  // the UI save one field without silently dropping the other.
  // The LAST entry for this run, matching what applyItemTimeEdits applies. A
  // well-formed record holds one — the filter below replaces rather than appends
  // — but a merge or a hand-edited file can hold two, and `find` would have read
  // the superseded one, so a save touching only the end silently reverted the
  // start to a value the operator had already replaced.
  const forRun = (tl.itemTimeEdits ?? []).filter((e) => e.itemId === itemId && e.sequence === sequence);
  const prior = forRun[forRun.length - 1];
  const startedAt = "startedAt" in times ? (times.startedAt ?? undefined) : prior?.startedAt;
  const endedAt = "endedAt" in times ? (times.endedAt ?? undefined) : prior?.endedAt;
  for (const [label, v] of [["start", startedAt], ["end", endedAt]] as const) {
    if (v != null && !Number.isFinite(Date.parse(v))) {
      refuseItemTimes(serviceKey, run, `That ${label} time is not a time I can read.`);
    }
  }

  const effStart = startedAt ?? item.startedAt;
  const effEnd = endedAt ?? item.endedAt;
  // Strictly after. A zero-length item is not a correction anybody means: the row
  // would read 0:00 with an `edited` marker on it, count nothing toward the
  // service timers, and leave a gap the length of the item it replaced. Clearing
  // the override is what "this item did not happen" is spelled with.
  if (effEnd != null && Date.parse(effEnd) <= Date.parse(effStart)) {
    refuseItemTimes(serviceKey, run, "The end has to come after the start.");
  }
  // Inside the recording's own window. An item timed outside it would be invisible
  // in half the readouts and would make the service's Actual disagree with its
  // own start and end — if the window is wrong, that is what Edit times fixes
  // first, and saying so is more use than accepting the number.
  const winStart = Date.parse(tl.startedAt);
  const winEnd = tl.endedAt ? Date.parse(tl.endedAt) : Infinity;
  for (const t of [effStart, effEnd]) {
    if (t == null) continue;
    const ms = Date.parse(t);
    if (ms < winStart || ms > winEnd) {
      refuseItemTimes(
        serviceKey,
        run,
        `That is outside the recording's own window (${span(tl.startedAt, tl.endedAt)}). ` +
          "Fix the service start and end first, then the item.",
      );
    }
  }

  // After every refusal above, so a refused edit changes nothing; before the record is touched. See editServiceWindow.
  forgetAll(serviceKey);
  const rest = (tl.itemTimeEdits ?? []).filter((e) => !(e.itemId === itemId && e.sequence === sequence));
  const cleared = startedAt === undefined && endedAt === undefined;
  if (!cleared) {
    const edit: ServiceItemTimeEdit = { itemId, sequence, editedAt: new Date().toISOString() };
    if (startedAt !== undefined) edit.startedAt = startedAt;
    if (endedAt !== undefined) edit.endedAt = endedAt;
    rest.push(edit);
  }
  if (rest.length) tl.itemTimeEdits = rest;
  else delete tl.itemTimeEdits; // absent, not an empty array, so an untouched record stays untouched

  await serviceTimelineStore.upsert(tl);
  const out = overlaidTimeline(tl);
  broadcastTimeline(tl);
  // Every interpolation through scrub(), including the ones whose value this file
  // computed itself: log-injection.test.ts reads the source, and an exception for
  // "this one is obviously safe" is how the rule stops being a rule.
  console.log(
    `[history] ${scrub(serviceKey)}: "${scrub(item.title)}" (${scrub(run)}) times ` +
      `${scrub(cleared ? "reset to the recording" : "edited")} by operator ` +
      `(${scrub(span(item.startedAt, item.endedAt))} → ${scrub(span(effStart, effEnd))})`,
  );
  return out;
});

/** Why a record's samples were left in their stored frame, for the log. */
const REBASE_SKIPPED: Record<RebaseSkipped, string> = {
  "no-baseline": "it has no baseline, so its samples are raw counts",
  unaligned: "it holds attendance joined without aligning (an archive import or a History merge), so no one baseline describes its samples",
};

/**
 * One line on the log when recomputeAttendance left a record's samples and
 * baseline as stored. Called once the record is saved, so an edit refused or a
 * write that failed does not report a change that never landed. Every History
 * action that re-derives a record's figures says it here, in the same words.
 */
function sayNotRebased(serviceKey: string, action: string, skipped: RebaseSkipped | null): void {
  if (!skipped) return;
  console.log(
    `[history] ${scrub(serviceKey)}: ${scrub(action)} re-derived the attendance figures; samples not re-based: ${scrub(REBASE_SKIPPED[skipped])}`,
  );
}

/** Re-derive attendance aggregates from the current samples (no window change) —
 *  for when the stored peak/min look stale but the samples are fine. */
export const recalcAttendance = oneEditAtATime(async function recalcAttendance(serviceKey: string): Promise<void> {
  await assertEditable("recalculated", serviceKey);
  forgetAll(serviceKey); // see editServiceWindow
  const att = await attendanceStore.get(serviceKey);
  if (!att) return;
  const skipped = recomputeAttendance(att);
  await attendanceStore.upsert(att);
  broadcast("attendance:history", att);
  sayNotRebased(serviceKey, "Recalculate", skipped);
});

/**
 * One record's share of a rebuild.
 *
 * `rebuilt` is the whole point. Reporting a count alone made a record the raw
 * layer had NOTHING for indistinguishable from one that had just been derived:
 * a service whose archive directory is missing answered 200 and told the
 * operator "Rebuilt: 12 items" about the twelve items it had left exactly as
 * they were. A count is what the record holds; `rebuilt` is whether this run
 * put it there.
 */
export interface RebuiltRecord {
  /** True when the raw layer supplied these numbers; false = left as it was. */
  rebuilt: boolean;
  /** What the record holds afterwards. For attendance this counts SAMPLES —
   *  one field name across the three so the shape is uniform. */
  items: number;
  /** True when this store has no record for the key at all. */
  missing: boolean;
}

/** What a rebuild did, per record. Reported rather than summed: this rewrites
 *  the source of truth, and "it worked" is not evidence. */
export interface RebuildOutcome {
  timeline: RebuiltRecord;
  spl: RebuiltRecord;
  attendance: RebuiltRecord;
  /** Unlike the other three, this is a MERGE, never a replace — see
   *  rebuildServiceBaptisms. `items` is this service's own baptism sessions
   *  once the merge lands: whatever the store already held for this service,
   *  plus whatever this rebuild genuinely added. A rebuild removes nothing,
   *  ever — see baptismStore.mergeRebuilt — so unlike the other three legs'
   *  own cap handling, the MAX_SESSIONS cap can only ever refuse to ADD a
   *  new session here (see `baptismDetail.full`), never evict one this
   *  rebuild, or anything else, already had. */
  baptism: RebuiltRecord;
  /** Baptism's own split — RebuiltRecord's shape is shared by all four legs
   *  and has no room for it, and a bare session count once hid that a
   *  rebuild had quietly undone a Delete: "1 baptism sessions" said nothing
   *  about whether that one was matched or brand new. Present exactly when
   *  `baptism.missing` is false, and reflects what the write actually did —
   *  zeroed for updated/added/full if the write itself failed, never the
   *  plan's own optimistic pre-write count. */
  baptismDetail?: {
    updated: number;
    added: number;
    unchanged: number;
    newer: number;
    disagreeing: number;
    invalid: number;
    kept: number;
    /** New sessions the MAX_SESSIONS cap would not let the store accept —
     *  never evicted to make room; simply not added. See
     *  BaptismRebuildOutcome.full. */
    full: number;
  };
  /** Records that were derived but whose write failed AFTER another record's
   *  write had already landed — see rebuildServiceRecords. Empty is the normal
   *  case; a non-empty list means the operator is looking at a half-rebuilt
   *  service and needs to know which half. */
  failed: string[];
  /** What the boot repair's rule did to the rebuilt records afterwards (see
   *  repairBootCloseGaps): "none" when there was no gap to fill. */
  gapRepair?: GapRepairOutcome;
}

/** See RebuildOutcome.gapRepair. */
export type GapRepairOutcome = "none" | "repaired" | "left" | "waiting" | "failed";

const NO_RECORD: RebuiltRecord = { rebuilt: false, items: 0, missing: true };

/** Nothing in the raw layer to rebuild this service from. A refusal, not a
 *  fault: the request was well-formed and the server is fine — there is simply
 *  no evidence to re-derive from, and pretending otherwise is the bug this
 *  replaced. 409, like the live-service refusal. */
export class NoRawRowsError extends Error {
  readonly status = 409;
  /** See ServiceIsLiveError's own comment on `code` — this 409 means the
   *  opposite thing (nothing to rebuild FROM, not something already
   *  running), and a caller deciding what to do next has to be able to
   *  tell the two apart. */
  readonly code = "no-raw-rows";
  constructor() {
    super("No raw rows exist for this recording — there is nothing to rebuild it from.");
    this.name = "NoRawRowsError";
  }
}

/**
 * A rebuild that changed nothing because it could not.
 *
 * Deliberately carries NO detail from the underlying failure. A filesystem
 * error names an absolute path, this message reaches a LAN-visible page, and
 * the operator cannot act on the path anyway. The real reason is on the tagged
 * log line the thrower writes; `cause` keeps it for a stack trace.
 */
export class RebuildFailedError extends Error {
  constructor(reason: string) {
    super("That recording could not be rebuilt, and nothing was changed. The log says why.", { cause: reason });
    this.name = "RebuildFailedError";
  }
}

/**
 * Recompute all three of a service's summaries from its raw rows.
 *
 * The raw layer is append-only truth and every summary must be derivable from
 * it by the app. Two of the three already were — SPL rebuilds from `spl.csv` on
 * every restart, attendance re-derives from its own samples — but the timing
 * record was only ever written forward, so when a recorder bug corrupted one on
 * 18 Sep 2026 while `events.csv` stayed perfect, the repair had to be done by
 * hand. This is that repair, in the app.
 *
 * Hand edits to times do not survive it: an edited window, a trimmed tail and a
 * corrected end are all statements the raw rows know nothing about. The `counted`
 * overrides DO survive, because rebuildTimelineRecord carries them.
 *
 * Reports what it DERIVED, per record, rather than what each record holds. A
 * service with no archive directory used to answer 200 with the counts of the
 * records it had not touched, so the operator was told "Rebuilt: 12 items"
 * about twelve items nothing had looked at. Now each record says whether the
 * raw layer supplied it, nothing derivable at all is a 409, and a partial
 * result names its halves.
 *
 * Throws rather than reporting a partial success where nothing landed. A
 * rebuild that silently wrote nothing would leave the operator looking at the
 * same bad record believing it had been repaired.
 */
export const rebuildServiceRecords = oneEditAtATime(async function rebuildServiceRecords(serviceKey: string): Promise<RebuildOutcome> {
  await assertEditable("rebuilt", serviceKey);
  forgetAll(serviceKey); // see editServiceWindow

  const outcome: RebuildOutcome = {
    timeline: { ...NO_RECORD },
    spl: { ...NO_RECORD },
    attendance: { ...NO_RECORD },
    baptism: { ...NO_RECORD },
    failed: [],
  };

  // ── Derive everything FIRST, write nothing ──
  //
  // Interleaving the two meant a failure part-way through left the service
  // half-rebuilt with no record of which half: the timing record derived from
  // this evening's rows, the SPL record still the corrupted one, and a 500 that
  // said neither. Deriving first makes the common failure — a bad row, an
  // unreadable CSV — cost nothing at all, because it happens before the first
  // write.
  const pending: { name: LegName; write: () => Promise<void> }[] = [];
  try {
    const serviceDate = await serviceDateOf(serviceKey);
    // Not the same refusal as "no raw rows": serviceDateOf reads all three
    // stores, so a null date means this key names no recording at all. That is
    // the caller naming something that does not exist, and stays a 500 — the
    // 409 below is about a recording that DOES exist and has nothing behind it.
    if (!serviceDate) {
      throw new Error(`no record for "${serviceKey}" names a service date, so its raw rows cannot be located`);
    }
    const dir = serviceDirPath(serviceKey, serviceDate);

    // Timeline, from events.csv.
    const tl = await serviceTimelineStore.get(serviceKey);
    if (tl) {
      const rows = await readArchiveRows(dir, "events");
      if (rows && rows.length > 0) {
        const next = rebuildTimelineRecord(tl, rows);
        outcome.timeline = { rebuilt: true, items: next.items.length, missing: false };
        pending.push({
          name: "timeline",
          write: async () => {
            await serviceTimelineStore.upsert(next);
            broadcastTimeline(next);
          },
        });
      } else {
        // Left exactly as it was. The count is what it still holds, and
        // `rebuilt: false` is what stops that count reading as an achievement.
        outcome.timeline = { rebuilt: false, items: tl.items.length, missing: false };
      }
    }

    // SPL, from spl.csv.
    const spl = await splHistoryStore.get(serviceKey);
    if (spl) {
      const next = await rebuildSplRecord(spl);
      outcome.spl = { rebuilt: next != null, items: (next ?? spl).items.length, missing: false };
      if (next) {
        pending.push({
          name: "spl",
          write: async () => {
            await splHistoryStore.upsert(next);
            broadcast("spl:history", next);
          },
        });
      }
    }

    // Attendance, from its own stored samples. Not from attendance.csv: the
    // stored samples are already the down-sampled series the record is defined
    // over, and recomputeAttendance is the same pass Recalculate runs.
    // Re-deriving the series itself is a different operation with a different
    // answer, and is not what this offers. It always re-derives when the record
    // exists, so it is `rebuilt` whenever it is here.
    const att = await attendanceStore.get(serviceKey);
    if (att) {
      const skipped = recomputeAttendance(att);
      outcome.attendance = { rebuilt: true, items: att.samples.length, missing: false };
      pending.push({
        name: "attendance",
        write: async () => {
          await attendanceStore.upsert(att);
          broadcast("attendance:history", att);
          sayNotRebased(serviceKey, "rebuild", skipped);
        },
      });
    }

    // Baptisms, from baptism.csv — merged into the stored sessions, never
    // replaced. Shares its derivation with rebuildServiceBaptisms, the
    // baptism-only action the Baptisms tab calls on its own: one derivation,
    // two callers, so the merge rule cannot drift between them.
    const bapPlan = await planBaptismRebuild(serviceKey, serviceDate);
    if (bapPlan.rows !== null) {
      // Pushed whenever baptism.csv exists, even with nothing to WRITE: a
      // service whose rows exist but reconstruct nothing is not the same as
      // one with no raw rows at all, and leaving this leg out of `pending`
      // when every OTHER leg is also empty made the whole rebuild answer "No
      // raw rows exist" while baptism.csv plainly had some.
      //
      // outcome.baptism/baptismDetail are set INSIDE this closure, not here,
      // and on both its success and failure paths: the plan's own counts are
      // only ever optimistic (the write can still drop a session at the
      // MAX_SESSIONS cap, or fail outright), and the response must say what
      // the write actually did, never what it was merely asked to do.
      pending.push({
        name: "baptism",
        write: async () => {
          try {
            const { updated, added, full } = await applyBaptismRebuild(serviceKey, bapPlan);
            // A rebuild never evicts (see baptismStore.mergeRebuilt), so
            // bapPlan.kept — counted before the write ran — is still exactly
            // right afterward.
            outcome.baptismDetail = {
              updated,
              added,
              unchanged: bapPlan.unchanged,
              newer: bapPlan.newer,
              disagreeing: bapPlan.disagreeing,
              invalid: bapPlan.invalid,
              kept: bapPlan.kept,
              full,
            };
            // This service's post-merge count is exactly what it already
            // held plus whatever this write genuinely added — the only way
            // this leg's total can ever move, since a rebuild removes
            // nothing, ever (see `baptism`'s own doc comment above).
            outcome.baptism = {
              rebuilt: updated + added > 0,
              items: bapPlan.existingCount + added,
              missing: false,
            };
          } catch (err) {
            outcome.baptismDetail = {
              updated: 0,
              added: 0,
              unchanged: bapPlan.unchanged,
              newer: bapPlan.newer,
              disagreeing: bapPlan.disagreeing,
              invalid: bapPlan.invalid,
              kept: bapPlan.kept,
              full: 0,
            };
            outcome.baptism = { rebuilt: false, items: bapPlan.existingCount, missing: false };
            throw err; // applyBaptismRebuild already logged the reason; let the loop below decide failed vs. thrown
          }
        },
      });
    } else {
      // No baptism.csv at all — every service recorded before the raw layer
      // existed has stored sessions with nothing to rebuild them FROM, which
      // is not the same as this service having no baptisms to report on:
      // `missing` names the latter, so a rebuild's own result and log both
      // said nothing about baptisms at all for a service whose sessions
      // were simply left alone, the same as `kept` already means for every
      // OTHER leg missing its own raw rows. Only truly missing (nothing
      // stored either) when there is nothing to say either way — and only
      // then is baptismDetail left unset too, matching the shape a service
      // with genuinely nothing baptism-related already had.
      if (bapPlan.existingCount > 0) {
        outcome.baptismDetail = {
          updated: 0,
          added: 0,
          unchanged: 0,
          newer: 0,
          disagreeing: 0,
          invalid: 0,
          kept: bapPlan.kept,
          full: 0,
        };
      }
      outcome.baptism = { rebuilt: false, items: bapPlan.kept, missing: bapPlan.existingCount === 0 };
    }
  } catch (err) {
    // Nothing has been written, so this costs the operator nothing but the
    // answer. The REASON is logged, never returned: a raw filesystem error
    // names a path, and this response reaches a LAN-visible page.
    console.warn(`[history] rebuild of ${scrub(serviceKey)} failed: ${scrubCause(errorMessage(err))}`);
    throw new RebuildFailedError(errorMessage(err));
  }

  if (pending.length === 0) {
    console.log(`[history] rebuild of ${scrub(serviceKey)}: no raw rows, nothing changed`);
    throw new NoRawRowsError();
  }

  // ── Now write ──
  //
  // A write that fails before ANY has landed is still "nothing changed", and
  // says so with a throw. One that fails after another landed cannot be undone,
  // so it is reported instead: the operator is looking at a half-rebuilt
  // service and the answer has to name which half. See CLAUDE.md — a function
  // that can partially fail returns what failed.
  let landed = 0;
  for (const leg of pending) {
    try {
      await leg.write();
      landed += 1;
    } catch (err) {
      console.warn(
        `[history] rebuild of ${scrub(serviceKey)}: could not write the ${scrub(leg.name)} record: ${scrubCause(errorMessage(err))}`,
      );
      outcome[leg.name].rebuilt = false;
      if (landed === 0) throw new RebuildFailedError(errorMessage(err));
      outcome.failed.push(leg.name);
    }
  }

  // A rebuilt timeline keeps a boot-time close's unknown length unknown (see
  // rebuildTimelineRecord), so the gap is filled here by the boot repair's own
  // rule, from the people counts, as it would have been at boot.
  outcome.gapRepair = await repairRebuiltGap(serviceKey);

  // Written out at both call sites rather than through a `line` variable: the
  // log-injection scan reads the ARGUMENT of a console call, and a variable it
  // cannot follow is exactly the shape that lets an unscrubbed value through.
  if (outcome.failed.length) {
    console.warn(`[history] rebuilt ${scrub(serviceKey)} from raw: ${scrub(summarise(outcome))}`);
  } else {
    console.log(`[history] rebuilt ${scrub(serviceKey)} from raw: ${scrub(summarise(outcome))}`);
  }
  return outcome;
});

/** repairBootCloseGaps for one rebuilt service, and what it did. Its failure
 *  is returned, not thrown: the rebuild itself has landed. */
async function repairRebuiltGap(serviceKey: string): Promise<GapRepairOutcome> {
  try {
    const r = await repairArrivedRecords(new Set([serviceKey]));
    if (r.repaired.includes(serviceKey)) {
      const tl = await serviceTimelineStore.get(serviceKey);
      if (tl) broadcastTimeline(tl);
      const spl = await splHistoryStore.get(serviceKey);
      if (spl) broadcast("spl:history", spl);
    }
    if (r.failed.length) return "failed";
    if (r.repaired.length) return "repaired";
    if (r.waiting) return "waiting";
    return r.leftAsIs.length ? "left" : "none";
  } catch (err) {
    console.warn(`[history] rebuild of ${scrub(serviceKey)}: could not repair its boot-close gap: ${scrubCause(errorMessage(err))}`);
    return "failed";
  }
}

/** The three legs, with the noun each counts. Named once so the log line and
 *  the outcome cannot drift into describing different things. */
const LEGS = [
  ["timeline", "timeline items"],
  ["spl", "SPL items"],
  ["attendance", "attendance samples"],
  ["baptism", "baptism sessions"],
] as const;

type LegName = (typeof LEGS)[number][0];

/** "12 timeline items, 24 SPL items; left alone: attendance" — what was derived
 *  and, explicitly, what was not. The half that was missing is the half an
 *  operator debugging this on a Sunday needs. */
function summarise(outcome: RebuildOutcome): string {
  const rebuilt = LEGS.filter(([n]) => outcome[n].rebuilt).map(([n, noun]) => `${outcome[n].items} ${noun}`);
  const left = LEGS.filter(([n]) => !outcome[n].rebuilt && !outcome[n].missing).map(([, noun]) => noun);
  const parts = [rebuilt.join(", ") || "nothing"];
  if (left.length) parts.push(`left alone: ${left.join(", ")}`);
  if (outcome.failed.length) parts.push(`FAILED to write: ${outcome.failed.join(", ")}`);
  return parts.join("; ");
}

/**
 * A service's archive directory is named by key AND date, so moving its raw rows
 * needs both. The date is not in the key — read it from whichever record still
 * carries it, and skip the move entirely if no record names one, because a
 * guessed date would point at a directory belonging to nothing.
 */
async function serviceDateOf(serviceKey: string): Promise<string | null> {
  const [tl, att, spl] = await Promise.all([
    serviceTimelineStore.get(serviceKey),
    attendanceStore.get(serviceKey),
    splHistoryStore.get(serviceKey),
  ]);
  return tl?.serviceDate ?? att?.serviceDate ?? spl?.serviceDate ?? null;
}

/**
 * Milliseconds of clock skew a rebuilt session's id/startedAt may carry
 * against the store's own, and still count as the SAME session.
 *
 * Sessions recorded before the timer threaded its own stamp straight through
 * to the row have their `start`/`finish` rows stamped a moment after the
 * timer's own `sessionStartedAt`/`finishedAt` — two separate reads of the
 * clock rather than one value carried through both — so their rebuilt id
 * (derived from the row's stamp) differs from the store's about 4% of the
 * time. Matching by id ALONE would read that 4% as a brand new session and
 * duplicate it forever.
 */
const BAPTISM_SKEW_MS = 2000;

/**
 * How much later a rebuilt session's finishedAt must be than the matched
 * stored session's before it counts as a genuinely later Finish the store
 * never saved, rather than the SAME Finish read twice.
 *
 * Real clock skew between the timer's own stamp and the row it writes is at
 * most a few milliseconds either way; a human undoing a Finish and pressing
 * it again takes far longer than that. 100ms sits comfortably between the
 * two, so it separates "this is measurement noise" from "this is a different
 * Finish" without needing to guess at a human reaction time.
 */
const BAPTISM_FINISH_TIE_MS = 100;

/**
 * What one baptism-rebuild attempt found, and what applying it would do — the
 * derive half of a rebuild, kept separate from the write so
 * rebuildServiceRecords's derive-everything-first pass can run this
 * alongside its other three legs without writing anything until all of them
 * have succeeded.
 */
interface BaptismRebuildPlan {
  /** Raw rows read from baptism.csv, or null when the service has no baptism
   *  archive at all — readBaptismRows' own null/[] contract: null means never
   *  recorded, matching NoRawRowsError; [] means recorded a header and
   *  nothing else, which is a normal (if usually pointless) merge. */
  rows: BaptismRow[] | null;
  /** Sessions to hand to baptismStore.mergeRebuilt: a matched-and-updated
   *  session keeps the stored one's id/startedAt/title/serviceTypeId/planId/
   *  serviceKey and takes people/finishedAt from the rebuild; an UNMATCHED
   *  one is the rebuilt session verbatim. Every other outcome (unchanged,
   *  newer, disagreeing, invalid) leaves the stored session alone and so is
   *  never in this list at all. */
  toWrite: BaptismSession[];
  /** The ids (as they appear in `toWrite`) of sessions with no stored
   *  counterpart at all. */
  addedIds: Set<string>;
  /** The STORED ids of matched sessions whose people/finishedAt the rebuild's
   *  rows actually updated — a genuinely later Finish, more than
   *  BAPTISM_FINISH_TIE_MS ahead of the stored one's. */
  updatedIds: Set<string>;
  /** Matched, within BAPTISM_FINISH_TIE_MS of the stored finishedAt, with
   *  IDENTICAL people — the rows reproduced this session exactly. Left as
   *  stored (there is nothing to write) but distinct from `kept`: this one
   *  WAS reproduced, it just needed no change. */
  unchanged: number;
  /** Matched, but the store's own finishedAt was LATER than the rebuilt one's
   *  by more than BAPTISM_FINISH_TIE_MS — left exactly as stored. Presses
   *  made after the service closed, or after a serviceKey roll, never reach
   *  that service's rows (emitRaw needs an open service — see
   *  currentServiceKey), so the store can know a correction the rows do not:
   *  a Finish, the service ending, then an Undo and a longer re-Finish.
   *  Overwriting that with what the (now stale) rows say is the bug an
   *  operator would have no way to notice until the number was already
   *  wrong. */
  newer: number;
  /** Matched, within BAPTISM_FINISH_TIE_MS of the stored finishedAt — the
   *  SAME Finish — but with DIFFERENT people. The store is authoritative for
   *  the same Finish, so this is left exactly as stored; logged rather than
   *  silently kept, since it can only mean a lost row (`csv-appender.ts`
   *  logs and continues past a failed append) or a replay defect, either of
   *  which an operator should be told about even though nothing was
   *  overwritten. */
  disagreeing: number;
  /** A rebuilt session's own finishedAt did not parse (never added or used
   *  to overwrite a match), or a matched STORED session's finishedAt did not
   *  parse (the match is left exactly as stored, since there is no reliable
   *  answer to compare against). Logged; effectively unreachable other than
   *  through data written before finishedAt was validated on the way in. */
  invalid: number;
  /** Stored sessions naming this serviceKey that no rebuilt session matched —
   *  left exactly as they are, never removed. A session split across a
   *  mid-session serviceKey roll, or one recorded before the raw layer
   *  existed, lands here: replacing this service's whole set instead of
   *  merging into it would delete sessions exactly like these. */
  kept: number;
  /** This service's own stored session count BEFORE this rebuild writes
   *  anything — what `RebuiltRecord.items` starts from, since nothing already
   *  stored is ever removed by a rebuild (see its own doc comment). */
  existingCount: number;
  /** One line per `invalid` session, ready to log — kept off the summary
   *  line itself since a count says nothing about WHICH session. */
  invalidNotes: string[];
  /** One line per `disagreeing` session, ready to log — same reasoning. */
  disagreementNotes: string[];
}

/**
 * Rebuilt sessions that correspond to a session now in the store: `updated` +
 * `added` (write-time counts, since the store can change between planning a
 * rebuild and applying it) plus the plan's own `unchanged` + `newer` +
 * `disagreeing` — everything except `invalid`. The ONE formula behind both
 * applyBaptismRebuild's log line and BaptismRebuildOutcome.sessions, so a
 * newer-only run cannot log "1 sessions" while the response it produced says
 * `sessions:0`, or the reverse — see applyBaptismRebuild's own doc comment
 * for the two-separately-written-copies bug this replaces.
 */
function baptismSessionsWritten(plan: BaptismRebuildPlan, updated: number, added: number): number {
  return updated + added + plan.unchanged + plan.newer + plan.disagreeing;
}

/**
 * Derive this service's baptism sessions from `baptism.csv` and work out what
 * merging them into the store would do.
 *
 * Two passes, not one, and the order is load-bearing:
 *
 *   1. Match every rebuilt session against a stored one by `id`, for the
 *      WHOLE batch, before any session moves on to the fallback below. One
 *      rebuilt session's id match must never be pre-empted by a DIFFERENT
 *      rebuilt session's 2-second fallback grabbing the same stored session
 *      first — that is exactly how two sessions 1.5 seconds apart once had
 *      their `people` swapped: the fallback ran per-session, so the first
 *      rebuilt session (not itself id-matched) claimed the SECOND session's
 *      exact id-match by proximity before the second session's own turn to
 *      look for its id ever came.
 *   2. Whatever id matching left unmatched forms every (rebuilt, stored) pair
 *      within BAPTISM_SKEW_MS, sorted by elapsed time ascending, and assigns
 *      them off that sorted list, skipping either side once it is taken.
 *      Nearest-first over the WHOLE remaining set, never per rebuilt session
 *      in array order: a rebuilt session considered first can otherwise steal
 *      a LATER rebuilt session's own closer match merely for being looked at
 *      first, which duplicated one of two sessions 1.5 seconds apart while
 *      leaving the other unrestored.
 *
 * Matched against EVERY stored session, not only this service's, so a
 * rebuild can never add a second copy of a session the store already has
 * under a different key (see mergeServiceRecords, which can re-key a
 * record's identity onto a different serviceKey; baptism sessions are not
 * touched by that today, but the rebuild must not assume they never will be).
 *
 * Never a replace. Pure with respect to the store: reads
 * baptismStore.listSessions() but writes nothing, so both callers below can
 * derive first and decide afterward whether there is anything to write.
 */
async function planBaptismRebuild(serviceKey: string, serviceDate: string): Promise<BaptismRebuildPlan> {
  const rows = await readBaptismRows(serviceKey, serviceDate);
  const allStored = await baptismStore.listSessions();
  const storedForService = () => allStored.filter((s) => s.serviceKey === serviceKey);
  const existingCount = storedForService().length;

  if (rows === null) {
    return {
      rows: null,
      toWrite: [],
      addedIds: new Set(),
      updatedIds: new Set(),
      unchanged: 0,
      newer: 0,
      disagreeing: 0,
      invalid: 0,
      kept: existingCount,
      existingCount,
      invalidNotes: [],
      disagreementNotes: [],
    };
  }

  const tl = await serviceTimelineStore.get(serviceKey);
  const rebuilt = rebuildBaptismSessions(rows, {
    serviceKey,
    title: tl?.planTitle ?? null,
    serviceTypeId: tl?.serviceTypeId ?? null,
    planId: tl?.planId ?? null,
  });

  // Pass 1: id matches, decided for the whole batch first.
  const consumed = new Set<string>();
  const idMatch = new Map<BaptismSession, BaptismSession>();
  for (const r of rebuilt) {
    const m = allStored.find((s) => !consumed.has(s.id) && s.id === r.id);
    if (m) {
      consumed.add(m.id);
      idMatch.set(r, m);
    }
  }

  // Pass 2: every (still-unmatched rebuilt, unconsumed stored) pair within
  // BAPTISM_SKEW_MS, closest first, each side taken at most once. Built and
  // sorted as candidates BEFORE any assignment is made — see this function's
  // own doc comment for the bug a per-rebuilt-session loop reproduced.
  const stillUnmatched = rebuilt.filter((r) => !idMatch.has(r));
  const unconsumedStored = allStored.filter((s) => !consumed.has(s.id));
  const candidates: { r: BaptismSession; s: BaptismSession; delta: number }[] = [];
  for (const r of stillUnmatched) {
    for (const s of unconsumedStored) {
      const delta = Math.abs(Date.parse(s.startedAt) - Date.parse(r.startedAt));
      if (delta <= BAPTISM_SKEW_MS) candidates.push({ r, s, delta });
    }
  }
  candidates.sort((a, b) => a.delta - b.delta);
  const fallbackMatch = new Map<BaptismSession, BaptismSession>();
  const takenStored = new Set<string>();
  for (const c of candidates) {
    if (fallbackMatch.has(c.r) || takenStored.has(c.s.id)) continue;
    fallbackMatch.set(c.r, c.s);
    takenStored.add(c.s.id);
    consumed.add(c.s.id);
  }

  const toWrite: BaptismSession[] = [];
  const addedIds = new Set<string>();
  const updatedIds = new Set<string>();
  let unchanged = 0;
  let newer = 0;
  let disagreeing = 0;
  let invalid = 0;
  const invalidNotes: string[] = [];
  const disagreementNotes: string[] = [];

  for (const r of rebuilt) {
    const match = idMatch.get(r) ?? fallbackMatch.get(r) ?? null;
    const rMs = Date.parse(r.finishedAt);

    if (!match) {
      if (!Number.isFinite(rMs)) {
        invalid += 1;
        invalidNotes.push(`a session starting ${r.startedAt} has no readable finish time in the rows — not added`);
        continue;
      }
      addedIds.add(r.id);
      toWrite.push(r);
      continue;
    }

    const mMs = Date.parse(match.finishedAt);
    if (!Number.isFinite(rMs) || !Number.isFinite(mMs)) {
      invalid += 1;
      invalidNotes.push(`session ${match.id}'s finish time could not be compared to the rows (unreadable on one side) — keeping the store`);
      continue;
    }

    // A rebuild only ever REPLACES a matched session
    // when its rows show a genuinely later Finish. Within the tie band it is
    // the same Finish, and the store is authoritative for it either way.
    const delta = rMs - mMs;
    if (delta > BAPTISM_FINISH_TIE_MS) {
      updatedIds.add(match.id);
      // The stored session's own identity; only what the rows know and the
      // store might not otherwise have (a re-finish whose earlier save
      // failed) comes from the rebuild.
      toWrite.push({ ...match, people: r.people, finishedAt: r.finishedAt });
    } else if (delta < -BAPTISM_FINISH_TIE_MS) {
      newer += 1; // the store's own correction is newer than what these rows can show
    } else if (JSON.stringify(r.people) === JSON.stringify(match.people)) {
      unchanged += 1; // the same Finish, reproduced exactly — nothing to write
    } else {
      disagreeing += 1;
      disagreementNotes.push(
        `session ${match.id}: the rows and the store agree on when it finished but not who it was for — keeping the store`,
      );
    }
  }

  const kept = storedForService().filter((s) => !consumed.has(s.id)).length;
  return {
    rows,
    toWrite,
    addedIds,
    updatedIds,
    unchanged,
    newer,
    disagreeing,
    invalid,
    kept,
    existingCount,
    invalidNotes,
    disagreementNotes,
  };
}

/**
 * Write a baptism-rebuild plan and log the merge — the one place that calls
 * baptismStore.mergeRebuilt, shared by rebuildServiceBaptisms and
 * rebuildServiceRecords's baptism leg so the two cannot log this differently.
 *
 * Logs even when there is nothing to WRITE: a service whose rows produce no
 * change still has something worth saying (how many were newer than their
 * own rows, how many were left alone entirely), and a silent no-op here is
 * exactly the gap that made `kept` invisible in the log for a service whose
 * merge changed nothing.
 *
 * The write itself is wrapped: a filesystem failure here must reach the log,
 * scrubbed, and never the response or the toast — the same discipline
 * rebuildServiceRecords already applies to its other three legs.
 *
 * Also the one place that tells the live baptism timer which sessions this
 * rebuild actually restored (see baptismTimerService.clearRestoredSaveErrors)
 * — being shared by both callers is exactly why: a save-failure entry's own
 * per-session Rebuild button posts through rebuildServiceBaptisms,
 * but an operator can just as easily restore the same session through
 * History's whole-service rebuild, and the note must clear either way.
 */
async function applyBaptismRebuild(
  serviceKey: string,
  plan: BaptismRebuildPlan,
): Promise<{ updated: number; added: number; full: number; restoredIds: ReadonlySet<string> }> {
  const rowCount = (plan.rows ?? []).length;
  for (const note of plan.invalidNotes) console.warn(`[baptism] rebuild of ${scrub(serviceKey)}: ${scrub(note)}`);
  for (const note of plan.disagreementNotes) console.warn(`[baptism] rebuild of ${scrub(serviceKey)}: ${scrub(note)}`);

  // A rebuild never evicts (see baptismStore.mergeRebuilt), so `plan.kept` —
  // computed before the write ran — is still accurate after it: nothing
  // this write does can make a session that was not matched disappear.
  const tail =
    `${scrub(plan.unchanged)} unchanged, ${scrub(plan.newer)} newer in the store, ` +
    `${scrub(plan.disagreeing)} disagreeing with the rows, ${scrub(plan.kept)} not in the raw rows` +
    (plan.invalid > 0 ? `, ${scrub(plan.invalid)} unreadable` : "");
  // The leading count matches BaptismRebuildOutcome.sessions exactly — every
  // rebuilt row that corresponds to a session now in the store, not only the
  // ones this call actually wrote — so a newer-only run logs "1 sessions"
  // rather than "0 sessions" while the response it produced says `sessions:1`.
  // See baptismSessionsWritten, the one formula behind both.

  // Computed once, then logged and returned in ONE place at the foot of this
  // function — regardless of which branch below produced them — so the log
  // line's own count can never drift from what the response reports the way
  // two separately written copies of the same format string already did
  // once (the early-return branch's own copy was the only one any test
  // exercised; the "something was written" copy silently used a different,
  // wrong formula for months).
  let added = 0;
  let addedIds: ReadonlySet<string> = new Set();
  let updated = 0;
  let updatedIds: ReadonlySet<string> = new Set();
  let full = 0;

  if (plan.toWrite.length > 0) {
    try {
      ({ added, addedIds, updated, updatedIds, full } = await baptismStore.mergeRebuilt(plan.toWrite));
    } catch (err) {
      // Logged here, with the real reason, for BOTH callers — but re-thrown
      // RAW, not wrapped in RebuildFailedError: this function is shared by
      // rebuildServiceBaptisms (whose own caller must sanitize it before it
      // can reach a response) and rebuildServiceRecords's write loop (which
      // already sanitizes ITS OWN leg failures with the exact same fixed
      // sentence, one layer up). Wrapping here too meant the write loop's own
      // [history] log line reported "That recording could not be rebuilt, and
      // nothing was changed" — RebuildFailedError's OWN sentence — instead of
      // the real reason, since errorMessage() reads `.message`, never `.cause`.
      console.warn(`[baptism] rebuild of ${scrub(serviceKey)} failed: ${scrubCause(errorMessage(err))}`);
      throw err;
    }

    // Every update lands unconditionally — replacing a session's own fields
    // never changes how many sessions the store holds, so an update is
    // never capacity-limited. `added`, `updated` and `full` all come
    // straight from mergeRebuilt's own write-time count, never derived here
    // from plan.addedIds.size/plan.updatedIds.size: the store can change
    // between planning this rebuild and applying it, and a plan-time count
    // can drift from what actually happened, even go negative.
    if (full > 0) {
      console.warn(
        `[baptism] rebuild: the store is full at ${scrub(MAX_BAPTISM_SESSIONS)} sessions — ` +
          `${scrub(full)} new session(s) for ${scrub(serviceKey)} could not be added`,
      );
    }
  }

  // A saveErrors entry describes a session Finish never got into the store
  // AS IT STANDS — which covers two different write-time outcomes, not one.
  // No stored counterpart at all (an ADD) is the common case; a session
  // whose LATER re-Finish is what failed already has a stale counterpart
  // (its own earlier, successful Finish), so its rebuild can only ever
  // UPDATE that counterpart to match the raw rows — never add a second one.
  // Both are "restored" in exactly the sense the note is waiting for. The id
  // the cap left in `full` instead is neither, and stays. Returned to BOTH
  // callers, not just used here: a save-failure entry's own Rebuild needs to
  // know whether ITS OWN sessionId is among these, not merely that something
  // was written for the service — a full or read-only disk can drop the
  // `finish` row itself (see rebuildBaptismSessions' own `neverFinished`
  // counter), leaving the raw rows with nothing to restore at all. Called
  // even when nothing was written (an empty set) — a no-op, since
  // clearRestoredSaveErrors only ever removes ids actually present.
  const restoredIds = new Set([...addedIds, ...updatedIds]);
  baptismTimerService.clearRestoredSaveErrors(restoredIds);
  // clearRestoredSaveErrors only pushes when a save-failure ENTRY actually
  // cleared — a rebuild that adds or updates a session with no failed save
  // to clear (an operator picking up an older correction, say) changes the
  // store just as really, and the Baptisms tab's own Past sessions/Trends
  // and History's own list/card (both read the store, not this function's
  // return value) would otherwise stay stale until a full reload, whichever
  // of the three routes into this function did the writing.
  if (restoredIds.size > 0) broadcast("baptism:rebuilt", { serviceKey, ids: [...restoredIds] });

  console.log(
    `[baptism] rebuild: ${scrub(baptismSessionsWritten(plan, updated, added))} sessions from ${scrub(rowCount)} rows for ${scrub(serviceKey)} — ` +
      `${scrub(updated)} updated, ${scrub(added)} added, ${scrub(tail)}`,
  );
  return { updated, added, full, restoredIds };
}

/** What a baptism-only rebuild did. */
export interface BaptismRebuildOutcome {
  /** Raw rows read from baptism.csv. */
  rows: number;
  /** Rebuilt sessions that correspond to a session now in the store: updated
   *  + added + unchanged + newer + disagreeing — everything except
   *  `invalid`. A matched-but-invalid row's stored session is left exactly
   *  as it was, but it does NOT fall through to `kept` either: both match
   *  passes add a stored session to `consumed` as soon as they match it,
   *  before this categorisation runs, so a matched-invalid session is
   *  excluded from `kept` (which only counts UNconsumed stored sessions) the
   *  same way it is excluded from `sessions` — it is counted once, under
   *  `invalid`, and nowhere else. */
  sessions: number;
  /** Matched an existing stored session; its people/finishedAt were brought
   *  up to date (a genuinely later Finish the store had not saved). */
  updated: number;
  /** No match in the store at all; added as a new session. */
  added: number;
  /** Matched, the same Finish (within BAPTISM_FINISH_TIE_MS), identical
   *  people — reproduced exactly, nothing written. */
  unchanged: number;
  /** Matched, but the store's own finishedAt was LATER than the rebuilt
   *  one's by more than BAPTISM_FINISH_TIE_MS — left exactly as stored
   *  rather than reverted. */
  newer: number;
  /** Matched, the same Finish, but the rows and the store disagree on the
   *  people — left exactly as stored; logged as a probable lost row or
   *  replay defect. */
  disagreeing: number;
  /** A rebuilt or matched stored finishedAt could not be read, so the match
   *  (if any) was left exactly as stored rather than compared. */
  invalid: number;
  /** Stored sessions for this service the rebuild found no counterpart for —
   *  left untouched. */
  kept: number;
  /** New sessions this rebuild found no stored counterpart for, but which
   *  the MAX_SESSIONS cap would not let the store accept. Never evicted to
   *  make room for these — see baptismStore.mergeRebuilt — simply not
   *  added; zero on any realistic install. An operator who wants them in has
   *  one option: delete some old sessions and rebuild again. */
  full: number;
  /** The ids this rebuild actually wrote — added or updated, at write time,
   *  never a plan-time count (see baptismStore.mergeRebuilt's own doc
   *  comment). A save-failure entry's own Rebuild checks its OWN sessionId
   *  against this list rather than trusting a 200 status alone: the raw rows
   *  can hold presses for a session with no `finish` row to close them (a
   *  full or read-only disk drops that append too), in which case this
   *  rebuild writes nothing for it at all and the entry must say so, not
   *  report success. */
  restoredIds: string[];
}

/**
 * Rebuild one service's baptism sessions from `baptism.csv` alone.
 *
 * The baptism-only half of Rebuild from raw: callable on its own from the
 * Baptisms tab without touching the timing/SPL/attendance records
 * rebuildServiceRecords also covers, and reused BY rebuildServiceRecords for
 * its own baptism leg (see planBaptismRebuild/applyBaptismRebuild) so the two
 * cannot merge sessions differently.
 *
 * A MERGE, never a replace — see planBaptismRebuild. Refuses a live service
 * the same way rebuildServiceRecords does, and a service with no baptism.csv
 * at all the same way it refuses a recording with no raw rows. It can also
 * re-add a session an operator deleted from Past sessions: the raw rows do
 * not know a session was deleted any more than they know one was corrected,
 * and that is the one way an older service's lost session can come back at
 * all — the caller's own confirm text says so.
 */
export async function rebuildServiceBaptisms(serviceKey: string): Promise<BaptismRebuildOutcome> {
  await assertEditable("rebuilt", serviceKey);

  const serviceDate = await serviceDateOf(serviceKey);
  if (!serviceDate) {
    // Same distinction rebuildServiceRecords draws: this key names no
    // recording at all, which is the caller's mistake, not a recording with
    // nothing behind it — so this stays a 500 rather than the 409 below.
    const reason = `no record for "${serviceKey}" names a service date, so its raw rows cannot be located`;
    console.warn(`[baptism] rebuild of ${scrub(serviceKey)} failed: ${scrub(reason)}`);
    throw new RebuildFailedError(reason);
  }

  const plan = await planBaptismRebuild(serviceKey, serviceDate);
  if (plan.rows === null) {
    console.log(`[baptism] rebuild of ${scrub(serviceKey)}: no raw rows, nothing changed`);
    throw new NoRawRowsError();
  }

  let updated: number, added: number, full: number, restoredIds: ReadonlySet<string>;
  try {
    ({ updated, added, full, restoredIds } = await applyBaptismRebuild(serviceKey, plan));
  } catch (err) {
    // applyBaptismRebuild already logged the real reason under [baptism];
    // this route's own response must not carry it past RebuildFailedError's
    // fixed sentence — the same discipline rebuildServiceRecords applies to
    // its other three legs, and the reason THIS function does not also log
    // is that applyBaptismRebuild already did, once, for both its callers.
    throw new RebuildFailedError(errorMessage(err));
  }
  // A rebuild never evicts (see baptismStore.mergeRebuilt), so plan.kept —
  // counted before the write ran — is still exactly right afterward.
  return {
    rows: plan.rows.length,
    sessions: baptismSessionsWritten(plan, updated, added),
    updated,
    added,
    unchanged: plan.unchanged,
    newer: plan.newer,
    disagreeing: plan.disagreeing,
    invalid: plan.invalid,
    kept: plan.kept,
    full,
    restoredIds: [...restoredIds],
  };
}

/**
 * The fields every recorder writes to say WHICH occurrence a record describes.
 * Identical across all three record types, so one shape re-keys any of them.
 */
type OccurrenceIdentity = Pick<
  ServiceTimeline,
  | "serviceKey"
  | "serviceTypeId"
  | "serviceTypeName"
  | "planId"
  | "planTitle"
  | "seriesTitle"
  | "serviceDate"
  | "serviceTimeId"
  | "serviceTimeStartsAt"
>;

/** Read an occurrence's identity from whichever store still holds a record. */
async function identityOf(serviceKey: string): Promise<OccurrenceIdentity | null> {
  const [tl, att, spl] = await Promise.all([
    serviceTimelineStore.get(serviceKey),
    attendanceStore.get(serviceKey),
    splHistoryStore.get(serviceKey),
  ]);
  const r = tl ?? att ?? spl;
  if (!r) return null;
  return {
    serviceKey: r.serviceKey,
    serviceTypeId: r.serviceTypeId,
    serviceTypeName: r.serviceTypeName,
    planId: r.planId,
    planTitle: r.planTitle,
    seriesTitle: r.seriesTitle,
    serviceDate: r.serviceDate,
    serviceTimeId: r.serviceTimeId,
    serviceTimeStartsAt: r.serviceTimeStartsAt,
  };
}

/**
 * Re-key a source-only record onto the target occurrence.
 *
 * The merge blocks below all required BOTH sides to exist. When only the source
 * had a record in a store — the attendance sensor was offline for the main
 * service but the fragment caught samples, or SPL was recorded on one side only
 * — that store was left untouched while the raw rows underneath it had already
 * been moved to the target's archive directory. The operator was told the merge
 * succeeded, the fragment stayed in the History list, and a rebuild of either
 * record produced wrong numbers.
 *
 * Adopting the target's identity is what "merge INTO" means when there is
 * nothing on the other side to merge with: the source's data, under the target's
 * name — which is also what the already-moved archive now describes.
 */
function adoptIdentity<T extends OccurrenceIdentity>(record: T, identity: OccurrenceIdentity): T {
  return { ...record, ...identity };
}

/**
 * Union two records' item runs and number them in the order they ran.
 *
 * By RUN, not by item id — see mergeItemRuns. Keyed on the id alone, a source
 * that ran an item twice contributed at most one of them. Re-ordered by when
 * each run actually started, so a run taken from the source lands where it
 * happened rather than after everything the target recorded. The timeline and
 * the SPL record both merge this way; mergeItemRuns returns the objects it was
 * given, which is what lets the timeline re-key its corrections afterwards.
 */
function mergeRunsInTimeOrder<T extends { itemId: string; startedAt: string; sequence: number }>(target: T[], source: T[]): T[] {
  const runs = mergeItemRuns(target, source);
  runs.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  runs.forEach((it, i) => { it.sequence = i; });
  return runs;
}

/** What a merge actually did, per store. Reported rather than assumed: this
 *  rewrites the source of truth, and "it worked" is not evidence. */
export interface MergeOutcome {
  /** Stores where both sides existed and were combined. */
  merged: string[];
  /** Stores where only the source had a record, re-keyed onto the target. */
  moved: string[];
  /** True when the raw sample archive was moved (false = no date on one side). */
  archivesMoved: boolean;
}

/** Move the source's raw rows into the target's archive, and say what moved.
 *  Logged rather than silent: this rewrites the source of truth and deletes a
 *  directory, and the operator's only other evidence is the merged record. */
async function mergeArchives(sourceKey: string, targetKey: string): Promise<boolean> {
  const [sourceDate, targetDate] = await Promise.all([
    serviceDateOf(sourceKey),
    serviceDateOf(targetKey),
  ]);
  if (!sourceDate || !targetDate) {
    console.warn(
      `[history-edit] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: no service date on one side, ` +
        "leaving the raw archive alone. The merged record will not survive a rebuild.",
    );
    return false;
  }
  const moved = await sampleArchive.mergeInto(
    { serviceKey: sourceKey, serviceDate: sourceDate },
    { serviceKey: targetKey, serviceDate: targetDate },
  );
  const summary = Object.entries(moved)
    .map(([base, n]) => `${n} ${base}`)
    .join(", ");
  console.log(
    `[history-edit] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: moved ${scrub(summary || "no rows")} ` +
      `into ${scrub(targetDate)}; removed the source archive.`,
  );
  return true;
}

/**
 * Merge one service recording (source) INTO another (target) across all three
 * stores, then delete the source. Fixes a mis-split service (e.g. a run that
 * overran its planned end and rolled the tail into the next occurrence's record):
 * merge the wrong record back into the right one. Items are matched by itemId so a
 * duplicated boundary item isn't doubled; attendance samples are put in one frame
 * and aggregates re-derived; each record's end becomes the later of the two
 * (laterEnd). Its start stays the target's, even when the source began earlier.
 */
export const mergeServiceRecords = oneEditAtATime(async function mergeServiceRecords(sourceKey: string, targetKey: string): Promise<MergeOutcome> {
  const outcome: MergeOutcome = { merged: [], moved: [], archivesMoved: false };
  if (!sourceKey || !targetKey || sourceKey === targetKey) return outcome;
  await assertEditable("merged", sourceKey, targetKey);

  // Read the target's identity BEFORE anything moves. A store that holds a
  // source record but no target record needs it to re-key onto, and finding
  // that out after the archive had already been moved is how a record ended up
  // sitting over raw rows that no longer belonged to it.
  const targetIdentity = await identityOf(targetKey);
  if (!targetIdentity) {
    throw new Error(`Nothing to merge into: no record found for "${targetKey}".`);
  }

  // Released up front, for both keys, before the first awaited write. This used
  // to sit after each store's upsert, which left a window where the recorder's
  // pending debounce could land on the merged record and revert it.
  forgetAll(sourceKey, targetKey);

  // ── Raw samples ──
  // First, because the archive is what a rebuild reads: forget(targetKey) above
  // is precisely what makes the next SPL resume rebuild from these rows, and a
  // rebuild against the target's own directory discards everything merged in.
  // Moving them first also means a failure here aborts before either record is
  // touched, rather than leaving a merged record over an unmerged archive.
  outcome.archivesMoved = await mergeArchives(sourceKey, targetKey);

  // ── Timeline ──
  const [srcTl, tgtTl] = await Promise.all([
    serviceTimelineStore.get(sourceKey),
    serviceTimelineStore.get(targetKey),
  ]);
  if (srcTl && tgtTl) {
    // Item time corrections are keyed by (itemId, sequence) and this block
    // renumbers every sequence, so bind each side's edits to their ITEM OBJECTS
    // first and re-key from the new numbers after. mergeItemRuns returns the
    // references it was given, so identity is what survives the renumber.
    // Without this the operator's corrections would still be in the merged
    // record and would land, silently, on whichever rows took those numbers.
    const boundEdits = bindItemTimeEdits(tgtTl, srcTl);
    tgtTl.items = mergeRunsInTimeOrder(tgtTl.items, srcTl.items);
    const rekeyed = rekeyItemTimeEdits(boundEdits, tgtTl.items);
    if (rekeyed.length) tgtTl.itemTimeEdits = rekeyed;
    else delete tgtTl.itemTimeEdits;
    tgtTl.endedAt = laterEnd(tgtTl.endedAt, srcTl.endedAt);
    await serviceTimelineStore.upsert(tgtTl);
    await deleteAnnounced(serviceTimelineStore, TIMELINE_REMOVED_CHANNEL, sourceKey);
    broadcastTimeline(tgtTl);
    outcome.merged.push("timeline");
  } else if (srcTl) {
    // Source-only: re-key rather than leave it behind over a moved archive.
    const moved = adoptIdentity(srcTl, targetIdentity);
    await serviceTimelineStore.upsert(moved);
    await deleteAnnounced(serviceTimelineStore, TIMELINE_REMOVED_CHANNEL, sourceKey);
    broadcastTimeline(moved);
    outcome.moved.push("timeline");
  }

  // ── Attendance ──
  const [srcAt, tgtAt] = await Promise.all([
    attendanceStore.get(sourceKey),
    attendanceStore.get(targetKey),
  ]);
  if (srcAt && tgtAt) {
    // Each record's samples are stored as raw-minus-its-OWN-baseline, so the two
    // series are in different frames: the tail record baselined at its own first
    // reading and starts near zero while the target's end near its full count.
    // Concatenating them raw put a cliff to zero at the seam and dragged the
    // service average and lastAttendance down with it — the repair tool producing
    // a worse record than the split it was invoked to fix. alignAttendance shifts
    // both into the earlier baseline (see there for why not the target's), the
    // same way an archive import of another box's recording now does.
    const aligned = alignAttendance(tgtAt, srcAt);
    if (aligned.frames === "unknown") {
      console.warn(
        `[history-edit] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: one record already holds attendance joined without aligning, ` +
          "or has a baseline that is not a number, so the two were merged without aligning them.",
      );
    }
    tgtAt.attendanceBaseline = aligned.attendanceBaseline;
    tgtAt.samples = aligned.samples;
    // Samples joined unaligned stay in more than one frame whichever record
    // they now sit in: the mark goes with them, and a join this merge could
    // not align is marked the same way, so a later merge or import never
    // moves them.
    if (srcAt.attendanceUnaligned || aligned.frames === "unknown") tgtAt.attendanceUnaligned = true;
    tgtAt.endedAt = laterEnd(tgtAt.endedAt, srcAt.endedAt);
    tgtAt.totalAttendance = Math.max(tgtAt.totalAttendance, srcAt.totalAttendance);
    const skipped = recomputeAttendance(tgtAt);
    await attendanceStore.upsert(tgtAt);
    if (aligned.convertedToRaw) {
      console.log(
        `[history-edit] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: attendance converted to raw counts to join a recording with no start count; ` +
          "its figures now read as the day's running total.",
      );
    }
    sayNotRebased(targetKey, "merge", skipped);
    await deleteAnnounced(attendanceStore, ATTENDANCE_REMOVED_CHANNEL, sourceKey);
    broadcast("attendance:history", tgtAt);
    outcome.merged.push("attendance");
  } else if (srcAt) {
    const moved = adoptIdentity(srcAt, targetIdentity);
    await attendanceStore.upsert(moved);
    await deleteAnnounced(attendanceStore, ATTENDANCE_REMOVED_CHANNEL, sourceKey);
    broadcast("attendance:history", moved);
    outcome.moved.push("attendance");
  }

  // ── SPL ──
  const [srcSpl, tgtSpl] = await Promise.all([
    splHistoryStore.get(sourceKey),
    splHistoryStore.get(targetKey),
  ]);
  if (srcSpl && tgtSpl) {
    tgtSpl.items = mergeRunsInTimeOrder(tgtSpl.items, srcSpl.items);
    tgtSpl.endedAt = laterEnd(tgtSpl.endedAt, srcSpl.endedAt);
    await splHistoryStore.upsert(tgtSpl);
    await deleteAnnounced(splHistoryStore, null, sourceKey);
    broadcast("spl:history", tgtSpl);
    outcome.merged.push("spl");
  } else if (srcSpl) {
    const moved = adoptIdentity(srcSpl, targetIdentity);
    await splHistoryStore.upsert(moved);
    await deleteAnnounced(splHistoryStore, null, sourceKey);
    broadcast("spl:history", moved);
    outcome.moved.push("spl");
  }

  // ── Baptism sessions ──
  // Not a per-key record like the three stores above — baptismStore holds
  // every service's sessions in one flat list, each carrying its own
  // serviceKey field, so there is no "both sides recorded one" case to
  // reconcile: every session already saved under the source key just gets
  // re-tagged onto the target. mergeArchives above already moved baptism.csv
  // itself; without this, a session saved before the merge kept the source's
  // now-deleted serviceKey — GET /api/baptism/lane?serviceKey=<target>
  // answered [] for it, and it linked to no service at all.
  const rekeyedSessions = await baptismStore.rekeyServiceKey(sourceKey, targetKey);
  if (rekeyedSessions.size > 0) {
    outcome.moved.push("baptism sessions");
    // Nothing above reloads a session list on its own — a Baptisms tab or
    // History page open elsewhere still holds the source's own sessions
    // under the source key until something tells it to refetch.
    // `baptism:rebuilt` is the one channel reload-on-baptism-change.ts
    // already reloads on unconditionally, same shape as a rebuild's own
    // `restoredIds` push above.
    broadcast("baptism:rebuilt", { serviceKey: targetKey, ids: [...rekeyedSessions] });
  }

  console.log(
    `[history-edit] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: ` +
      `merged [${scrub(outcome.merged.join(", ") || "none")}], ` +
      `re-keyed [${scrub(outcome.moved.join(", ") || "none")}], ` +
      `archive ${scrub(outcome.archivesMoved ? "moved" : "left in place")}.`,
  );
  return outcome;
});
