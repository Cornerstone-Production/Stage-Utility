// system-routes.ts — Self-update + config snapshots
//
// In-app updates (check/apply/track/restart) and full config backup/restore.
//
// Extracted verbatim from remote-server.ts's route chain; a bare `return` still
// means "handled, stop" (see RouteCtx). Ordering within this module is preserved.

import { scrub } from "../scrub.js";
import { isLine, isNameList, MAX_PATH_LENGTH } from "../../types/is-record.js";
import { type RouteCtx, json, error, readBody, readBodyOrEmpty, readJsonObject, MAX_CONFIG_BODY_BYTES, replyFailure } from "./context.js";
import { stageController } from "../stage-controller.js";
import { updater } from "../updater.js";
import { updateNoticesStore } from "../update-notices-store.js";
import { dismissJustUpdated, runningReleaseNotes } from "../update/running-notes.js";
import { exitForRestart, type RelaunchPrep } from "../update/relaunch.js";
import { backupScheduler } from "../backup-scheduler.js";
import { configSnapshot } from "../config-snapshot.js";
import { refuseUnansweredHost } from "./host-name-routes.js";
import { restartLock } from "../service-activity.js";
import { zonedDateKey } from "../app-timezone.js";
import { isUpdateMode, type UpdateMode } from "../../types/state.js";

/**
 * The update lock, enforced on a request that restarts the server: true when it may
 * go ahead. While a service is under way, a request without `override: true` is
 * answered 409 `locked` with the reasons; one with it goes ahead, and that is said on
 * `[updater]`, naming what it went ahead of.
 */
function lockAllows(c: RouteCtx, body: Record<string, unknown>, action: string): boolean {
  const lock = restartLock();
  if (!lock.active) return true;
  if (body.override !== true) {
    json(c.res, { error: "locked", locked: true, reasons: lock.reasons }, 409);
    return false;
  }
  console.warn(`[updater] ${scrub(action)} went ahead while a service is under way (${scrub(lock.reasons.join(", "))}): the update lock was overridden, as asked`);
  return true;
}

/** Exit shortly, so the service manager restarts us. On launchd the exit alone
 *  is not enough — it parks KeepAlive respawns ("pended nondemand spawn =
 *  inefficient") — so a detached kickstart rides along. A config restore once
 *  left a Homebrew box dark exactly this way.
 *
 *  Called BEFORE the reply is written, and the reply carries what it found: the
 *  exit is a second and a fifth of a second away, so the operator can still be
 *  told that this server could not arrange its own relaunch. */
function scheduleRestart(): RelaunchPrep {
  return exitForRestart(1200);
}

/** The body of a response to something that restarts the server. Shape is the
 *  one clients already read (`ok`, `applied`, `restarting`); `relaunchFailure`
 *  appears only when the server could not arrange to come back. */
export function restartResponse(
  applied: unknown,
  relaunch: RelaunchPrep,
): { ok: true; applied: unknown; restarting: true; relaunchFailure?: string } {
  return {
    ok: true,
    applied,
    restarting: true,
    ...(relaunch.failure ? { relaunchFailure: relaunch.failure } : {}),
  };
}

/** Dated in the app's zone, not the server's clock — see view-routes.exportFilename. */
export function configExportFilename(at: number): string {
  return `stage-utility-config-${zonedDateKey(at)}.json`;
}

/** How many plan-note categories or teams the checklist may name, and how long each name may be. */
export const MAX_CHECKLIST_NAMES = 200;
export const MAX_CHECKLIST_NAME_LENGTH = 100;

