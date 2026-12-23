// Restart, update and deploy share this service activity check.
//
// A service is active while serviceRunning reports it under way or a recorder
// still has an open record. The preservice countdown and items after SERVICE END
// do not qualify as running.
//
// Apply SERVICE_START_WINDOW_MS to stale readings and their open records when a
// service start is known. Without any live reading, an open record cannot hold an
// update on that reading's account. It still holds while its recorder ticked within
// SERVICE_GAP_MS (the gap isRecording uses): a recording that was running minutes
// ago, though nothing now reads it, as after Planning Center is turned off. One
// nothing ticks stops holding at the gap, so an orphaned record never holds for good.
// After a plan switch the reading of the plan left is that reading until the plan
// switched to is read (stageController.getLeftPlanService, narrowed to whether it
// was running and when it started): its records are still open.
//
// The recorders decide whether to record independently in live-service-gate.ts.

import type { PcoLiveDTO } from "../types/live.js";
import { attendanceRecorder } from "./attendance-recorder.js";
import { isServiceNearNow, serviceRunning, type LeftPlanService } from "./live-service-gate.js";
import { serviceTimelineRecorder } from "./service-timeline-recorder.js";
import { SERVICE_GAP_MS, tickedWithinGap } from "./service-recorder.js";
import { splRecorder } from "./spl-recorder.js";
import { scrub } from "./scrub.js";
import { STATE_UNKNOWN, stageController, UNKNOWN_HOLD_MS } from "./stage-controller.js";

export interface ServiceActivity {
  active: boolean;
  /** What would be interrupted, one phrase each, in a fixed order: "A PCO service is live". Empty when not active. */
  reasons: string[];
}

/** A recorder's current record, as far as this needs it: open until it has an end. */
type Recording = { endedAt?: string | null } | null;

export interface ActivityReadings {
  /** The followed plan's reading, or after a plan switch with no read of the new plan yet, what is kept of the plan left (never current). */
  live: PcoLiveDTO | LeftPlanService | null;
  /** `live` is the last good reading, kept while Planning Center's reads fail (or before the first). */
  stale: boolean;
  nowMs: number;
  spl: Recording;
  attendance: Recording;
  timeline: Recording;
  /** Each recorder's last running tick (epoch ms), 0 before the first since this server started (ServiceRecorder.lastLiveTickAt). */
  ticks: { spl: number; attendance: number; timeline: number };
}

/** The reason an open record holds by its recorder's recent tick alone. */
export const RECENTLY_RECORDING = `A recording was active within the last ${SERVICE_GAP_MS / 60_000} minutes`;

/** The recorders, by the name a log line gives them, in the reasons' order. */
const RECORDERS = [
  ["spl", "SPL"],
  ["attendance", "attendance"],
  ["timeline", "service history"],
] as const;

const open = (r: Recording): boolean => r !== null && !r.endedAt;

/** The rule, over the readings. */
export function serviceActivityOf(r: ActivityReadings): ServiceActivity {
  const reasons: string[] = [];
  const left = r.live && "leftPlan" in r.live ? r.live : null;
  const reading = r.live && !("leftPlan" in r.live) ? r.live : null;
  // The plan left's service is never a current reading: it counts only while near now, as a kept one does.
  const stale = r.stale || left !== null;
  const running = left ? left.running && isServiceNearNow(left, r.nowMs) : reading !== null && serviceRunning(reading, { stale, nowMs: r.nowMs });
  if (running) reasons.push("A PCO service is live");
  // An open record counts while there is a reading to close it by: a current one, or a kept one of a service near now.
  const recordsCount = r.live !== null && (!stale || isServiceNearNow(r.live, r.nowMs));
  if (recordsCount && open(r.spl)) reasons.push("SPL is recording");
  if (recordsCount && open(r.attendance)) reasons.push("Attendance is recording");
  if (recordsCount && open(r.timeline)) reasons.push("Service history is recording");
  // No reading to close it by: it counts while its recorder ticked within the gap, never for good.
  if (!recordsCount && RECORDERS.some(([k]) => open(r[k]) && tickedWithinGap(r.ticks[k], r.nowMs))) reasons.push(RECENTLY_RECORDING);
  return { active: reasons.length > 0, reasons };
}

