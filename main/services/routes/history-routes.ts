// history-routes.ts — Attendance, service timeline, baptism
//
// Recorded service history: attendance counts, actual rundown timing, and
// the baptism timer.

import { oneOf } from "../field-rules.js";
import { BAPTISM_MODES } from "../../types/baptism.js";
import { type RouteCtx, json, error, pcoReadFailed, queryFlag, readJsonObject, replyFailure, replyShown, requiredField } from "./context.js";
import { baptismTriggersStore } from "../baptism-triggers-store.js";
import { stageController } from "../stage-controller.js";
import { attendanceStore } from "../attendance-store.js";
import { attendanceRecorder } from "../attendance-recorder.js";
import { serviceTimelineStore } from "../service-timeline-store.js";
import { serviceTimelineRecorder } from "../service-timeline-recorder.js";
import { baptismTimerService } from "../baptism-timer-service.js";
import { clockOf } from "../app-timezone.js";
import { scrub } from "../scrub.js";
import {
  deleteServiceRecords,
  editServiceWindow,
  isServiceLive,
  MERGE_STOPPED_PART_WAY,
  MergeStoppedPartWay,
  mergeServiceRecords,
  rebuildServiceBaptisms,
  rebuildServiceRecords,
  recalcAttendance,
  setItemCounted,
  setItemTimes,
} from "../history-edit.js";
import { broadcastTimeline, overlaidTimeline } from "../history-item-times.js";
import { historyMilestonesStore } from "../history-milestones-store.js";
import { trendsPrefs } from "../trends-prefs.js";
import { sampleArchive } from "../archive/sample-archive.js";
import { serviceDirName } from "../archive/archive-paths.js";
import { readBaptismRows } from "../archive/rebuild-baptism.js";
import { baptismLaneSpans, type BaptismSpan } from "../archive/baptism-lane.js";

/**
 * Every service type id that has a SERVICE the Trends chart draws, for
 * validating a milestone's scope.
 *
 * From the recorded history rather than from Planning Center: a milestone is
 * about what was RECORDED, and a type PCO has since renamed or removed still
 * has recordings the chart draws.
 *
 * The SPL store is deliberately NOT consulted. The chart's series are built
 * from `rows` — the union of timeline and attendance records — so a type with
 * sound and neither of those has no line for a mark to be scoped to, and
 * accepting it would store a milestone that could never appear. That is the
 * exact failure this check exists to prevent, so the two stores read here are
 * the two the chart itself reads, and the refusal says so rather than claiming
 * the type "has never recorded" when it may well have recorded sound.
 */
async function recordedServiceTypeIds(): Promise<string[]> {
  const ids = new Set<string>();
  for (const rec of await serviceTimelineStore.list()) {
    if (rec.serviceTypeId) ids.add(rec.serviceTypeId);
  }
  for (const rec of await attendanceStore.list()) {
    if (rec.serviceTypeId) ids.add(rec.serviceTypeId);
  }
  return [...ids];
}

/** How long a lane read waits for its service's rows. Exported so a test runs it short. */
export const laneLimits = { waitMs: 2_000 };

/**
 * One service's baptism lane, derived from its own `baptism.csv`.
 *
 * Flushed before the read. emitRaw queues its append without awaiting it, and commit()
 * broadcasts `baptism:state` in the same call — so the Baptisms tab, which
 * refetches this on that push, would otherwise read the file a row short and
 * draw the press it is reacting to as not having happened.
 *
 * The directory is named by key AND date, and the date is read off the
 * service's timeline record, never parsed from the key: a key ends in a date
 * only when Planning Center had no service-time id for the occurrence, and in
 * that id otherwise. The record is what emitRaw took the date from when it
 * wrote the rows. The live one first, because the recorder persists on a
 * debounce and a service opened seconds ago is not in the store yet.
 *
 * `[]` when the service has no baptism archive. An archive that exists and
 * cannot be read is a failure, not an empty lane: readArchiveRows throws for it.
 */
