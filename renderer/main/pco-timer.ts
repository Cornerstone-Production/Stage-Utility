// Shared PCO timer logic for the dashboard + stage display. Mirrors PCO's green
// timer: ALWAYS counts down — to the service start before service ("preservice"),
// then each item's length while live ("item"). Goes negative (counts past 0) when
// an item runs over, exactly like PCO, including an item whose length an operator
// cut to 0:00 or below in Live. Only an item with no length at all counts up.

import { formatHms } from "../../main/services/duration-format.js";
import { inLiveItem, serviceRunning } from "../../main/services/live-service-gate.js";

export interface PcoTimer {
  mode: "item" | "preservice";
  /** Item title, or "Service starts". */
  label: string | null;
  /** Seconds remaining; negative when over (item) or once the start passes. When
   *  `countUp`, this is elapsed seconds (positive, increasing) instead. */
  seconds: number;
  over: boolean;
  /** True for a live item with no length at all (`lengthSec` null) — `seconds`
   *  counts UP (elapsed). A length of 0 or below is over, not this. */
  countUp: boolean;
}

/** Compute the live countdown. Returns null when there's nothing to count down.
 *
 *  An item parked past the plan's SERVICE END header is nothing to count down:
 *  the service is over (live-service-gate.ts serviceRunning, the reading the
 *  recorders close on), though Live stays in that trailing item until somebody
 *  moves it. Counting it kept every surface that draws this timer on "Over". */
export function computePcoTimer(pcoLive: PcoLiveDTO | null, serverNow: number): PcoTimer | null {
  if (!pcoLive || pcoLive.mode === "none") return null;

  if (pcoLive.mode === "item") {
    if (!serviceRunning(pcoLive) || !pcoLive.liveStartAt) return null;
    // Date.parse answers NaN for a malformed stamp, and NaN would draw as a
    // timer on every surface. No timer is the honest answer for an unreadable start.
    const startedAt = Date.parse(pcoLive.liveStartAt);
    if (!Number.isFinite(startedAt)) return null;
    // Never negative: the frame that starts an item is drawn with the last
    // tick's `now`, which can fall before the start it carries, and an item
    // that has run for less than nothing would count down from more than its
    // length (or count up from "−0:01").
    const elapsed = Math.max(0, (serverNow - startedAt) / 1000);
    if (pcoLive.lengthSec == null) {
      // Live item with no set length (e.g. a pre-service item) — count UP elapsed so
      // it still reads as live instead of reverting to the service-start countdown.
      return { mode: "item", label: pcoLive.label, seconds: elapsed, over: false, countUp: true };
    }
    const remaining = pcoLive.lengthSec - elapsed;
    return { mode: "item", label: pcoLive.label, seconds: remaining, over: remaining < 0, countUp: false };
  }

  // preservice
  if (!pcoLive.targetAt) return null;
  const target = Date.parse(pcoLive.targetAt);
  if (!Number.isFinite(target)) return null;
  const remaining = (target - serverNow) / 1000;
  return {
    mode: "preservice",
    label: pcoLive.label ?? "Service starts",
    seconds: remaining,
    over: remaining < 0,
    countUp: false,
  };
}

/**
 * Seconds until the service starts while Planning Center counts down to it; null
 * otherwise, and once the start has passed. What "Next service · in 1:30:00"
 * reads: a live item's remaining time is not a start.
 */
export function secondsToStart(pcoLive: PcoLiveDTO | null, serverNow: number): number | null {
  const t = computePcoTimer(pcoLive, serverNow);
  return t?.mode === "preservice" && !t.over ? t.seconds : null;
}

/**
 * The countdown to a plan's own start, for a plan the live feed does not cover.
 *
 * The same shape as the pre-service timer, so the header draws it the same way
 * ("Starts in 3d 23h"). Null once the start has passed: a finished or running
 * plan that is not the app's has nothing honest to count down.
 */
export function startsInTimer(serviceTimes: readonly string[] | undefined, serverNow: number): PcoTimer | null {
  const start = Date.parse(serviceTimes?.[0] ?? "");
  if (!Number.isFinite(start) || start <= serverNow) return null;
  return { mode: "preservice", label: "Service starts", seconds: (start - serverNow) / 1000, over: false, countUp: false };
}

// Format a duration. Days for long pre-service waits ("6d 2h"), h:mm:ss past an
// hour, else mm:ss. Negative → leading "−" (e.g. an item run over).
export function fmtDuration(totalSec: number): string {
  return formatHms(totalSec, { negative: "minus", days: true });
}

/**
 * The instant the service is projected to end, in epoch ms — or null when there
 * is no honest answer.
 *
 * The arithmetic is the pacing widget's, rearranged. Pacing says how far the
 * clock has slipped against the plan; this says where that slippage lands. Both
 * reduce to the same thing:
 *
 *   end = (when the live item was due to finish) + (every planned length after it)
 *
 * anchored forward to `serverNow` once the live item is past its planned end, so
 * an item that keeps running pushes the projection out in real time. Written that
 * way rather than as `now + remaining` on purpose: while an item runs INSIDE its
 * plan the answer is a constant, and a constant does not flicker between 11:32
 * and 11:33 on a wall.
 *
 * WHEN THERE IS NO ANSWER — each returns null rather than a confident wrong time:
 *
 *  - No live item. Idle, pre-service, or between services: PCO is not saying
 *    where in the plan we are, so there is no "rest of the plan" to add up.
 *  - The service is over (`serviceEnded`, PCO's own SERVICE END marker).
 *  - The plan rundown has not loaded, or the live item is not in it — a plan
 *    swapped underneath us, or an item deleted mid-service.
 *  - The live item has no planned length. This is the one worth stating: without
 *    it we do not know when the CURRENT item ends, so no later item's start is
 *    known either. Adding up the remaining items alone would quietly report the
 *    end of a service whose clock has not started.
 *
 * A LATER item with no length contributes 0, matching ServiceCue's projected
 * clock column — a half-filled-in plan reads early rather than blank.
 *
 * Items PCO marks `service_position: "post"` are left out. The question is when
 * the SERVICE ends, and post-service music is not part of it. A plan that marks
 * nothing includes whatever trails it, which is the best it can do.
 */
export function projectedServiceEndMs(
  pcoLive: PcoLiveDTO | null,
  planItems: PlanItemsDTO | null,
  serverNow: number,
): number | null {
  if (!pcoLive || !inLiveItem(pcoLive) || !serviceRunning(pcoLive) || !pcoLive.liveStartAt) return null;

  const items = planItems?.items;
  if (!items || items.length === 0) return null;
  const idx = items.findIndex((it) => it.id === pcoLive.currentItemId);
  if (idx < 0) return null;

  const startMs = Date.parse(pcoLive.liveStartAt);
  if (!Number.isFinite(startMs)) return null;

  // PCO Live's length first: it is the rundown's plus the operator's live
  // length_offset, so it is when the item really ends — at 0 or below, the item
  // is already over and the projection runs from now. The rundown's own length
  // is the fallback for a Live answer that carries none.
  const current = pcoLive.lengthSec ?? items[idx].lengthSec;
  if (pcoLive.lengthSec == null && !(current > 0)) return null;

  let restSec = 0;
  for (let i = idx + 1; i < items.length; i++) {
    const it = items[i];
    if (it.servicePosition === "post") continue;
    if (it.lengthSec > 0) restSec += it.lengthSec;
  }

  return Math.max(startMs + current * 1000, serverNow) + restSec * 1000;
}