/** The rule, over what this server holds now. */
export function serviceActivity(): ServiceActivity {
  return serviceActivityOf({
    live: stageController.getLastLive() ?? stageController.getLeftPlanService(),
    stale: !stageController.liveKnown(),
    nowMs: Date.now(),
    spl: splRecorder.getCurrent(),
    attendance: attendanceRecorder.getCurrent(),
    timeline: serviceTimelineRecorder.getCurrent(),
    ticks: { spl: splRecorder.lastLiveTickAt(), attendance: attendanceRecorder.lastLiveTickAt(), timeline: serviceTimelineRecorder.lastLiveTickAt() },
  });
}

/** The recorders with a record open, by the name a log line gives them. Never what a record holds. */
export function openRecorders(): string[] {
  const current = { spl: splRecorder.getCurrent(), attendance: attendanceRecorder.getCurrent(), timeline: serviceTimelineRecorder.getCurrent() };
  return RECORDERS.filter(([k]) => open(current[k])).map(([, name]) => name);
}

/**
 * Say, once for this action, that the update lock let an update or restart through
 * while a recorder still holds a record open: it had no reading to close the record
 * by and no recent tick, or was past the 12 hours. "Let through" is all it claims:
 * the route may still refuse the request's own input afterwards. An override is not
 * said here but in the one line lockAllows logs for it. Nothing when no record is open.
 */
export function sayRecordOpen(action: string): void {
  const names = openRecorders();
  if (names.length === 0) return;
  console.warn(`[updater] ${scrub(action)} let through with a record still open (${scrub(names.join(", "))}): the update lock does not hold it: no live reading it trusts, and no recorder ticked in the last ${SERVICE_GAP_MS / 60_000} minutes`);
}

/** The hold end the lapse line was last said for: one line per stretch of not knowing. */
let lapseSaidFor: number | null = null;

/**
 * Does not knowing the service state hold an update now? Henry's rule, for every
 * update this server makes or tells a machine to make: this server's restart and
 * update (restartLock), a Mac helper's update (machine-updates.ts) and the
 * ServiceCue page's deploy (servicecue-deployer.ts).
 *
 * While the service state is not known (stage-controller serviceTimesKnown), that
 * counts as a service that may be under way, for UNKNOWN_HOLD_MS after boot or the
 * last time the state was known, whichever is later (a read that succeeds while
 * another still fails does not restart it): an update in the scheduled
 * hour runs its first check before Planning Center has been read. Past that,
 * unknown is not live, so an outage cannot hold every update for good; the first
 * caller to ask after it says so once on [updater]. A service known live, or a
 * recorder still open, holds whatever the time: that is serviceActivity's answer,
 * which every caller asks as well.
 */
export function unknownHolds(): boolean {
  if (stageController.serviceTimesKnown()) return false;
  const endsAt = stageController.unknownHoldEndsAt();
  if (Date.now() < endsAt) return true;
  if (lapseSaidFor !== endsAt) {
    lapseSaidFor = endsAt;
    console.log(`[updater] service state unknown for ${scrub(UNKNOWN_HOLD_MS / 60_000)} min (Planning Center's service times or live state not read since the server started, or failing); updates and restarts go ahead`);
  }
  return false;
}

/** May the server restart now? serviceActivity, with an unknown state held as unknownHolds says. The update lock and the scheduled auto-update both read it. */
export function restartLock(): ServiceActivity {
  const activity = serviceActivity();
  return unknownHolds() ? { active: true, reasons: [...activity.reasons, STATE_UNKNOWN] } : activity;
}

// The stage controller's own auto-update asks the same question. It is handed the
// answer rather than importing this module: every recorder imports the controller
// (through service-recorder.ts), so an import the other way would be a cycle.
stageController.setServiceActivitySource(restartLock, sayRecordOpen);