async function baptismLaneFor(serviceKey: string): Promise<BaptismSpan[]> {
  const record = await serviceTimelineRecorder.getRecord(serviceKey);
  if (!record) return [];
  // This service's rows only, and not for ever: a merge or an import holding
  // its folder (or a disk not answering) leaves the read to what is on disk,
  // and the timer pushes the lane again when the held rows are written.
  await sampleArchive.flushWithin(serviceDirName(serviceKey, record.serviceDate), laneLimits.waitMs);
  const rows = await readBaptismRows(serviceKey, record.serviceDate);
  return rows === null ? [] : baptismLaneSpans(rows, serviceKey);
}

/**
 * Every action `POST /api/baptism/<action>` actually handles, as a SORTED
 * runtime array — one entry per line, never a bare count, for the reason
 * this repo's other exact-list guards give: a count cannot tell an add plus
 * a remove from no change. `as const` so BaptismAction below is a literal
 * union, not `string`.
 *
 * Ties the switch below to this array through the exhaustiveness check at
 * its `default:` (see baptism-actions.test.ts's own module comment for why a
 * text scan of the switch was not enough): a `case` label not in this array
 * fails at its own line (`tsc` TS2678, not comparable to `BaptismAction`),
 * and an array member with no `case` fails at `default:` (its literal is not
 * assignable to `never`). baptism-actions.test.ts checks the third direction
 * this array cannot check itself — its own table of driven actions against
 * this array, at runtime — so an entry here with no test row is caught too.
 */
export const BAPTISM_ACTIONS = [
  "advance",
  "baptized",
  "dismiss-save-error",
  "finish",
  "mode",
  "next",
  "pause",
  "rebuild",
  "reset",
  "resume",
  "start",
  "start-baptisms",
  "undo",
] as const;
export type BaptismAction = (typeof BAPTISM_ACTIONS)[number];

