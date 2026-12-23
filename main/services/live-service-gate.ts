// live-service-gate.ts — the one reading of whether a service is live.
//
// Every question the app asks about Planning Center Live is answered here, so no
// two readers can disagree: is a service running (serviceRunning), is Live on an
// item (inLiveItem), did one start or stop between two readings (serviceStarted,
// serviceStopped), is a start near (nearStart, countdownStartMs), and may the
// recorders record this tick (shouldRecordLive), the subject of the rest of this
// header.
//
// One rule above all others: IF PCO SAYS A SERVICE IS LIVE, NOTHING STOPS THE
// RECORDING. Not a clock, not a calendar, not a timezone, not a date comparison.
// This is not a preference — it is the lesson from an outage. The old gate asked
// "does the service's date equal the server's date"; on a UTC host that went false
// at 19:00 local, mid-item, and silently closed all three recorders for the rest
// of a live service. A recording in progress is now un-stoppable by any of that.
//
// Two rules, in order:
//
//   1. LATCH — an open record plus a live plan item keeps recording, full stop.
//      No time-based test is even consulted. The latch releases only when the
//      record is closed, and only PCO leaving item mode can close it.
//
//   2. START WINDOW — with nothing open, start only on a service near now. This is
//      the one thing the old date test was genuinely for: stepping through NEXT
//      Sunday's plan in PCO Live during the week must not create a record dated
//      today. A ±12h window says that without a midnight cliff, because it is
//      anchored to the SERVICE's own time — so unlike a calendar comparison, its
//      value cannot change while a service is running.
//
// `serviceEnded` is deliberately NOT handled by shouldRecordLive. It is the plan's
// own SERVICE END header — an explicit operator signal, position-based, and
// therefore incapable of misfiring on a clock. serviceRunning applies it, and the
// recorders and the plan controller all ask serviceRunning, so they cannot
// disagree about whether a service is still going.

import type { PcoLiveDTO } from "../types/stage.js";
import { isRecord } from "../types/is-record.js";
import { zonedDateKey } from "./app-timezone.js";

/**
 * A pco:live payload off a channel, for the readers below; null for anything that
 * is not an object. The gate reads only `mode`, `currentItemId`, `serviceEnded`
 * and the start times, and tolerates any of them missing.
 */
export function asPcoLive(payload: unknown): PcoLiveDTO | null {
  return isRecord(payload) ? (payload as unknown as PcoLiveDTO) : null;
}

/**
 * How far from "now" a service may start and still open a NEW record.
 *
 * Generous on purpose. It only has to separate today's service from one days
 * away; it must never be tight enough to second-guess a service that is actually
 * happening, however long it runs or however far its start slipped.
 */
export const SERVICE_START_WINDOW_MS = 12 * 60 * 60_000;

/** The instant a live tick's service is anchored to, or null when unknowable. */
function serviceAnchorMs(live: PcoLiveDTO): number | null {
  const ref = live.serviceTimeStartsAt ?? live.liveStartAt;
  if (!ref) return null;
  const t = Date.parse(ref);
  return Number.isFinite(t) ? t : null;
}

/**
 * Is this service close enough to now to START recording?
 *
 * Fails OPEN: with no usable time signal we record. A missing plan time is a PCO
 * cache miss, not evidence that nothing is happening, and refusing to record a
 * real service is far worse than keeping one stray record.
 */
export function isServiceNearNow(live: PcoLiveDTO | LeftPlanService, nowMs: number = Date.now()): boolean {
  const anchor = "leftPlan" in live ? live.anchorMs : serviceAnchorMs(live);
  if (anchor === null) return true;
  return Math.abs(nowMs - anchor) <= SERVICE_START_WINDOW_MS;
}

/**
 * What the update guard keeps of a reading of the plan just left, until the plan
 * switched to is read (stage-controller dropLiveOfLeftPlan): whether that service
 * was running, and the time it is anchored to. Nothing else, so no title, label,
 * item or plan id outlives the switch. Not a PcoLiveDTO, and not assignable to
 * one: nothing that shows, records or publishes a reading can be handed it.
 */
export interface LeftPlanService {
  readonly leftPlan: true;
  /** serviceRunning's answer on a current reading: in an item, not past SERVICE END. */
  readonly running: boolean;
  /** serviceAnchorMs: the service time's start, else the live item's. */
  readonly anchorMs: number | null;
}

/** The left plan's service, copied out of its last reading. */
export function leftPlanService(live: PcoLiveDTO): LeftPlanService {
  return { leftPlan: true, running: inLiveItem(live) && !live.serviceEnded, anchorMs: serviceAnchorMs(live) };
}

/** Planning Center is in one of this plan's items: the reading of "live" every
 *  recorder trusts. `preservice` is not it: every plan with a service time gets
 *  that countdown, days ahead.
 *
 *  Not the same as running: Live parked on a trailing item past SERVICE END is
 *  on an item. Ask this for what acts on the item Live sits on (Prev/Next, the
 *  live row, the poll cadence, baptism auto-start); ask serviceRunning for
 *  whether a service is under way. */
