// system-routes.ts — in-app updates and config backup/restore.

import { scrub } from "../scrub.js";
import { isNameList, MAX_PATH_LENGTH, storedOr } from "../../types/is-record.js";
import { optionalOneLine } from "../field-rules.js";
import { type RouteCtx, json, error, readBodyOrEmpty, readJsonObject, readObjectBody, MAX_CONFIG_BODY_BYTES, replyFailure, typedFields, requiredField } from "./context.js";
import { stageController } from "../stage-controller.js";
import { updater } from "../updater.js";
import { dismissJustUpdated, pendingJustUpdated, runningReleaseNotes } from "../update/running-notes.js";
import { exitForRestart, type RelaunchPrep } from "../update/relaunch.js";
import { backupScheduler } from "../backup-scheduler.js";
import { configSnapshot, MAX_SNAPSHOTS, type RestoreOptions } from "../config-snapshot.js";
import type { ClearedCredential } from "../restore-credentials.js";
import { refuseUnansweredHost } from "./host-name-routes.js";
import { openRecorders, restartLock, sayRecordOpen } from "../service-activity.js";
import { attachmentDisposition, datedExportFilename } from "../export-filename.js";
import { isUpdateMode } from "../../types/state.js";
import { isBackupDestination, MAX_CHECKLIST_NAME_LENGTH, MAX_CHECKLIST_NAMES } from "../settings-rules.js";

/** The update lock: 409 `locked` while a service is under way (or its state is not
 *  known) unless `override: true`. A refusal and an override are each logged, once. True when the lock lets
 *  it through: the route may still refuse its own input after, so what is logged says "let through". */
function lockAllows(c: RouteCtx, body: Record<string, unknown>, action: string): boolean {
  const lock = restartLock();
  if (!lock.active) {
    sayRecordOpen(action);
    return true;
  }
  if (body.override !== true) {
    console.warn(`[updater] ${scrub(action)} refused while a service is under way (${scrub(lock.reasons.join(", "))}): the update lock holds it; answered 409 with the reasons`);
    json(c.res, { error: "locked", locked: true, reasons: lock.reasons }, 409);
    return false;
  }
  const records = openRecorders();
  const open = records.length > 0 ? `; record open: ${records.join(", ")}` : "";
  console.warn(`[updater] ${scrub(action)} let through while a service is under way (${scrub(lock.reasons.join(", "))}): the update lock was overridden, as asked${scrub(open)}`);
  return true;
}

/** What a landed restore tells the operator, filled by configSnapshot.apply (RestoreOptions). */
type RestoreReport = Required<Pick<RestoreOptions, "leftOut" | "kept" | "credentialsCleared">>;
const restoreReport = (): RestoreReport => ({ leftOut: [], kept: [], credentialsCleared: [] });

export function restartResponse(
  applied: unknown,
  relaunch: RelaunchPrep,
  { leftOut = [], kept = [], credentialsCleared = [] }: Partial<RestoreReport> = {},
): { ok: true; applied: unknown; restarting: true; relaunchFailure?: string; leftOut?: string[]; kept?: string[]; credentialsCleared?: ClearedCredential[] } {
  return {
    ok: true,
    applied,
    restarting: true,
    ...(relaunch.failure ? { relaunchFailure: relaunch.failure } : {}),
    // What a restore left out whole, a sentence per store (RestoreOptions.leftOut).
    ...(leftOut.length > 0 ? { leftOut: [...leftOut] } : {}),
    // What it restored as it is that nothing reads, a sentence per store (RestoreOptions.kept).
    ...(kept.length > 0 ? { kept: [...kept] } : {}),
    // The stored credentials it cleared that the operator can enter again: a name and why, never a value.
    ...(credentialsCleared.length > 0 ? { credentialsCleared: credentialsCleared.map(({ name, reason }) => ({ name, reason })) } : {}),
  };
}

/** Longest name a saved config snapshot may have. */
export const MAX_SNAPSHOT_NAME_LENGTH = 100;