export async function systemRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method } = c;
    // ── In-app self-update ────────────────────────────────────────────────
    if (method === "GET" && pathname === "/api/update/status") {
      json(res, updater.getStatus());
      return;
    }
    // What the operator has not yet been shown about the version now running.
    if (method === "GET" && pathname === "/api/update/notices") {
      json(res, { justUpdated: (await updateNoticesStore.load()).justUpdated });
      return;
    }

    // Dismissed. Nothing else clears it — not a reload, not navigating away, not
    // What's new — so a notice survives until somebody has actually seen it.
    // The notes stay behind for What's new; only the acknowledgement goes.
    if (method === "POST" && pathname === "/api/update/notices/dismiss") {
      await dismissJustUpdated();
      json(res, { ok: true });
      return;
    }

    // What's new: the running release's notes, read-only. Fetched from GitHub
    // only when nothing is kept, and only because somebody pressed the button.
    // A failure is a 200 with ok:false, not an error status: the dialog has an
    // answer to draw for it, and the line saying why is already in the log.
    if (method === "GET" && pathname === "/api/update/release-notes") {
      json(res, await runningReleaseNotes());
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
      if (typeof body.branch !== "string") {
        error(res, "body.branch (string) required");
        return;
      }
      if (!lockAllows(c, body, "Switching track")) return;
      try {
        json(res, await updater.switchTrack(body.branch));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }
    if (method === "POST" && pathname === "/api/update/restart") {
      // A restart interrupts displays as an update does: the same lock, enforced here as well as in the dialog.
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
      const partial: { mode?: UpdateMode; enabled?: boolean; dayOfWeek?: number | null; hour?: number } = {};
      if (isUpdateMode(body.mode)) partial.mode = body.mode;
      if (typeof body.enabled === "boolean") partial.enabled = body.enabled;
      if (body.dayOfWeek === null || typeof body.dayOfWeek === "number") partial.dayOfWeek = body.dayOfWeek;
      if (typeof body.hour === "number") partial.hour = body.hour;
      const state = await stageController.setAutoUpdate(partial);
      json(res, state);
      return;
    }
    if (method === "POST" && pathname === "/api/reconnect-schedule") {
      const body = await readJsonObject(req);
      const partial: Record<string, unknown> = {};
      if (typeof body.enabled === "boolean") partial.enabled = body.enabled;
      for (const k of ["leadMin", "tailMin", "dormantMin"]) {
        if (typeof body[k] === "number") partial[k] = body[k];
      }
      json(res, await stageController.setReconnectSchedule(partial));
      return;
    }
    if (method === "POST" && pathname === "/api/taper-window") {
      const body = await readJsonObject(req);
      const partial: Record<string, unknown> = {};
      for (const k of ["preMin", "postMin"]) {
        if (typeof body[k] === "number") partial[k] = body[k];
      }
      json(res, await stageController.setTaperWindow(partial));
      return;
    }

    // Which plan notes feed the pre-service checklist. Names, not ids — see
    // stageController.setChecklistSources. Each list is optional; an omitted one is
    // kept. Bounded: the lists ride every state broadcast and every backup.
    if (method === "POST" && pathname === "/api/checklist-sources") {
      const body = await readJsonObject(req);
      for (const key of ["categories", "teams"] as const) {
        if (body[key] !== undefined && !isNameList(body[key], MAX_CHECKLIST_NAMES, MAX_CHECKLIST_NAME_LENGTH)) {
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

    // ── Config snapshot (backup / restore) ──────────────────────────────────
    // Download the full config (secrets excluded) as a .json file.
    if (method === "GET" && pathname === "/api/config/export") {
      const bundle = await configSnapshot.build();
      const fname = configExportFilename(Date.now());
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename="${fname}"`,
      });
      res.end(JSON.stringify(bundle, null, 2));
      return;
    }
    // Restore an uploaded config bundle, then restart to apply.
    if (method === "POST" && pathname === "/api/config/import") {
      // A bundle restores host-names.json and the Public address, both answered names.
      if (refuseUnansweredHost(req, res)) return;
      // A snapshot carries every config file and every uploaded image, base64'd,
      // so the ordinary JSON ceiling would refuse a bundle this app exported.
      const body = await readBody(req, MAX_CONFIG_BODY_BYTES) as Record<string, unknown> | null;
      // `in` throws on a JSON null or a string: that was a 500 for a request that is
      // simply wrong. The route takes an object, the bundle itself or {bundle}.
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        error(res, "Expected a config snapshot, or {bundle}, as a JSON object.");
        return;
      }
      const wrapped = "bundle" in body;
      const bundle = wrapped ? body.bundle : body;
      // Read only from the wrapper, and only a literal true. A bare bundle is a
      // config file, and a config file cannot choose to take its own server id.
      const replacesOriginal = wrapped && body.replacesOriginal === true;
      // A restore restarts the server, so it takes the update lock; `override` too is read only from the wrapper.
      if (!lockAllows(c, wrapped ? body : {}, "Restoring a config backup")) return;
      try {
        const applied = await configSnapshot.apply(bundle, { replacesOriginal });
        json(res, restartResponse(applied, scheduleRestart()));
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
      const body = await readJsonObject(req);
      const partial: Record<string, unknown> = {};
      if (typeof body.enabled === "boolean") partial.enabled = body.enabled;
      if (typeof body.includeArchive === "boolean") partial.includeArchive = body.includeArchive;
      if (typeof body.destination === "string") {
        // A path: it reaches the file system and the [backup] log line.
        if (!isLine(body.destination, MAX_PATH_LENGTH)) {
          error(res, `body.destination must be a path of at most ${MAX_PATH_LENGTH} characters, with no control characters`);
          return;
        }
        partial.destination = body.destination;
      }
      for (const k of ["intervalDays", "keep"]) if (typeof body[k] === "number") partial[k] = body[k];
      json(res, await backupScheduler.setSchedule(partial));
      return;
    }
    // Run one immediately — also how the operator proves the destination works.
    if (method === "POST" && pathname === "/api/backup/run") {
      json(res, await backupScheduler.runNow());
      return;
    }

    // List saved snapshots.
    if (method === "GET" && pathname === "/api/config/snapshots") {
      json(res, await configSnapshot.list());
      return;
    }
    // Save the current config as a named snapshot.
    if (method === "POST" && pathname === "/api/config/snapshots") {
      const body = await readJsonObject(req);
      const name = typeof body.name === "string" ? body.name : "";
      json(res, await configSnapshot.save(name), 201);
      return;
    }
    // Recall a saved snapshot (apply + restart).
    const snapRecallMatch = pathname.match(/^\/api\/config\/snapshots\/([^/]+)\/recall$/);
    if (method === "POST" && snapRecallMatch) {
      if (refuseUnansweredHost(req, res)) return;
      // No body, as before this option existed, is not a replacement.
      const body = await readBodyOrEmpty(req);
      if (!lockAllows(c, body, "Recalling a saved snapshot")) return;
      try {
        const applied = await configSnapshot.recall(snapRecallMatch[1], { replacesOriginal: body.replacesOriginal === true });
        json(res, restartResponse(applied, scheduleRestart()));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }
    // Delete a saved snapshot.
    const snapDeleteMatch = pathname.match(/^\/api\/config\/snapshots\/([^/]+)$/);
    if (method === "DELETE" && snapDeleteMatch) {
      await configSnapshot.delete(snapDeleteMatch[1]);
      json(res, { ok: true });
      return;
    }

}