export function inLiveItem(live: PcoLiveDTO): live is PcoLiveDTO & { currentItemId: string } {
  return live.mode === "item" && !!live.currentItemId;
}

/**
 * Planning Center reports this service RUNNING: in one of its items and not
 * parked past its SERVICE END header. Parking on a trailing buffer item below
 * SERVICE END is how every service ends, and Live stays in that item.
 *
 * `stale`: the reading is the last good one, kept while reads fail. It counts
 * only while its service is near now: a failing read is not evidence the
 * service stopped, and neither is it evidence of one days old.
 */
export function serviceRunning(live: PcoLiveDTO, opts: { stale?: boolean; nowMs?: number } = {}): boolean {
  if (!inLiveItem(live) || live.serviceEnded) return false;
  return !opts.stale || isServiceNearNow(live, opts.nowMs);
}

/**
 * Did a service start between two readings? From no item into a running one.
 *
 * Stepping back above SERVICE END from the trailing item is not a start: the
 * service never stopped being this one, and Live never left the plan. Nor is
 * Live opened on an item past SERVICE END: that service is over. A null reading
 * (none yet, or nothing live) is not on an item.
 *
 * Not seen: the next service on the same plan started straight from the last
 * one parked past its SERVICE END. Two readings cannot tell that from a step
 * back: `serviceTimeId` is picked by the clock (pickServiceTime in pco-live.ts), so while
 * Live sits parked through the gap it has usually rolled to the next service
 * already. The recorders can, because they hold the record's own occurrence.
 */
export function serviceStarted(prev: PcoLiveDTO | null, next: PcoLiveDTO | null): boolean {
  return !(prev && inLiveItem(prev)) && !!next && serviceRunning(next);
}

/**
 * Did the running service stop between two readings: Live passing SERVICE END,
 * or leaving the plan while it ran. Leaving the plan from a trailing item past
 * SERVICE END is not a second stop.
 */
export function serviceStopped(prev: PcoLiveDTO | null, next: PcoLiveDTO | null): boolean {
  return !!prev && serviceRunning(prev) && !(next && serviceRunning(next));
}

/**
 * How long past its start a countdown still counts as a service about to begin.
 *
 * Planning Center reports `preservice` from the moment a plan has a service time,
 * days out, and keeps reporting it past the start while nobody drives Live: until
 * the plan rolls over, or in manual plan mode for days. So a countdown says "a
 * service is starting" only near its start. Half an hour past it covers a late
 * start; past that, an undriven Live is indistinguishable from a service that has
 * finished. Home's mood and automation's "no service is live" share it.
 */
export const START_GRACE_MS = 30 * 60_000;

/**
 * The instant a preservice countdown counts down to: its target (the top of the
 * plan, which pre-roll items above SERVICE START put before the service time),
 * else the service time. Null outside preservice, or with neither.
 */
export function countdownStartMs(live: Pick<PcoLiveDTO, "mode" | "targetAt" | "serviceTimeStartsAt">): number | null {
  if (live.mode !== "preservice") return null;
  const t = Date.parse(live.targetAt ?? live.serviceTimeStartsAt ?? "");
  return Number.isFinite(t) ? t : null;
}

/**
 * Is a start near: no more than `leadMs` ahead of now, and no more than
 * `graceMs` (START_GRACE_MS unless the caller names its own) behind it?
 *
 * The second question beside serviceRunning: not "is a service running" but "is
 * one about to". Every reader names its own lead, because each means a different
 * lead-up: Home two hours of setup, a cue the hour people arrive, attendance the
 * operator's taper window. Null with no start to measure from, so each caller
 * decides which way an unknown start fails.
 */
export function nearStart(startMs: number | null, nowMs: number, opts: { leadMs: number; graceMs?: number }): boolean | null {
  if (startMs === null || !Number.isFinite(startMs)) return null;
  const untilStart = startMs - nowMs;
  return untilStart <= opts.leadMs && -untilStart <= (opts.graceMs ?? START_GRACE_MS);
}

/**
 * The gate every recorder asks.
 *
 * @param hasOpenRecord true when this recorder holds a record that is not yet
 *   closed. That is the latch: while it holds, the answer for a live item is
 *   unconditionally yes.
 */
export function shouldRecordLive(
  live: PcoLiveDTO,
  hasOpenRecord: boolean,
  nowMs: number = Date.now(),
): boolean {
  if (!inLiveItem(live)) return false;
  if (hasOpenRecord) return true; // rule 1 — nothing time-based may end a live recording
  return isServiceNearNow(live, nowMs); // rule 2
}

/**
 * The calendar date to file a record under, in the APP's zone.
 *
 * Derived from the service's own start time, not from "now": an evening service
 * recorded either side of midnight-UTC used to be stamped with two different days
 * depending on which side of 19:00 local the record happened to open.
 */
export function serviceDateKey(live: PcoLiveDTO, nowMs: number = Date.now()): string {
  return zonedDateKey(serviceAnchorMs(live) ?? nowMs);
}