export async function historyRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method } = c;
    if (method === "GET" && pathname === "/api/history/live") {
      const serviceKey = c.url.searchParams.get("serviceKey");
      if (!serviceKey) {
        error(res, "serviceKey query parameter required");
        return;
      }
      json(res, { live: isServiceLive(serviceKey) });
      return;
    }
    // ── Attendance history (mirrors the SPL history routes) ─────────────────
    if (method === "POST" && pathname === "/api/history/window") {
      const body = await readJsonObject(req);
      const serviceKey = requiredField(body, "serviceKey", "string");
      const edited = await editServiceWindow(serviceKey, {
        startedAt: typeof body.startedAt === "string" ? body.startedAt : undefined,
        endedAt: typeof body.endedAt === "string" ? body.endedAt : undefined,
        // Allow trimming recorded data only on literal true.
        trim: body.trim === true,
      });
      json(res, { ok: true, taperNotResumed: edited.taperNotResumed });
      return;
    }
    if (method === "POST" && pathname === "/api/history/recalc") {
      const body = await readJsonObject(req);
      const serviceKey = requiredField(body, "serviceKey", "string");
      json(res, { ok: true, ...(await recalcAttendance(serviceKey)) });
      return;
    }
    if (method === "POST" && pathname === "/api/history/rebuild") {
      const body = await readJsonObject(req);
      const serviceKey = requiredField(body, "serviceKey", "string");
      json(res, await rebuildServiceRecords(serviceKey));
      return;
    }
    if (method === "POST" && pathname === "/api/history/item-counted") {
      const body = await readJsonObject(req);
      if (typeof body.serviceKey !== "string" || typeof body.itemId !== "string" || typeof body.counted !== "boolean") {
        error(res, "body.serviceKey, body.itemId (strings) + body.counted (boolean) required");
        return;
      }
      json(res, { ok: true, ...(await setItemCounted(body.serviceKey, body.itemId, body.counted)) });
      return;
    }
    // Key the timing by item sequence as well as id because an item can run twice.
    if (method === "POST" && pathname === "/api/history/item-times") {
      const body = await readJsonObject(req);
      if (
        typeof body.serviceKey !== "string" ||
        typeof body.itemId !== "string" ||
        typeof body.sequence !== "number"
      ) {
        error(res, "body.serviceKey + body.itemId (strings) and body.sequence (number) required");
        return;
      }
      const times: { startedAt?: string | null; endedAt?: string | null } = {};
      for (const field of ["startedAt", "endedAt"] as const) {
        if (!(field in body)) continue;
        const v = body[field];
        if (v !== null && typeof v !== "string") {
          error(res, `body.${field} must be an ISO string, or null to clear it`);
          return;
        }
        times[field] = v;
      }
      json(res, await setItemTimes(body.serviceKey, body.itemId, body.sequence, times));
      return;
    }
    if (method === "POST" && pathname === "/api/history/merge") {
      const body = await readJsonObject(req);
      if (typeof body.sourceKey !== "string" || typeof body.targetKey !== "string") {
        error(res, "body.sourceKey + body.targetKey (strings) required");
        return;
      }
      let outcome;
      try {
        outcome = await mergeServiceRecords(body.sourceKey, body.targetKey);
      } catch (err) {
        if (!(err instanceof MergeStoppedPartWay)) throw err;
        // Which kinds of raw sample are where, beside the sentence: the page keeps this one up until dismissed.
        const { moved, inBoth, notMoved } = err;
        json(res, { error: replyShown(err.message), code: MERGE_STOPPED_PART_WAY, moved, inBoth, notMoved, cause: replyShown(err.causeText) }, 500);
        return;
      }
      json(res, { ok: true, ...outcome });
      return;
    }
    // ── Trends settings: which Smaart metric the Sound measure plots ──
    if (method === "GET" && pathname === "/api/history/trends-prefs") {
      json(res, trendsPrefs.state());
      return;
    }
    if (method === "POST" && pathname === "/api/history/trends-prefs") {
      const body = await readJsonObject(req);
      json(res, await trendsPrefs.setSoundMetric(body.soundMetric));
      return;
    }
    // ── Milestones: the operator's own dates marked under the Trends chart ──
    //
    // A plain list, not per-service: a milestone is a statement about the
    // history, not about one recording. The chart derives its OTHER marks (a
    // series title changing between consecutive recordings) itself and stores
    // nothing — see the store's header.
    if (method === "GET" && pathname === "/api/history/milestones") {
      json(res, historyMilestonesStore.all());
      return;
    }
    if (method === "POST" && pathname === "/api/history/milestones") {
      const body = await readJsonObject(req);
      if (typeof body.date !== "string" || typeof body.label !== "string") {
        error(res, "body.date + body.label (strings) required");
        return;
      }
      try {
        json(res, await historyMilestonesStore.save(
          {
            id: typeof body.id === "string" ? body.id : undefined,
            date: body.date,
            label: body.label,
            serviceTypeId: typeof body.serviceTypeId === "string" ? body.serviceTypeId : null,
          },
          // Every type the recorded history actually holds. A mark scoped to
          // anything else draws on no line at all and would be invisible with
          // no way to tell why.
          await recordedServiceTypeIds(),
        ));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }
    {
      const msMatch = pathname.match(/^\/api\/history\/milestones\/([^/]+)$/);
      if (msMatch && method === "DELETE") {
        const left = await historyMilestonesStore.remove(decodeURIComponent(msMatch[1]));
        if (left == null) {
          error(res, "no milestone with that id", 404);
          return;
        }
        json(res, left);
        return;
      }
    }

    if (method === "GET" && pathname === "/api/attendance/history/current") {
      json(res, attendanceRecorder.getCurrent());
      return;
    }
    if (method === "GET" && pathname === "/api/attendance/history") {
      const all = await attendanceStore.list();
      // `?summary=1` leaves a finished record's samples out: History, Trends
      // and Home read only its stored figures, and the samples are nearly all
      // of the bytes. A record still recording keeps them (see
      // ServiceAttendanceSummary). Without it the records go out whole.
      const summary = queryFlag(c.url, "summary", false);
      if (summary === null) {
        error(res, "summary must be 1 or 0");
        return;
      }
      json(res, summary ? all.map((r) => (r.endedAt == null ? r : { ...r, samples: undefined })) : all);
      return;
    }
    {
      const attMatch = pathname.match(/^\/api\/attendance\/history\/([^/]+)$/);
      if (attMatch && attMatch[1] !== "current") {
        const key = decodeURIComponent(attMatch[1]);
        if (method === "GET") {
          json(res, await attendanceRecorder.getRecord(key));
          return;
        }
        if (method === "DELETE") {
          json(res, await deleteServiceRecords(key));
          return;
        }
      }
    }

    // ── Service timeline (actual rundown timing; mirrors the SPL/attendance routes) ──
    if (method === "GET" && pathname === "/api/service-timeline/current") {
      const live = serviceTimelineRecorder.getCurrent();
      json(res, live && overlaidTimeline(live));
      return;
    }
    if (method === "POST" && pathname === "/api/service-timeline/current/reset-pacing") {
      // getCurrent returns the live object, so the next debounced persist writes this change.
      const current = serviceTimelineRecorder.getCurrent();
      if (!current || current.endedAt != null) {
        error(res, "No service is live right now — pacing can only be reset while one is recording.", 409);
        return;
      }
      const nowIso = new Date().toISOString();
      current.pacingResetAt = nowIso;
      await serviceTimelineStore.upsert(current);
      broadcastTimeline(current);
      console.log(
        `[service-timeline] pacing reset by operator at ${scrub(clockOf(Date.now()))} — items before it no longer count toward pacing`,
      );
      json(res, overlaidTimeline(current));
      return;
    }
    if (method === "GET" && pathname === "/api/service-timeline") {
      json(res, (await serviceTimelineStore.list()).map((r) => overlaidTimeline(r)));
      return;
    }
    {
      const tlMatch = pathname.match(/^\/api\/service-timeline\/([^/]+)$/);
      if (tlMatch && tlMatch[1] !== "current") {
        const key = decodeURIComponent(tlMatch[1]);
        if (method === "GET") {
          const rec = await serviceTimelineRecorder.getRecord(key);
          json(res, rec && overlaidTimeline(rec));
          return;
        }
        if (method === "DELETE") {
          json(res, await deleteServiceRecords(key));
          return;
        }
      }
    }

    // ── Baptism timer ───────────────────────────────────────────────────────
    if (method === "GET" && pathname === "/api/baptism") {
      json(res, baptismTimerService.getState());
      return;
    }
    if (method === "GET" && pathname === "/api/baptism/sessions") {
      json(res, await baptismTimerService.listSessions());
      return;
    }
    // A service's session lane: each testimony and baptism as a span in real
    // time, the gaps between them uncounted. See baptismLaneFor above.
    if (method === "GET" && pathname === "/api/baptism/lane") {
      const serviceKey = c.url.searchParams.get("serviceKey");
      if (!serviceKey) {
        error(res, "serviceKey query parameter required");
        return;
      }
      json(res, { spans: await baptismLaneFor(serviceKey) });
      return;
    }
    // Which plan items start each phase, for one plan. Kept per plan because the
    // baptisms usually happen during a song, and the songs change every week.
    if (pathname === "/api/baptism/triggers") {
      const planId = new URL(req.url ?? "", "http://x").searchParams.get("planId");
      if (method === "GET") {
        json(res, (await baptismTriggersStore.get(planId)) ?? {});
        return;
      }
      if (method === "POST") {
        const body = await readJsonObject(req);
        const id = typeof body.planId === "string" ? body.planId : planId;
        if (!id) {
          json(res, { error: "planId required" }, 400);
          return;
        }
        await baptismTriggersStore.set(id, {
          testimonyItemId: typeof body.testimonyItemId === "string" ? body.testimonyItemId : null,
          baptismItemId: typeof body.baptismItemId === "string" ? body.baptismItemId : null,
        });
        json(res, await baptismTriggersStore.get(id));
        return;
      }
    }
    if (method === "POST" && pathname.startsWith("/api/baptism/")) {
      const action = pathname.slice("/api/baptism/".length) as BaptismAction;
      switch (action) {
        case "start": json(res, baptismTimerService.start()); return;
        case "baptized": json(res, baptismTimerService.baptized()); return;
        case "start-baptisms": json(res, baptismTimerService.startBaptisms()); return;
        case "next": json(res, baptismTimerService.next()); return;
        case "advance": json(res, baptismTimerService.advance()); return;
        case "undo": json(res, baptismTimerService.undo()); return;
        case "finish": json(res, baptismTimerService.finish()); return;
        case "pause": json(res, baptismTimerService.pause()); return;
        case "resume": json(res, baptismTimerService.resume()); return;
        case "reset": json(res, baptismTimerService.reset()); return;
        case "dismiss-save-error": json(res, baptismTimerService.dismissSaveError()); return;
        case "mode": {
          const body = await readJsonObject(req);
          json(res, baptismTimerService.setMode(oneOf(body.mode, "body.mode", BAPTISM_MODES)));
          return;
        }
        case "rebuild": {
          const body = await readJsonObject(req);
          const serviceKey = requiredField(body, "serviceKey", "string");
          json(res, await rebuildServiceBaptisms(serviceKey));
          return;
        }
        default: {
          // Fails to compile when BAPTISM_ACTIONS lists an action with no case.
          const exhaustive: never = action;
          void exhaustive;
        }
      }
    }
    {
      const bapSessionMatch = pathname.match(/^\/api\/baptism\/sessions\/([^/]+)$/);
      if (bapSessionMatch && method === "DELETE") {
        json(res, { deleted: await baptismTimerService.deleteSession(decodeURIComponent(bapSessionMatch[1])) });
        return;
      }
    }

    // List the current plan's attachments (powers the layout editor's file picker).
    if (method === "GET" && pathname === "/api/pco/attachments") {
      try {
        json(res, await stageController.listPlanAttachments());
      } catch (err) {
        pcoReadFailed(res, "plan attachments", err);
      }
      return;
    }

    // Full rundown of the current plan (items + note columns) for the script /
    // SPL-rundown dashboards.
    if (method === "GET" && pathname === "/api/pco/plan-items") {
      try {
        json(res, await stageController.listCurrentPlanItems());
      } catch (err) {
        pcoReadFailed(res, "plan items", err);
      }
      return;
    }

    // The pre-service checklist, read from the plan's notes.
    if (method === "GET" && pathname === "/api/pco/checklist") {
      try {
        json(res, await stageController.listPlanChecklist());
      } catch (err) {
        pcoReadFailed(res, "checklist", err);
      }
      return;
    }

    // The categories and teams this service type offers, for the settings picker.
    if (method === "GET" && pathname === "/api/pco/checklist-sources") {
      try {
        json(res, await stageController.listChecklistSources());
      } catch (err) {
        pcoReadFailed(res, "checklist sources", err);
      }
      return;
    }

    // POST /api/pco/checklist/tick — { key, done }
    // Awaited before the response: a tick that looked saved and was not is how
    // somebody skips a job on Sunday believing it was done.
    if (method === "POST" && pathname === "/api/pco/checklist/tick") {
      const body = await readJsonObject(req);
      if (typeof body.key !== "string" || typeof body.done !== "boolean") {
        error(res, "body.key (string) and body.done (boolean) required");
        return;
      }
      try {
        json(res, await stageController.setChecklistTick(body.key, body.done));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }

    // POST /api/pco/checklist/clear — start this week's list over.
    if (method === "POST" && pathname === "/api/pco/checklist/clear") {
      try {
        json(res, await stageController.clearChecklistTicks());
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }

}
