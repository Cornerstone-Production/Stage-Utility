// history-edit.ts — Post-hoc correction of finalized service records. Recordings
// are otherwise write-once; these let an operator fix a bad capture (e.g. a service
// that kept "recording" through a parked Stream Buffer) instead of only deleting it.
//
// All three records (timeline, attendance, SPL) share a serviceKey, so editing the
// service window applies to each: the raw samples are kept, so aggregates re-derive.

import { ATTENDANCE_REMOVED_CHANNEL, TIMELINE_REMOVED_CHANNEL, type AttendanceSample, type ServiceOccurrence } from "../types/history.js";
import type { BaptismSession, ServiceAttendance, ServiceItemTimeEdit, ServiceTimeline } from "../types/stage.js";
import { serviceDirName, serviceDirPath } from "./archive/archive-paths.js";
import { alignAttendance, recomputeAttendance, type RebaseSkipped } from "./attendance-aggregate.js";
import { readArchiveRows } from "./archive/archive-rows.js";
import { carryPrimaryReading, carryUnreadableItems, correctionFits, correctionInWindow, correctionsTheRecordTakes, mergeRunsInTimeOrder, mergeRunsKeepingCorrections, notACorrection, pairRuns } from "./archive/merge-records.js";
import { rebuildSplRecord, rebuildTimeline } from "./archive/rebuild.js";
import { rebuildBaptismSessions, readBaptismRows, type BaptismRow } from "./archive/rebuild-baptism.js";
import { markOf, mergeMarks, partWayMerges, setMark } from "./archive/merge-marks.js";
import { HoldStoppedError, holdLimits, MERGE_STOPPED, MergeRun, sampleArchive } from "./archive/sample-archive.js";
import { errorMessage } from "./errors.js";
import { canonicalInstant } from "./field-rules.js";
import { Refused } from "./refused.js";
import { replyMessage } from "./reply-error.js";
import { scrub, scrubCause } from "./scrub.js";
import { serviceTimelineStore } from "./service-timeline-store.js";
import { attendanceStore } from "./attendance-store.js";
import { baptismStore, MAX_SESSIONS as MAX_BAPTISM_SESSIONS } from "./baptism-store.js";
import { baptismTimerService } from "./baptism-timer-service.js";
import { stageController } from "./stage-controller.js";
import { settingsStore, DEFAULT_TAPER_WINDOW } from "./settings-store.js";
import { splHistoryStore } from "./spl-history-store.js";
import { broadcast } from "./broadcaster.js";
import { deleteAnnounced, type HistoryRemovedChannel } from "./history-removed.js";
import {
  broadcastTimeline,
  clampItemTimeEdits,
  logCountedNotKept,
  logNotAppliedByMerge,
  logOwnRemovedByMerge,
  logRemovedByRebuild,
  removedCorrections,
  type RemovedCorrection,
  logOrphanedItemTimeEdits,
  overlaidTimeline,
} from "./history-item-times.js";
import { clockOf } from "./app-timezone.js";
import { repairArrivedRecords } from "./reconcile-records.js";
import { plural } from "./plural.js";
import { mergeStoppedSentence } from "./merge-stopped-words.js";
import { isRecord } from "../types/is-record.js";
import { isCountedItem } from "./item-counted.js";
import { WriteQueue } from "./write-queue.js";
import { settles } from "./timers.js";
import { attendanceRecorder } from "./attendance-recorder.js";
import { clampItemsToWindow, closeTimelineItem, laterEnd, SERVICE_GAP_MS, whileMerging } from "./service-recorder.js";
import { splRecorder } from "./spl-recorder.js";
import { serviceTimelineRecorder } from "./service-timeline-recorder.js";

/** Release every recorder holding a copy of the service record before any edit. */
const RECORDERS = [serviceTimelineRecorder, attendanceRecorder, splRecorder];

/** Thrown past the route handlers so remote-server can answer 409. */
export class ServiceIsLiveError extends Error {
  readonly status = 409;
  /** Distinguishes this 409 from NoRawRowsError. routes/context.ts error() puts the code on the wire. */
  readonly code = "live";
  constructor(action: string) {
    super(`That service is recording right now — it cannot be ${action} until it ends.`);
    this.name = "ServiceIsLiveError";
  }
}

/**
 * Thrown for a service whose record is still open with no tick lately (see
 * assertNotLive): the sentence says why and how it clears. Its own `code` tells
 * a client this refusal from ServiceIsLiveError's, which reads live on
 * GET /api/history/live; this one reads not live there.
 */