export async function systemRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method } = c;
    if (method === "GET" && pathname === "/api/update/status") {
      json(res, updater.getStatus());
      return;
    }
    if (method === "GET" && pathname === "/api/update/notices") {
      json(res, { justUpdated: await pendingJustUpdated() });
      return;
    }

    // Only an explicit dismiss clears it; the notes stay for What's new.
    if (method === "POST" && pathname === "/api/update/notices/dismiss") {
      await dismissJustUpdated();
      json(res, { ok: true });
      return;
    }

    // A failure is 200 ok:false: the dialog draws it, and the log has why.
    if (method === "GET" && pathname === "/api/update/release-notes") {
      json(res, await runningReleaseNotes());
      return;
    }

    // Hides the failed-update notice only: the release stays offered, and the schedule still does not retry it.
    if (method === "POST" && pathname === "/api/update/failed/dismiss") {
      json(res, await updater.dismissFailedUpdate());
      return;
    }

    if (method === "POST" && pathname === "/api/update/check") {
      json(res, await updater.checkForUpdate());
      return;
    }
    if (method === "GET" && pathname === "/api/update/lock") {
      json(res, restartLock());
      return;
    }
    // Asked by an update script just before it restarts the server, however long
    // after it started: a script that resumes hours late must not restart into a
    // live service. Held, the script leaves the new build installed with a
    // restart pending, as auto-install does.
    if (method === "GET" && pathname === "/api/update/may-restart") {
      const lock = restartLock();
      if (lock.active) {
        console.warn(
          `[updater] an update script asked to restart the server while a service is under way (${scrub(lock.reasons.join(", "))}); held: the new build is installed and waits for a restart`,
        );
      } else sayRecordOpen("An update script's restart");
      json(res, { mayRestart: !lock.active, reasons: lock.reasons });
      return;
    }
    // The update script, on this machine, asking the server to stop for its
    // restart so the way out runs (exit-for-update.ts says who may, and checks
    // the restart lock itself: a held one is a 409 the script leaves pending).
    if (method === "POST" && pathname === "/api/update/exit-for-update") {
      const answer = updater.exitForUpdate(req, restartLock());
      json(res, answer.body, answer.status);
      return;
    }
    if (method === "POST" && pathname === "/api/update/apply") {
      const body = await readBodyOrEmpty(req);
      if (!lockAllows(c, body, "Update now")) return;
      try {
        json(res, await updater.applyUpdate());
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }
    if (method === "POST" && pathname === "/api/update/track") {
      const body = await readJsonObject(req);
      const branch = requiredField(body, "branch", "string");
      if (!lockAllows(c, body, "Switching track")) return;
      try {
        json(res, await updater.switchTrack(branch));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }
    if (method === "POST" && pathname === "/api/update/restart") {
      if (!lockAllows(c, await readBodyOrEmpty(req), "Restart")) return;
      try {
        json(res, updater.restart());
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }
    if (method === "POST" && pathname === "/api/update/auto") {
      const body = await readJsonObject(req);
      if (body.mode !== undefined && !isUpdateMode(body.mode)) {
        error(res, 'body.mode must be "manual", "auto-install" or "auto-full"');
        return;
      }
      const fields = typedFields(res, body, { dayOfWeek: "number|null", hour: "number" });
      if (!fields) return;
      json(res, await stageController.setAutoUpdate({ ...fields, ...(body.mode !== undefined ? { mode: body.mode } : {}) }));
      return;
    }
    if (method === "POST" && pathname === "/api/reconnect-schedule") {
      const fields = typedFields(res, await readJsonObject(req), { enabled: "boolean", leadMin: "number", tailMin: "number", dormantMin: "number" });
      if (!fields) return;
      json(res, await stageController.setReconnectSchedule(fields));
      return;
    }
    if (method === "POST" && pathname === "/api/taper-window") {
      const fields = typedFields(res, await readJsonObject(req), { preMin: "number", postMin: "number" });
      if (!fields) return;
      json(res, await stageController.setTaperWindow(fields));
      return;
    }

    // Names, not ids. Each list is optional; an omitted one is kept.
    if (method === "POST" && pathname === "/api/checklist-sources") {
      const body = await readJsonObject(req);
      for (const key of ["categories", "teams"] as const) {
        const stored = key === "categories" ? stageController.getState().checklistNoteCategories : stageController.getState().checklistNoteTeams;
        if (body[key] !== undefined && !isNameList(body[key], MAX_CHECKLIST_NAMES, MAX_CHECKLIST_NAME_LENGTH, stored)) {
          error(res, `body.${key} must be at most ${MAX_CHECKLIST_NAMES} names of up to ${MAX_CHECKLIST_NAME_LENGTH} characters, one line each`);
          return;
        }
      }
      if (body.categories === undefined && body.teams === undefined) {
        error(res, "body.categories or body.teams (string[]) required");
        return;
      }
      json(res, await stageController.setChecklistSources({
        categories: body.categories as string[] | undefined,
        teams: body.teams as string[] | undefined,
      }));
      return;
    }

    if (method === "POST" && pathname === "/api/timezone") {
      const body = await readJsonObject(req);
      // Only an explicit null follows the host clock: on a UTC server that moves every schedule.
      if (body.timezone !== null && typeof body.timezone !== "string") {
        error(res, "body.timezone must be an IANA zone name, or null to follow the server clock");
        return;
      }
      try {
        json(res, await stageController.setTimezone(body.timezone));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }

    if (method === "POST" && pathname === "/api/hour-cycle") {
      const body = await readJsonObject(req);
      try {
        json(res, await stageController.setHourCycle(body.hourCycle as "12h" | "24h"));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }

    if (method === "GET" && pathname === "/api/config/export") {
      const bundle = await configSnapshot.build();
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Disposition": attachmentDisposition(datedExportFilename("stage-utility-config", "", new Date())),
      });
      res.end(JSON.stringify(bundle, null, 2));
      return;
    }
    if (method === "POST" && pathname === "/api/config/import") {
      // A bundle restores host-names.json and the Public address, both answered names.
      if (refuseUnansweredHost(req, res)) return;
      // The config ceiling: a snapshot embeds every stored image.
      const body = await readObjectBody(req, res, MAX_CONFIG_BODY_BYTES);
      if (!body) return;
      const wrapped = "bundle" in body;
      const bundle = wrapped ? body.bundle : body;
      // Only the wrapper may claim the original's server id.
      const replacesOriginal = wrapped && body.replacesOriginal === true;
      // A restore restarts the server, so it takes the update lock; `override` too is read only from the wrapper.
      if (!lockAllows(c, wrapped ? body : {}, "Restoring a config backup")) return;
      try {
        const report = restoreReport();
        const applied = await configSnapshot.apply(bundle, { replacesOriginal, ...report });
        // Before the reply, so relaunchFailure reaches the operator. launchd parks a bare
        // exit, so exitForRestart kicks the service back itself.
        json(res, restartResponse(applied, exitForRestart(1200), report));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }
    // ── Automatic backups ───────────────────────────────────────────────────
    if (method === "GET" && pathname === "/api/backup/schedule") {
      json(res, await backupScheduler.getSchedule());
      return;
    }
    if (method === "POST" && pathname === "/api/backup/schedule") {
      const fields = typedFields(res, await readJsonObject(req), {
        enabled: "boolean", includeArchive: "boolean", destination: "string", intervalDays: "number", keep: "number",
      });
      if (!fields) return;
      // A path: it reaches the file system and the [backup] log line.
      // Only a changed one: a destination saved before the rule still saves back.
      if (fields.destination !== undefined && !storedOr(fields.destination, (await backupScheduler.getSchedule()).destination, isBackupDestination)) {
        error(res, `body.destination must be blank or an absolute path of at most ${MAX_PATH_LENGTH} characters, with no control characters`);
        return;
      }
      json(res, await backupScheduler.setSchedule(fields));
      return;
    }
    if (method === "POST" && pathname === "/api/backup/run") {
      json(res, await backupScheduler.runNow());
      return;
    }

    if (method === "GET" && pathname === "/api/config/snapshots") {
      json(res, await configSnapshot.list());
      return;
    }
    if (method === "POST" && pathname === "/api/config/snapshots") {
      const body = await readJsonObject(req);
      const saved = await configSnapshot.save(optionalOneLine(body.name, "body.name", MAX_SNAPSHOT_NAME_LENGTH) ?? "");
      if (saved) json(res, saved, 201);
      else error(res, `This server keeps at most ${MAX_SNAPSHOTS} saved snapshots; delete one first.`, 409);
      return;
    }
    const snapRecallMatch = pathname.match(/^\/api\/config\/snapshots\/([^/]+)\/recall$/);
    if (method === "POST" && snapRecallMatch) {
      if (refuseUnansweredHost(req, res)) return;
      const body = await readBodyOrEmpty(req);
      if (!lockAllows(c, body, "Recalling a saved snapshot")) return;
      try {
        const report = restoreReport();
        const applied = await configSnapshot.recall(snapRecallMatch[1], { replacesOriginal: body.replacesOriginal === true, ...report });
        json(res, restartResponse(applied, exitForRestart(1200), report));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }
    const snapDeleteMatch = pathname.match(/^\/api\/config\/snapshots\/([^/]+)$/);
    if (method === "DELETE" && snapDeleteMatch) {
      if (await configSnapshot.delete(snapDeleteMatch[1])) json(res, { ok: true });
      else error(res, "No such snapshot", 404);
      return;
    }

}