export class RecordingOpenError extends Refused {
  readonly code = "recording-open";
  constructor(text: string) {
    super(text, 409);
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

/** A recorder holds an open record of this service in memory, whether or not
 *  a tick came lately: it saves that record over the store's when it closes. */
function recorderHasOpen(serviceKey: string): boolean {
  return RECORDERS.some((r) => r.getOpenRecord()?.serviceKey === serviceKey);
}

/**
 * Is a recorder on this box writing this service: an open record of it, or a
 * closed one whose save it is retrying?
 */
export function heldByRecorder(serviceKey: string): boolean {
  return recorderHasOpen(serviceKey) || RECORDERS.some((r) => r.isHolding(serviceKey));
}

/** Why a service's recording is open: see recordingOpen. */
export type RecordingOpen = "recording" | "taper" | "baptism";

/**
 * Is this service's recording open, so that nothing may write over its records
 * or raw files? Null when it is not, else why:
 *
 * - `recording`: a recorder holds an open record of it (recorderHasOpen).
 * - `taper`: its attendance record has closed and the people count still
 *   samples into it as the room empties (attendance-recorder isSampling):
 *   that recorder saves its copy over the store's and writes attendance.csv.
 * - `baptism`: a baptism session on it was started and not finished.
 *
 * Synchronous, so a caller can check it and take a hold with no await between.
 */
export function recordingOpen(serviceKey: string): RecordingOpen | null {
  if (recorderHasOpen(serviceKey)) return "recording";
  if (attendanceRecorder.isSampling() && attendanceRecorder.getCurrent()?.serviceKey === serviceKey) return "taper";
  if (baptismTimerService.sessionOpenFor(serviceKey)) return "baptism";
  return null;
}

/** The one definition of live, used by assertNotLive and GET /api/history/live. */
export function isServiceLive(serviceKey: string): boolean {
  return RECORDERS.some((r) => r.isRecording(serviceKey));
}

/**
 * Why a recording that is still open has had no tick, and what an edit of it is
 * told. The recorders tick only when the controller's fetchLive returns a
 * reading, so the reason is read from the same tests (liveFeedState); the first
 * three say how it clears and do not offer a restart; the last says to restart:
 * after a restart History allows the edit, and a service still running in
 * Planning Center then records as a new recording (see the docs).
 */
export const STILL_RECORDING = {
  "pco-off":
    "This service is still being recorded, but Planning Center is switched off, so nothing can end the recording. It can be edited once Planning Center is switched back on.",
  "no-plan":
    "This service is still being recorded, but no plan is selected, so nothing can tell it has ended. It can be edited once a plan is selected.",
  "pco-unreachable":
    "This service is still being recorded and Planning Center is not answering. It can be edited once Planning Center is back.",
  "no-update":
    "This service is still being recorded but has had no update in over ten minutes. It can be edited after a restart.",
} as const;

export type StillRecordingState = keyof typeof STILL_RECORDING;

/** The one place that decides which state an open, silent recording is in, and its text. */
export function stillRecording(): { state: StillRecordingState; text: string } {
  const feed = stageController.liveFeedState();
  const state: StillRecordingState =
    feed === "off" ? "pco-off" : feed === "no-plan" ? "no-plan" : feed === "unreachable" ? "pco-unreachable" : "no-update";
  return { state, text: STILL_RECORDING[state] };
}

/**
 * Refuse to edit a service a recorder holds open. Live (ticking) says so.
 * Open with no tick within the gap is refused too, whatever the cause (see
 * stillRecording): the edit would forget the open record, and when ticks come
 * back the recorder writes it again, so a merged-away service reappears and its
 * rows split across two folders. It clears when a tick closes the record. A
 * restart also lifts it: a fresh process holds no record open, so nothing is
 * left to refuse. An attendance taper or a baptism session still running does
 * not refuse: an edit hands the taper's record back to the recorder once it has
 * written (resumeTaper), a delete or a merge ends the taper, and a merge moves
 * the session (mergeHeld).
 */
export function assertNotLive(serviceKey: string, action: string): void {
  if (isServiceLive(serviceKey)) throw new ServiceIsLiveError(action);
  if (recordingOpen(serviceKey) === "recording") {
    const { state, text } = stillRecording();
    console.warn(
      `[history] ${scrub(serviceKey)}: refused to be ${scrub(action)}: its record is still open and no live item has come from Planning Center in ${scrub(SERVICE_GAP_MS / 60_000)} minutes (${scrub(state)})`,
    );
    throw new RecordingOpenError(text);
  }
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

/** A service in its attendance taper, as an edit found it: the whole minutes left and when it stops (ISO). */
interface Taper {
  serviceKey: string;
  left: number;
  until: string;
}

/** Release every recorder's copy of these keys. Called BEFORE the first awaited
 *  write, never after: a debounce that fires mid-await writes the pre-edit
 *  record back over the one just saved. Checks again, with no await between the
 *  checks and the forget, that none is live or open and none is held unsaved:
 *  the awaits of assertEditable let a service come back or a split hold one, and
 *  forget() would drop the only current copy, or an open record the recorder
 *  then writes over the edit.
 *
 *  Returns the services whose attendance taper this released, read before the
 *  forget: a delete or a merge logs them (logTaperEnded), an edit calls
 *  forgetForEdit and oneEditAtATime hands them back once it has finished. */
function forgetAll(action: string, ...serviceKeys: string[]): Taper[] {
  for (const k of serviceKeys) assertNotLive(k, action);
  assertSaved(action, ...serviceKeys);
  const tapers = serviceKeys.flatMap((serviceKey) => {
    const left = attendanceRecorder.taperMinutesLeft(serviceKey);
    const taper = attendanceRecorder.taper();
    return left === null || !taper ? [] : [{ serviceKey, left, until: taper.until }];
  });
  for (const r of RECORDERS) for (const k of serviceKeys) r.forget(k);
  return tapers;
}

/** The tapers the edit now running released, for oneEditAtATime to hand back. Edits run one at a time, so one slot is enough. */
let released: Taper[] = [];

/** forgetAll for an edit: notes the taper it releases, to be picked back up when the edit is over. */
function forgetForEdit(action: string, serviceKey: string): void {
  released = forgetAll(action, serviceKey);
}

/** What a delete or a merge did to a taper: nothing picks it up again. */
function logTaperEnded(what: "delete" | "merge", tapers: Taper[]): void {
  for (const t of tapers) {
    console.log(`[attendance-recorder] ${scrub(t.serviceKey)}: a History ${scrub(what)} ended the taper with ${scrub(t.left)} min left`);
  }
}

/** Added to an edit's reply when the edit saved but the attendance recorder could not pick its taper back up. */
export interface TaperNote {
  /** Why the people count is no longer sampled for the rest of the post-service window; the log has the cause. */
  taperNotResumed?: string;
}

const TAPER_UNREAD = "The change was saved, but the record could not be read back, so the people count is not sampled for the rest of the post-service window.";
const TAPER_GONE = "The change was saved, but no attendance record was found to pick the people count back up on for the rest of the post-service window.";

/**
 * Hand an edited record back to the attendance recorder for the rest of its
 * taper, to the end the taper had when the edit began. Called when the edit is
 * over, whether it saved or was refused or failed, on the edits' queue: the
 * record is read from the store here, so it holds the edit (or the record as it
 * was, when the edit changed nothing), and adopted with no await between the
 * read and the adoption (adoptEditedForTaper decides and takes it in one
 * synchronous call). A taper that is over by now, or a recorder that holds
 * something again, is said on the log and is no failure. A record that cannot
 * be read back, or is gone, is: the log has the cause, and the reason comes
 * back for the edit's reply (the edit itself has saved).
 */
async function resumeTaper(tapers: Taper[]): Promise<string | null> {
  let notResumed: string | null = null;
  for (const { serviceKey, until } of tapers) {
    let record: ServiceAttendance | null;
    try {
      record = await attendanceStore.get(serviceKey);
    } catch (err) {
      console.warn(`[attendance-recorder] ${scrub(serviceKey)}: could not read the record back after a History edit, so its taper is not sampled any more: ${scrubCause(errorMessage(err))}`);
      notResumed = TAPER_UNREAD;
      continue;
    }
    if (!record) {
      console.warn(`[attendance-recorder] ${scrub(serviceKey)}: no attendance record to pick the taper back up after a History edit, so it is not sampled any more`);
      notResumed = TAPER_GONE;
      continue;
    }
    const outcome = attendanceRecorder.adoptEditedForTaper(record, until);
    if (outcome === "resumed") {
      console.log(`[attendance-recorder] ${scrub(serviceKey)}: the taper carries on after a History edit, with ${scrub(attendanceRecorder.taperMinutesLeft(serviceKey))} min left`);
    } else if (outcome === "holding") {
      console.log(`[attendance-recorder] ${scrub(serviceKey)}: the taper was not picked back up after a History edit: the recorder holds another record`);
    } else {
      console.log(`[attendance-recorder] ${scrub(serviceKey)}: the taper was not picked back up after a History edit: it is over`);
    }
  }
  return notResumed;
}

/**
 * The edits below each read their records with get(), which hands out copies,
 * and write them back. Run one at a time, so an edit arriving while another is
 * saving reads the record after that save rather than before it, and does not
 * save over it: two checkboxes clicked in quick succession both stick. Delete
 * runs on the same queue, or an edit read before it would write the deleted
 * record back after it. An archive export and an import take a turn on it too:
 * see inTurn.
 */
const edits = new WriteQueue();

/** What has its turn on the queue now, as a log line names it. */
let turn: string | null = null;

/** How many changes and imports have had a turn. An export is not one: it changes nothing. */
let changesMade = 0;

/** What a change that waited past holdLimits.queueWaitMs for its turn is told. */
export const HISTORY_BUSY = "History is busy with another change. Try again in a moment.";

/** What is told while a write to a raw file is stuck. Never to restart: a restart waits on the same file. */
const notWritten = (what: string) => new Refused(`The disk has not finished writing ${what} in 30 seconds. Nothing was changed; check the disk, and try again once it answers.`, 409);

/** That refusal naming the stuck file and its service, or null when none is. The title comes from the recorders' memory: a read could wait on the same disk. */
function writeStuck(): Refused | null {
  const stuck = sampleArchive.writeStuck();
  if (!stuck) return null;
  const { serviceKey, serviceDate } = stuck.ctx;
  const title = RECORDERS.map((r) => r.getCurrent()).find((c) => c?.serviceKey === serviceKey && c.planTitle)?.planTitle;
  const service = title ? `"${scrub(title, 60)}" (${scrub(serviceDate)})` : serviceDirName(serviceKey, serviceDate);
  return notWritten(`${stuck.file} of ${service}${stuck.more ? ` and ${plural(stuck.more, "more file", "more files")}` : ""}`);
}

/**
 * Wait for `p`, and answer how many ms that took. `refusal` is asked at the start,
 * every second, and once more when `p` is there, each time with the ms waited so
 * far. The first refusal it gives is logged and thrown. Not timed by the wall
 * clock: one set back would let a change apply after the browser gave up.
 */
async function waitUnless(what: string, p: Promise<unknown>, refusal: (waitedMs: number) => Refused | null): Promise<number> {
  const since = performance.now();
  for (let there = false; ; there = await settles(p, 1_000)) {
    const waitedMs = performance.now() - since;
    const refused = refusal(waitedMs);
    if (refused) {
      console.warn(`[history] ${scrub(what)} was refused after waiting ${scrub(Math.round(waitedMs / 1000))} s: ${scrub(refused.message)}`);
      throw refused;
    }
    if (there) return waitedMs;
  }
}

/**
 * Run `run` when everything queued before it has finished: a History change, or
 * an archive export or import, which read and rewrite the same records and raw
 * folders. One still waiting when a write is stuck, or after
 * holdLimits.queueWaitMs, is refused and never runs, so nothing is applied
 * after its caller was told it was not. `what` names it on the log.
 * `readsOnly` for an export: it changes nothing and waits for no write, so a
 * stuck one does not refuse it. That is when a copy is needed most.
 */
export async function inTurn<R>(what: string, run: () => Promise<R>, readsOnly = false): Promise<R> {
  const behind = turn ?? "another History change";
  let end!: () => void;
  const ended = new Promise<void>((resolve) => (end = resolve));
  const front = new Promise<void>((resolve) => void edits.enqueue(() => (resolve(), ended)));
  try {
    const waitedMs = await waitUnless(what, front, (waitedMs) =>
      (readsOnly ? null : writeStuck()) ?? (waitedMs > holdLimits.queueWaitMs ? new Refused(HISTORY_BUSY, 409) : null),
    );
    if (waitedMs >= 5_000) console.log(`[history] ${scrub(what)} waited ${scrub(Math.round(waitedMs / 1000))} s behind ${scrub(behind)}`);
    turn = what;
    return await run().finally(() => {
      turn = null;
      if (!readsOnly) changesMade++;
    });
  } finally {
    end();
  }
}

function oneEditAtATime<A extends unknown[], R extends object>(what: string, edit: (...args: A) => Promise<R>): (...args: A) => Promise<R & TaperNote> {
  return (...args) =>
    inTurn(what, async () => {
      released = [];
      let result: R;
      try {
        result = await edit(...args);
      } catch (err) {
        // The edit's own failure is the one its caller gets. resumeTaper has
        // already logged why it could not pick the taper back up.
        await resumeTaper(released.splice(0)).catch(() => undefined);
        throw err;
      }
      const taperNotResumed = await resumeTaper(released.splice(0));
      return taperNotResumed ? { ...result, taperNotResumed } : result;
    });
}

/** What a second import is told while an archive import runs. */
export const IMPORT_RUNNING = "An archive import is running. Try again when it finishes.";

/** An archive import is running, from its upload being unpacked to its end. */
let importRunning = false;

/** Run an archive import. While it runs, a second is refused (IMPORT_RUNNING). */
export async function asArchiveImport<R>(fn: () => Promise<R>): Promise<R> {
  if (importRunning) {
    console.warn(`[history] a second archive import was refused: ${scrub(IMPORT_RUNNING)}`);
    throw new Refused(IMPORT_RUNNING, 409);
  }
  importRunning = true;
  try {
    return await fn();
  } finally {
    importRunning = false;
  }
}

/** Two recordings as a refusal names them, which is as History lists them: by title, with the time when both have one title. */
async function shownNames(a: string, t: string): Promise<[string, string]> {
  const [from, into] = await Promise.all([serviceTimelineStore.get(a), serviceTimelineStore.get(t)]);
  const names: [string, string] = [from?.planTitle ?? a, into?.planTitle ?? t];
  if (names[0] !== names[1]) return names;
  const withTime = (name: string, r: ServiceTimeline | null) => {
    const startsAt = Date.parse(r?.serviceTimeStartsAt ?? r?.startedAt ?? "");
    return Number.isFinite(startsAt) ? `${name} · ${clockOf(startsAt).slice(0, 5)}` : name;
  };
  return [withTime(names[0], from), withTime(names[1], into)];
}

/**
 * Refuse a change to a recording a stopped merge is part-way through moving: a
 * rebuild would take a record down to the rows still in its folder, and another
 * merge or a delete would leave the rest nowhere to go. That same merge may go on:
 * `into` is where a merge of `serviceKey` goes. Returns whether it is that one.
 */
async function refuseWhilePartWay(serviceKey: string, into?: string): Promise<boolean> {
  const asked = into === undefined ? [serviceKey] : [serviceKey, into];
  const merge = (await partWayMerges()).find((m) => asked.includes(m.source.serviceKey) || asked.includes(m.target.serviceKey));
  if (!merge) return false;
  const [a, t] = [merge.source.serviceKey, merge.target.serviceKey];
  if (serviceKey === a && into === t) return true;
  const [aName, tName] = await shownNames(a, t);
  const refused = new Refused(
    `"${aName}" is part-way through being merged into "${tName}". Press Merge again on "${aName}", choosing "${tName}", to finish that first. Nothing was changed.` +
      (merge.stopped ? ` The last try stopped: ${merge.stopped}` : ""),
    409,
  );
  console.warn(`[history] ${scrub(turn)} of ${scrub(asked.join(" into "))} was refused: ${scrub(refused.message, 600)}`);
  throw refused;
}

/** Deletes all three records and keeps the raw archive as the source of truth because deleting it is irreversible. */
export const deleteServiceRecords = oneEditAtATime("a delete", async function deleteServiceRecords(
  serviceKey: string,
): Promise<{ deleted: boolean; records: string[] }> {
  await assertEditable("deleted", serviceKey);
  await refuseWhilePartWay(serviceKey);
  logTaperEnded("delete", forgetAll("deleted", serviceKey));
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

/** Keep samples within the new ramp and taper, re-tag them as pre/post, and drop only those outside. */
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
 * `trim` answers that refusal, so it counts only while nothing has changed since:
 * an import between the two can leave more outside the window than was asked about.
 *
 * Everything is derived first and written only once the edit is allowed; the
 * records come from get(), which hands out copies, so a refusal changes nothing.
 */
export function editServiceWindow(serviceKey: string, opts: WindowEdit): Promise<WindowTrim & TaperNote> {
  return windowInTurn(serviceKey, opts, trimAskedAt.get(serviceKey) ?? changesMade);
}

interface WindowEdit {
  startedAt?: string;
  endedAt?: string;
  trim?: boolean;
}

/** changesMade as each service's last window refused for what it would delete left it. */
const trimAskedAt = new Map<string, number>();

const windowInTurn = oneEditAtATime("a window edit", async function editServiceWindow(serviceKey: string, opts: WindowEdit, askedAt: number): Promise<WindowTrim> {
  // Stored as toISOString spells it, so the records compare and sort as instants.
  const stamp = (name: string, iso: string | undefined): string | undefined => {
    if (iso === undefined) return undefined;
    const at = canonicalInstant(iso);
    if (at === null) throw new InvalidWindowError(`The ${name} time is not a time, so the window was not changed.`);
    return at;
  };
  const startedAt = stamp("start", opts.startedAt);
  const endedAt = stamp("end", opts.endedAt);
  await assertEditable("re-windowed", serviceKey);

  const endMs = endedAt ? Date.parse(endedAt) : null;
  const trim: WindowTrim = { items: 0, itemTimeEdits: 0, samples: 0, splItems: 0 };
  const rewindow = <T extends { startedAt: string; endedAt?: string | null }>(next: T | null): T | null => {
    if (!next) return null;
    if (startedAt) next.startedAt = startedAt;
    if (endedAt) next.endedAt = endedAt;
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
    if (!opts.trim || changesMade !== askedAt) {
      trimAskedAt.set(serviceKey, changesMade + 1); // this turn counts too, once it ends
      console.warn(
        `[history] ${scrub(serviceKey)}: refused a window edit that would delete ${scrub(describeTrim(trim))} — ${scrub(opts.trim ? "another change came after it was confirmed" : "not sent as a trim")}.`,
      );
      throw new WindowTrimsDataError(trim);
    }
    console.warn(`[history] ${scrub(serviceKey)}: window edit trimmed ${scrub(describeTrim(trim))}.`);
  }

  // After every refusal, before the first write (see forgetAll).
  forgetForEdit("re-windowed", serviceKey);
  trimAskedAt.delete(serviceKey);
  // After forgetAll's check too: a record a recorder holds unsaved is not in the stores yet.
  if (!tl && !att && !spl) throw noRecord(serviceKey);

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

/** An edit of a service nothing was recorded for: 404, rather than a 200 that changed nothing. */
function noRecord(serviceKey: string, what = ""): Refused {
  return new Refused(`No ${what}recording found for "${scrub(serviceKey)}".`, 404);
}

/** Overrides whether every run of this plan item counts toward the service timers. */
export const setItemCounted = oneEditAtATime("an item counted change", async function setItemCounted(serviceKey: string, itemId: string, counted: boolean): Promise<object> {
  await assertEditable("edited", serviceKey);
  forgetForEdit("edited", serviceKey); // see editServiceWindow
  const tl = await serviceTimelineStore.get(serviceKey);
  if (!tl) throw noRecord(serviceKey);
  const hits = tl.items.filter((x) => x.itemId === itemId);
  if (hits.length === 0) throw new Refused(`No item "${scrub(itemId)}" in the recording of "${scrub(serviceKey)}".`, 404);
  // A rebuild uses countedByOperator to distinguish the override from recorder-set counted: false.
  for (const it of hits) {
    it.counted = counted;
    it.countedByOperator = true;
  }
  await serviceTimelineStore.upsert(tl);
  broadcastTimeline(tl);
  return {};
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

/** Logs the refusal beside the run it names. The toast is the only other trace. */
function refuseItemTimes(serviceKey: string, run: string, reason: string): never {
  console.warn(`[history] ${scrub(serviceKey)}: refused a time correction for ${scrub(run)} — ${scrub(reason)}`);
  throw new ItemTimeEditError(reason);
}

/** "20:15:00–20:26:22", or "20:15:00–(open)" for an item still running. */
function span(startedAt: string, endedAt: string | null): string {
  const s = Date.parse(startedAt);
  const e = endedAt ? Date.parse(endedAt) : NaN;
  return `${Number.isFinite(s) ? clockOf(s) : "?"}–${Number.isFinite(e) ? clockOf(e) : "(open)"}`;
}

/**
 * An override kept from an earlier edit, canonicalised as this edit writes it
 * back. Older builds stored any spelling Date.parse took, and every reader of a
 * stored stamp reads it with Date.parse, so that is the instant it keeps: the
 * app time zone is for a stamp the operator sends now (canonicalInstant), never
 * a reason to move one already stored. One nothing reads is kept as it was: it
 * is not this edit's to refuse.
 */
function storedInstant(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const at = Date.parse(v);
  return Number.isFinite(at) ? new Date(at).toISOString() : v;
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
export const setItemTimes = oneEditAtATime("an item time edit", async function setItemTimes(
  serviceKey: string,
  itemId: string,
  sequence: number,
  /** Absent keeps the override, null clears it, and an ISO string sets it. */
  times: { startedAt?: string | null; endedAt?: string | null },
): Promise<ServiceTimeline> {
  await assertEditable("edited", serviceKey);
  const run = `${itemId}#${sequence}`;
  const tl = await serviceTimelineStore.get(serviceKey);
  if (!tl) refuseItemTimes(serviceKey, run, `No recording found for "${serviceKey}".`);
  const item = tl.items.find((x) => x.itemId === itemId && x.sequence === sequence);
  if (!item) {
    refuseItemTimes(serviceKey, run, "That item is no longer in this recording — reload the service and try again.");
  }

  // The last entry for this run wins, as in overlaidTimeline.
  const forRun = (tl.itemTimeEdits ?? []).filter((e) => e?.itemId === itemId && e.sequence === sequence);
  const prior = forRun[forRun.length - 1];
  // Stored as toISOString spells it: an override restating the recorded time is no edit (overlaidTimeline).
  const sent = (label: string, v: string | null | undefined): string | undefined => {
    if (v == null) return undefined;
    return canonicalInstant(v) ?? refuseItemTimes(serviceKey, run, `That ${label} time is not a time I can read.`);
  };
  const startedAt = "startedAt" in times ? sent("start", times.startedAt) : storedInstant(prior?.startedAt);
  const endedAt = "endedAt" in times ? sent("end", times.endedAt) : storedInstant(prior?.endedAt);

  const effStart = startedAt ?? item.startedAt;
  const effEnd = endedAt ?? item.endedAt;
  // Strictly after. Clear the override to say the item did not happen.
  if (!correctionFits(item, { startedAt, endedAt })) {
    refuseItemTimes(serviceKey, run, "The end has to come after the start.");
  }
  // Inside the recording's window. Fix the window first.
  if (!correctionInWindow(tl, item, { startedAt, endedAt })) {
    refuseItemTimes(
      serviceKey,
      run,
      `That is outside the recording's own window (${span(tl.startedAt, tl.endedAt)}). ` +
        "Fix the service start and end first, then the item.",
    );
  }

  // After every refusal above, so a refused edit changes nothing; before the record is touched. See editServiceWindow.
  forgetForEdit("edited", serviceKey);
  const rest = (tl.itemTimeEdits ?? []).filter((e) => !(e?.itemId === itemId && e.sequence === sequence));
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
export const recalcAttendance = oneEditAtATime("a recalculate", async function recalcAttendance(serviceKey: string): Promise<object> {
  await assertEditable("recalculated", serviceKey);
  forgetForEdit("recalculated", serviceKey); // see editServiceWindow
  const att = await attendanceStore.get(serviceKey);
  if (!att) throw noRecord(serviceKey, "attendance ");
  const skipped = recomputeAttendance(att);
  await attendanceStore.upsert(att);
  broadcast("attendance:history", att);
  sayNotRebased(serviceKey, "Recalculate", skipped);
  return {};
});

export interface RebuiltRecord {
  /** The raw layer supplied it this run. */
  rebuilt: boolean;
  /** What the record holds afterwards, counting samples for attendance. */
  items: number;
  /** True when this store has no record for the key at all. */
  missing: boolean;
}

/** What a rebuild did, per record. */
export interface RebuildOutcome {
  timeline: RebuiltRecord;
  spl: RebuiltRecord;
  attendance: RebuiltRecord;
  /** A merge that removes nothing. The cap only refuses additions. */
  baptism: RebuiltRecord;
  /** What the write did, with write counts zeroed on failure. */
  baptismDetail?: {
    updated: number;
    added: number;
    unchanged: number;
    newer: number;
    disagreeing: number;
    invalid: number;
    kept: number;
    /** New sessions the cap refused. */
    full: number;
  };
  /** Legs whose write failed after another landed. */
  failed: string[];
  /** Result of repairBootCloseGaps, or "none" when there was no gap. */
  gapRepair?: GapRepairOutcome;
  /** Item time corrections the rebuilt timeline no longer takes (correctionsTheRecordTakes),
   *  left out of it: each with its item and the times it set, so it can be entered again. */
  itemTimeEditsRemoved: RemovedCorrection[];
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

/** Rebuilds timeline from events.csv, SPL from spl.csv, and attendance from stored samples, and merges baptisms. Counted overrides survive, hand time edits are lost, and it throws when nothing lands. */
export const rebuildServiceRecords = oneEditAtATime("a rebuild", async function rebuildServiceRecords(serviceKey: string): Promise<RebuildOutcome> {
  await assertEditable("rebuilt", serviceKey);
  await refuseWhilePartWay(serviceKey);
  forgetForEdit("rebuilt", serviceKey); // see editServiceWindow

  const outcome: RebuildOutcome = {
    timeline: { ...NO_RECORD },
    spl: { ...NO_RECORD },
    attendance: { ...NO_RECORD },
    baptism: { ...NO_RECORD },
    failed: [],
    itemTimeEditsRemoved: [],
  };

  // Derive every leg before writing any, so a bad row costs nothing.
  const pending: { name: LegName; write: () => Promise<void> }[] = [];
  try {
    const serviceDate = await serviceDateOf(serviceKey);
    // No date means no recording at all (500). An existing recording with no raw rows gets 409.
    if (!serviceDate) {
      throw new Error(`no record for "${serviceKey}" names a service date, so its raw rows cannot be located`);
    }
    const dir = serviceDirPath(serviceKey, serviceDate);

    // Timeline, from events.csv.
    const tl = await serviceTimelineStore.get(serviceKey);
    if (tl) {
      const rows = await readArchiveRows(dir, "events");
      if (rows && rows.length > 0) {
        // A record an import stored as it came can hold an edit that is not an
        // object: it is no correction, so the rebuild does not read it, and names
        // it by its position.
        const stored = (tl.itemTimeEdits ?? []) as unknown[];
        const notCorrections = stored.flatMap((e, position) => (isRecord(e) ? [] : [notACorrection(position)]));
        const readable = { ...tl, itemTimeEdits: stored.filter(isRecord) as unknown as ServiceItemTimeEdit[] };
        // A correction whose run the rows no longer produce is named with the rest, on one line.
        const { record: next, orphaned } = rebuildTimeline(readable, rows);
        // The rebuilt runs can start later than the stored ones (a raw row is
        // stamped when the sound-level recorder saw the change), so a carried
        // correction is judged again on the record as it will be written.
        const { taken, refused } = correctionsTheRecordTakes(next, next.itemTimeEdits ?? []);
        if (taken.length) next.itemTimeEdits = taken;
        else delete next.itemTimeEdits;
        // Titles from the stored runs too: an orphan's run is not in the rebuilt record.
        const removed = removedCorrections([...notCorrections, ...orphaned, ...refused], [...next.items, ...readable.items]);
        outcome.timeline = { rebuilt: true, items: next.items.length, missing: false };
        pending.push({
          name: "timeline",
          write: async () => {
            await serviceTimelineStore.upsert(next);
            outcome.itemTimeEditsRemoved = removed;
            logRemovedByRebuild(serviceKey, removed, next.serviceDate);
            broadcastTimeline(next);
          },
        });
      } else {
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

    // From its stored samples, the same pass as Recalculate.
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
    if (err instanceof Refused) throw err;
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

/** The four legs and the noun each counts, shared by the log line and outcome. */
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

/** Older row stamps lagged the timer's stamp, so ids for the same session can differ by up to this much. */
const BAPTISM_SKEW_MS = 2000;

/** Above clock noise (ms) and below the time it takes to press Finish again. */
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

/** updated + added + unchanged + newer + disagreeing, used in the log and BaptismRebuildOutcome.sessions. */
function baptismSessionsWritten(plan: BaptismRebuildPlan, updated: number, added: number): number {
  return updated + added + plan.unchanged + plan.newer + plan.disagreeing;
}

/** Matches ids across the whole batch first, then pairs the rest nearest-first within BAPTISM_SKEW_MS so an early session cannot steal a later one's closer match. Reads every stored session and writes nothing. */
async function planBaptismRebuild(serviceKey: string, serviceDate: string): Promise<BaptismRebuildPlan> {
  // Nothing is written yet, so writes that do not all land in 30 s refuse the
  // rebuild here. With queueWaitMs before it, still inside the browser's limit.
  await waitUnless(`a rebuild of ${serviceKey}`, sampleArchive.flush(serviceDirName(serviceKey, serviceDate)), (waitedMs) => (waitedMs >= 30_000 ? (writeStuck() ?? notWritten("this recording's rows")) : null));
  const rows = await readBaptismRows(serviceKey, serviceDate);
  const allStored = await baptismStore.listSessions();
  const storedForService = () => allStored.filter((s) => s.serviceKey === serviceKey);
  const existingCount = storedForService().length;

  if (rows === null) {
    return {
      rows: null,
      toWrite: [],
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
  for (const c of candidates) {
    if (fallbackMatch.has(c.r) || consumed.has(c.s.id)) continue;
    fallbackMatch.set(c.r, c.s);
    consumed.add(c.s.id);
  }

  const toWrite: BaptismSession[] = [];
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
      toWrite.push(r);
      continue;
    }

    const mMs = Date.parse(match.finishedAt);
    if (!Number.isFinite(rMs) || !Number.isFinite(mMs)) {
      invalid += 1;
      invalidNotes.push(`session ${match.id}'s finish time could not be compared to the rows (unreadable on one side) — keeping the store`);
      continue;
    }

    // Replace only on a later Finish. Inside the tie band the store wins.
    const delta = rMs - mMs;
    if (delta > BAPTISM_FINISH_TIE_MS) {
      // Keep the stored identity and take only people and finishedAt from the rows.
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

/** The sole caller of mergeRebuilt writes the plan, clears restored save-failure notes, and logs even a no-op so kept is visible. */
async function applyBaptismRebuild(
  serviceKey: string,
  plan: BaptismRebuildPlan,
): Promise<{ updated: number; added: number; full: number; restoredIds: ReadonlySet<string> }> {
  const rowCount = (plan.rows ?? []).length;
  for (const note of plan.invalidNotes) console.warn(`[baptism] rebuild of ${scrub(serviceKey)}: ${scrub(note)}`);
  for (const note of plan.disagreementNotes) console.warn(`[baptism] rebuild of ${scrub(serviceKey)}: ${scrub(note)}`);

  const tail =
    `${scrub(plan.unchanged)} unchanged, ${scrub(plan.newer)} newer in the store, ` +
    `${scrub(plan.disagreeing)} disagreeing with the rows, ${scrub(plan.kept)} not in the raw rows` +
    (plan.invalid > 0 ? `, ${scrub(plan.invalid)} unreadable` : "");
  // An empty plan writes nothing: mergeRebuilt answers zeros for it.
  const { added, addedIds, updated, updatedIds, full } = await baptismStore.mergeRebuilt(plan.toWrite).catch((err: unknown) => {
    // Rethrow the original error because both callers sanitize and errorMessage reads .message.
    console.warn(`[baptism] rebuild of ${scrub(serviceKey)} failed: ${scrubCause(errorMessage(err))}`);
    throw err;
  });
  if (full > 0) {
    console.warn(
      `[baptism] rebuild: the store is full at ${scrub(MAX_BAPTISM_SESSIONS)} sessions — ` +
        `${scrub(full)} new session(s) for ${scrub(serviceKey)} could not be added`,
    );
  }

  // An add or update restores a failed save. An id refused at capacity stays unresolved.
  const restoredIds = new Set([...addedIds, ...updatedIds]);
  baptismTimerService.clearRestoredSaveErrors(restoredIds);
  // Broadcast on any write because the Baptisms tab and History read the store.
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
  /** updated + added + unchanged + newer + disagreeing (see baptismSessionsWritten). */
  sessions: number;
  /** A later Finish updated the stored people and finishedAt. */
  updated: number;
  /** No match in the store at all; added as a new session. */
  added: number;
  /** Same Finish within BAPTISM_FINISH_TIE_MS and same people, so nothing was written. */
  unchanged: number;
  /** The stored Finish was later than the tie band, so the session was kept. */
  newer: number;
  /** Same Finish with different people. The stored session was kept and the mismatch logged. */
  disagreeing: number;
  /** Unreadable rebuilt or stored finishedAt. A matched session counts here only and is left untouched. */
  invalid: number;
  /** Unmatched stored sessions for this service, left untouched. */
  kept: number;
  /** New sessions the cap refused without evicting existing sessions. */
  full: number;
  /** Ids written. A save-failure entry checks for its id here before reporting success. */
  restoredIds: string[];
}

/** Baptism-only Rebuild from raw shares planning and applying with rebuildServiceRecords. The merge can re-add a deleted session, as the confirmation says. */
export const rebuildServiceBaptisms = oneEditAtATime("a baptism rebuild", async function rebuildServiceBaptisms(serviceKey: string): Promise<BaptismRebuildOutcome> {
  await assertEditable("rebuilt", serviceKey);
  await refuseWhilePartWay(serviceKey);

  const serviceDate = await serviceDateOf(serviceKey);
  if (!serviceDate) {
    // This key names no recording at all, not a recording with nothing
    // behind it, so it is not the 409 below. A merge into such a key is a 404
    // (MergeRefusedError); a rebuild of one stays a RebuildFailedError (500).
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
    // applyBaptismRebuild logged the failure. The reply carries only the fixed sentence.
    throw new RebuildFailedError(errorMessage(err));
  }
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
});

/**
 * The fields every recorder writes to say WHICH occurrence a record describes.
 * Identical across all three record types, so one shape re-keys any of them.
 */
type OccurrenceIdentity = Omit<ServiceOccurrence, "openingItemId" | "startedAt" | "endedAt">;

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

/** A source-only record takes the target identity to match the archive moved to the target. */
function adoptIdentity<T extends OccurrenceIdentity>(record: T, identity: OccurrenceIdentity): T {
  return { ...record, ...identity };
}

/** A merge with nothing to do: the same recording twice (400), or a target or
 *  source that names no recording (404). Nothing was changed. */
export class MergeRefusedError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404,
  ) {
    super(message);
    this.name = "MergeRefusedError";
  }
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
  /** The source's item time corrections the merge did not apply, under the
   *  target's key: each run as `itemId#sequence`, and each correction with its
   *  item's title and the times it set (the import's field and shape). Empty when none. */
  itemTimeEditsDropped: { serviceKey: string; runs: string[]; corrections: RemovedCorrection[] }[];
  /** The target's own corrections the merged record could not keep: one that
   *  names no run in it, or one that no longer fits it (the merge closed or
   *  moved its window). Same shape. */
  ownItemTimeEditsDropped: { serviceKey: string; runs: string[]; corrections: RemovedCorrection[] }[];
  /** Readers that could not be told of rows written once the merge let them
   *  through, as `<folder> (<source>)`, each on an [archive] line. The merge
   *  itself is done; a page showing the service may be out of date until reloaded. */
  readersNotTold: string[];
}

/** A merge that stopped part-way (500). `outcome` is what landed before
 *  `failed`; the cause is told as replyMessage tells it, never a server path. */
export class MergePartlyFailedError extends Error {
  constructor(
    readonly failed: string,
    readonly outcome: MergeOutcome,
    cause: unknown,
    /** An earlier run of this merge stopped part-way, with what it had merged. */
    again: boolean,
  ) {
    const landed = [...outcome.merged, ...outcome.moved];
    const archive = outcome.archivesMoved || again ? ", and the raw samples had moved to the target" : "";
    super(
      // "May be": its save can land and the source's delete after it fail.
      `The merge stopped at the ${failed} record, which may be part-written: ` +
        (landed.length ? `${landed.join(", ")} had already merged${archive}. ` : `nothing ${again ? "more had merged this time" : "had merged yet"}${archive}. `) +
        replyMessage(cause),
      { cause },
    );
    this.name = "MergePartlyFailedError";
  }
}

/** What became of the raw archive in a merge: moved; nothing left to move (a
 *  stopped merge run again after every row had moved), the source's folder
 *  removed; or left alone, a date missing on one side. */
type ArchiveMove = "moved" | "nothing left to move" | "left in place";

/** Move the source's raw files into the target's archive, and say what moved.
 *  Logged rather than silent: this moves the source of truth and removes a
 *  directory, and the operator's only other evidence is the merged record. */
async function mergeArchives(sourceKey: string, targetKey: string, run: MergeRun): Promise<ArchiveMove> {
  const [sourceDate, targetDate] = await Promise.all([
    serviceDateOf(sourceKey),
    serviceDateOf(targetKey),
  ]);
  if (!sourceDate || !targetDate) {
    console.warn(
      `[history-edit] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: no service date on one side, ` +
        "leaving the raw archive alone. The merged record will not survive a rebuild.",
    );
    return "left in place";
  }
  const moved = await sampleArchive.mergeInto({ serviceKey: sourceKey, serviceDate: sourceDate }, { serviceKey: targetKey, serviceDate: targetDate }, run);
  console.log(`[archive] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: moved ${scrub(moved.join(", ") || "no raw file", 1000)}`);
  return moved.length ? "moved" : "nothing left to move";
}

/** The `code` the merge route answers a MergeStoppedPartWay with. */
export const MERGE_STOPPED_PART_WAY = "merge-stopped-part-way";

/**
 * A merge that stopped part-way through the raw files (500,
 * MERGE_STOPPED_PART_WAY): the kinds this run moved and the ones it did not, the
 * cause as a reply may say it, and its message: mergeStoppedSentence with the two
 * keys, then the cause. A stop before anything moved is not one of these: it
 * answers as the cause does.
 */
export class MergeStoppedPartWay extends Error {
  readonly moved: string[];
  readonly notMoved: string[];
  /** The failure itself, as replyMessage tells it: the page shows it after its own sentence. */
  readonly causeText: string;
  constructor(sourceKey: string, targetKey: string, run: MergeRun, cause: unknown) {
    const kinds = run.kinds();
    const causeText = replyMessage(cause);
    // mergeInto names only the sources it moves, so the sentence is never null here.
    const said = mergeStoppedSentence(scrub(sourceKey), scrub(targetKey), kinds) ?? "The merge stopped part-way.";
    super(`${said} ${causeText}`, { cause });
    this.name = "MergeStoppedPartWay";
    [this.moved, this.notMoved, this.causeText] = [kinds.moved, kinds.notMoved, causeText];
  }
}

/**
 * Merge one service recording (source) INTO another (target) across all three
 * stores, then delete the source. Fixes a mis-split service (e.g. a run that
 * overran its planned end and rolled the tail into the next occurrence's record):
 * Merge the wrong record back into the right one. mergeRunsInTimeOrder unions item runs, and attendance samples are put in one frame
 * and aggregates re-derived; each record's end becomes the later of the two
 * (laterEnd). Its start stays the target's, even when the source began earlier.
 */
export const mergeServiceRecords = oneEditAtATime("a merge", async function mergeServiceRecords(sourceKey: string, targetKey: string): Promise<MergeOutcome> {
  // Its own deadline runs from reaching the front: its checks' reads count against the disk.
  const startBy = Date.now() + holdLimits.mergeStartMs;
  if (!sourceKey || !targetKey || sourceKey === targetKey) {
    throw new MergeRefusedError("Choose two different recordings to merge.", 400);
  }
  const folders: string[] = [];
  for (const key of [sourceKey, targetKey]) {
    const date = await serviceDateOf(key);
    if (date) folders.push(serviceDirName(key, date));
  }
  await assertEditable("merged", sourceKey, targetKey);
  const run = new MergeRun(await refuseWhilePartWay(sourceKey, targetKey), await shownNames(sourceKey, targetKey));

  // Read this before anything moves so a source-only store can re-key onto the target.
  const targetIdentity = await identityOf(targetKey);
  if (!targetIdentity) {
    throw new MergeRefusedError(`Nothing to merge into: no record found for "${scrub(targetKey)}".`, 404);
  }

  // Every check passed. From forgetAll's re-check (live, open, unsaved) to the
  // hold, no await: a merge that is going to be refused holds nothing and
  // closes no writer, and a service that came live or open during the checks
  // above is refused there.
  // Past its deadline already (its checks took that long): refused before it
  // holds or forgets anything, as the hold would stop it at once.
  if (Date.now() >= startBy) {
    console.warn(`[archive] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: could not start in time, so it was not started. ${scrub(MERGE_STOPPED)}`);
    throw new HoldStoppedError(MERGE_STOPPED);
  }
  // Release both keys before the first write (see forgetAll).
  logTaperEnded("merge", forgetAll("merged", sourceKey, targetKey));
  // Both folders are held for the whole merge, so a row recorded for either
  // while it runs waits, and lands (the source's in the target) once it ends.
  // And no recorder resumes either while it runs: one that did saved the
  // source back after the merge removed it (see whileMerging).
  const readersNotTold: string[] = [];
  return whileMerging(
    [sourceKey, targetKey],
    () => sampleArchive.withHold(folders, () => mergeHeld(sourceKey, targetKey, targetIdentity, readersNotTold, run), { startBy, notTold: readersNotTold }),
    startBy,
  ).catch((err: unknown) => mergeStopped(sourceKey, targetKey, run, err));
});

/** A merge that failed: say why with its mark, while it has one, and how far it got. Here, as a stop on the way out answers from the hold and not from mergeInto. */
async function mergeStopped(sourceKey: string, targetKey: string, run: MergeRun, err: unknown): Promise<never> {
  if (!run.marked) throw err;
  const told = err instanceof MergePartlyFailedError ? err : new MergeStoppedPartWay(sourceKey, targetKey, run, err);
  if (told instanceof MergeStoppedPartWay) {
    console.error(
      `[history] merge of ${scrub(sourceKey)} into ${scrub(targetKey)} stopped part-way through the raw samples: ` +
        `moved [${scrub(told.moved.join(", ") || "none")}], not all moved [${scrub(told.notMoved.join(", ") || "none")}]: ${scrubCause(errorMessage(err))}`,
    );
  }
  // Not after a stop by the hold: the disk was not answering, and this would wait for it.
  if (!(err instanceof HoldStoppedError)) {
    const stopped = replyMessage(err instanceof MergePartlyFailedError ? err.cause : err);
    await setMark(sourceKey, (was) => was && { ...was, stopped }).catch((e: unknown) =>
      console.warn(`[archive] why the merge of ${scrub(sourceKey)} stopped could not be kept with its mark: ${scrubCause(errorMessage(e))}`),
    );
  }
  throw told;
}

async function mergeHeld(sourceKey: string, targetKey: string, targetIdentity: OccurrenceIdentity, readersNotTold: string[], run: MergeRun): Promise<MergeOutcome> {
  // Filled by the hold as it lets rows through (withHold's notTold).
  const outcome: MergeOutcome = { merged: [], moved: [], archivesMoved: false, itemTimeEditsDropped: [], ownItemTimeEditsDropped: [], readersNotTold };

  // ── Raw samples ──
  // Move the archive first because rebuilds read it and a failure here touches no record.
  const archive = await mergeArchives(sourceKey, targetKey, run);
  outcome.archivesMoved = archive === "moved";
  // The raw files are done with, moved or left alone: rows recorded from here
  // on are written at once. Throws if a recording stopped the merge before it
  // got here, so no record is touched.
  sampleArchive.letThrough();

  // A merge stuck on the disk past its deadline lets a recording of either
  // service start (whileMerging). Whatever it then does to that service's
  // records the recorder would save over, so it stops: before each leg, and
  // before each delete of the source, which the recorder may have just resumed.
  const noRecordingStarted = () => {
    for (const k of [sourceKey, targetKey]) if (heldByRecorder(k)) throw new ServiceIsLiveError("merged");
  };
  const dropSource = async (store: { delete(serviceKey: string): Promise<boolean> }, channel: HistoryRemovedChannel | null) => {
    noRecordingStarted();
    await deleteAnnounced(store, channel, sourceKey);
  };

  // Each leg stops the merge where it fails, and the error names what already landed.
  const leg = async (name: string, write: () => Promise<void>) => {
    try {
      noRecordingStarted();
      await write();
    } catch (err) {
      console.error(
        `[history-edit] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: could not write the ${scrub(name)} record, so the merge stopped: ${scrubCause(errorMessage(err))}`,
      );
      throw new MergePartlyFailedError(name, { ...outcome, merged: [...outcome.merged], moved: [...outcome.moved] }, err, run.again);
    }
  };

  // ── SPL ──
  await leg("spl", async () => {
    const [srcSpl, tgtSpl] = await Promise.all([
      splHistoryStore.get(sourceKey),
      splHistoryStore.get(targetKey),
    ]);
    if (srcSpl && tgtSpl) {
      const fromSource = new Set(srcSpl.items);
      tgtSpl.items = mergeRunsInTimeOrder(tgtSpl.items, srcSpl.items);
      carryUnreadableItems(tgtSpl, srcSpl, run.again);
      // The target's primary metric, which the source may not have recorded under.
      const unread = carryPrimaryReading(
        tgtSpl.items.filter((i) => fromSource.has(i)),
        srcSpl.metricKey,
        tgtSpl.metricKey,
      );
      if (unread > 0) {
        console.warn(
          `[history-edit] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: ${scrub(unread)} item(s) from the source ` +
            `never read ${scrub(tgtSpl.metricKey)}, the target's primary metric; their own readings are kept by name.`,
        );
      }
      tgtSpl.endedAt = laterEnd(tgtSpl.endedAt, srcSpl.endedAt);
      await splHistoryStore.upsert(tgtSpl);
      await dropSource(splHistoryStore, null);
      broadcast("spl:history", tgtSpl);
      outcome.merged.push("spl");
    } else if (srcSpl) {
      const moved = adoptIdentity(srcSpl, targetIdentity);
      await splHistoryStore.upsert(moved);
      await dropSource(splHistoryStore, null);
      broadcast("spl:history", moved);
      outcome.moved.push("spl");
    }
  });

  // ── Attendance ──
  await leg("attendance", async () => {
    const [srcAt, tgtAt] = await Promise.all([
      attendanceStore.get(sourceKey),
      attendanceStore.get(targetKey),
    ]);
    if (srcAt && tgtAt) {
      // Each side uses raw samples minus its own baseline. Align before joining (see alignAttendance).
      const aligned = alignAttendance(tgtAt, srcAt);
      if (aligned.frames === "unknown") {
        console.warn(
          `[history-edit] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: one record already holds attendance joined without aligning, ` +
            "or has a baseline that is not a number, so the two were merged without aligning them.",
        );
      }
      tgtAt.attendanceBaseline = aligned.attendanceBaseline;
      tgtAt.samples = aligned.samples;
      // Keep unaligned joins marked so later merges and imports leave their frames alone.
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
      await dropSource(attendanceStore, ATTENDANCE_REMOVED_CHANNEL);
      broadcast("attendance:history", tgtAt);
      outcome.merged.push("attendance");
    } else if (srcAt) {
      const moved = adoptIdentity(srcAt, targetIdentity);
      await attendanceStore.upsert(moved);
      await dropSource(attendanceStore, ATTENDANCE_REMOVED_CHANNEL);
      broadcast("attendance:history", moved);
      outcome.moved.push("attendance");
    }
  });

  // ── Baptism sessions ──
  await leg("baptism sessions", async () => {
    // Re-tag the source's sessions in the flat store, and the one the timer
    // holds, which is saved there only when it finishes. The CSV moved with the archive.
    // The timer first: a Finish between the two saves its session under the key
    // the timer holds, which is then already the target. The other way round it
    // saved under the source, after the re-key had passed it by.
    // moveService throws only after the timer has moved (its save failed and is retried),
    // so a throw from it still means the sessions moved, which the caller tells the operator.
    const noteMoved = () => {
      if (!outcome.moved.includes("baptism sessions")) outcome.moved.push("baptism sessions");
    };
    try {
      if (await baptismTimerService.moveService(sourceKey, targetKey)) noteMoved();
    } catch (err) {
      noteMoved();
      throw err;
    }
    const rekeyedSessions = await baptismStore.rekeyServiceKey(sourceKey, targetKey);
    if (rekeyedSessions.size > 0) noteMoved();
    if (rekeyedSessions.size > 0) {
      // reload-on-baptism-change.ts listens for baptism:rebuilt.
      broadcast("baptism:rebuilt", { serviceKey: targetKey, ids: [...rekeyedSessions] });
    }
  });

  // ── Timeline ──
  // Last: the page offers Merge for a recording with a timeline record, so a merge that
  // stops at any leg can be pressed again.
  await leg("timeline", async () => {
    const [srcTl, tgtTl] = await Promise.all([
      serviceTimelineStore.get(sourceKey),
      serviceTimelineStore.get(targetKey),
    ]);
    if (srcTl && tgtTl) {
      // Which target run stands for each source run, before the merge renumbers them.
      const standsFor = pairRuns(tgtTl.items, srcTl.items);
      const bothRuns = [...tgtTl.items, ...srcTl.items]; // each item's title, for what the merge reports
      const endedAt = laterEnd(tgtTl.endedAt, srcTl.endedAt);
      // The merged record's window: the target's start, the later end.
      const merged = mergeRunsKeepingCorrections(tgtTl, srcTl, { startedAt: tgtTl.startedAt, endedAt });
      tgtTl.items = merged.items;
      carryUnreadableItems(tgtTl, srcTl, run.again);
      if (merged.edits.length) tgtTl.itemTimeEdits = merged.edits;
      else delete tgtTl.itemTimeEdits;
      tgtTl.endedAt = endedAt;
      await serviceTimelineStore.upsert(tgtTl);
      // What it did not keep, with the item and the times, so each can be entered again.
      const notApplied = removedCorrections(merged.notApplied, bothRuns);
      const own = removedCorrections([...merged.orphaned, ...merged.ownRemoved], bothRuns);
      logOwnRemovedByMerge(sourceKey, targetKey, own, tgtTl.serviceDate);
      logNotAppliedByMerge(sourceKey, targetKey, notApplied, tgtTl.serviceDate);
      // A setting the source made that the merged run reads otherwise, by the
      // page's own rule (an unset buffer or pre-service item is not counted).
      logCountedNotKept(sourceKey, targetKey, srcTl.items.filter((r) => r.counted != null && isCountedItem(standsFor.get(r) ?? r, tgtTl) !== r.counted));
      if (notApplied.length) outcome.itemTimeEditsDropped.push({ serviceKey: targetKey, runs: notApplied.map((c) => c.run), corrections: notApplied });
      if (own.length) outcome.ownItemTimeEditsDropped.push({ serviceKey: targetKey, runs: own.map((c) => c.run), corrections: own });
      await dropSource(serviceTimelineStore, TIMELINE_REMOVED_CHANNEL);
      broadcastTimeline(tgtTl);
      outcome.merged.push("timeline");
    } else if (srcTl) {
      // Source-only: re-key rather than leave it behind over a moved archive.
      const moved = adoptIdentity(srcTl, targetIdentity);
      await serviceTimelineStore.upsert(moved);
      await dropSource(serviceTimelineStore, TIMELINE_REMOVED_CHANNEL);
      broadcastTimeline(moved);
      outcome.moved.push("timeline");
    }
  });

  if (run.marked) {
    // The merge is done. Not saved, the mark is settled the next time it is asked (partWayMerges).
    await setMark(sourceKey, (was) => was && markOf(was.source, was.target, "finished")).catch((err: unknown) =>
      console.warn(`[archive] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: done, but its mark could not be saved as finished: ${scrubCause(errorMessage(err))}`),
    );
  } else if (!outcome.merged.length && !outcome.moved.length) {
    const done = (await mergeMarks()).find((m) => m.state === "finished" && m.source.serviceKey === sourceKey);
    if (!done) throw new MergeRefusedError(`Nothing to merge: no record found for "${scrub(sourceKey)}".`, 404);
    const [from, into] = await shownNames(sourceKey, done.target.serviceKey);
    throw new MergeRefusedError(`"${scrub(from)}" has already been merged into "${scrub(into)}".`, 404);
  }

  console.log(
    `[history-edit] merge ${scrub(sourceKey)} -> ${scrub(targetKey)}: ` +
      `merged [${scrub(outcome.merged.join(", ") || "none")}], ` +
      `re-keyed [${scrub(outcome.moved.join(", ") || "none")}], ` +
      `archive ${scrub(archive)}.`,
  );
  return outcome;
}
