// servicecue-routes.ts — ServiceCue
//
// ServiceCue: the rundown pages and their layouts, which every service type shares.
//
// Extracted verbatim from remote-server.ts's route chain; a bare `return` still
// means "handled, stop" (see RouteCtx). Ordering within this module is preserved.

import { type RouteCtx, json, error, pcoReadFailed, readJsonObject } from "./context.js";
import type { PatchFile, ServiceCueLayout, Slot } from "../../types/stage.js";
import type { CategoryRole } from "../../types/servicecue-roles.js";
import { SlotsNotFoundError, stageController } from "../stage-controller.js";
import { PatchLinksNotUpdated, patchStore } from "../patch-store.js";
import { patchShapeProblem } from "../patch-shape.js";
import { parseXlsx } from "../patch-xlsx.js";
import { exportFilename, exportRows } from "../patch-export.js";
import { attachmentDisposition } from "../export-filename.js";
import { toCsv } from "../patch-export-csv.js";
import { toXlsx } from "../patch-export-xlsx.js";
import { servicecuePublisher } from "../servicecue-publisher-instance.js";
import { LayoutNameRefused } from "../servicecue-slug.js";
import { layoutsRefusal } from "../servicecue-layout-shape.js";
import { serviceTypeIdsRefusal } from "../servicecue-config-store.js";
import { RolesRefused } from "../servicecue-roles-store.js";
import { scrub, scrubCause } from "../scrub.js";
import { errorMessage } from "../errors.js";
import { slotsBodyProblem } from "../slots-target-body.js";

export async function serviceCueRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, url, method } = c;
    // ── ServiceCue ───────────────────────────────────────────────────────────────
    if (method === "GET" && pathname === "/api/servicecue/layouts") {
      json(res, await stageController.listServiceCueLayouts());
      return;
    }

    if (method === "POST" && pathname === "/api/servicecue/layouts") {
      const body = await readJsonObject(req);
      // A known field of the wrong type or size is refused; one a layout does not have is
      // dropped by the save, and said (withKnownFields).
      const refusal = layoutsRefusal(body.layouts);
      if (refusal) {
        console.warn(`[servicecue] refused a layout save: ${scrub(refusal)}`);
        error(res, refusal);
        return;
      }
      try {
        json(res, await stageController.saveServiceCueLayouts(body.layouts as ServiceCueLayout[]));
      } catch (err) {
        if (!(err instanceof LayoutNameRefused)) throw err;
        error(res, err.message); // a name the save may not use: the editor shows why
        return;
      }
      servicecuePublisher.nudge(); // the public page follows an edit within a second or so
      return;
    }

    if (method === "GET" && pathname === "/api/servicecue/config") {
      json(res, await stageController.getServiceCueConfig());
      return;
    }

    if (method === "POST" && pathname === "/api/servicecue/config") {
      const body = await readJsonObject(req);
      // Only serviceTypeIds is read: any other field of the body is not stored, and is said.
      const extra = Object.keys(body).filter((k) => k !== "serviceTypeIds");
      if (extra.length) {
        console.warn(`[servicecue] a landing page save ignored fields the settings do not have: ${scrub(extra.slice(0, 10).map((k) => k.slice(0, 40)).join(", "))}`);
      }
      const refusal = serviceTypeIdsRefusal(body.serviceTypeIds);
      if (refusal) {
        console.warn(`[servicecue] refused a landing page save: ${scrub(refusal)}`);
        error(res, refusal);
        return;
      }
      json(res, await stageController.setServiceCueConfig(body.serviceTypeIds as string[]));
      servicecuePublisher.nudge();
      return;
    }

    // Download one sheet as a file. Registered BEFORE "/api/patch" so the more
    // specific path wins; a plain navigation hits this, so the browser handles the
    // download and honours the Content-Disposition filename.
    if (method === "GET" && pathname === "/api/patch/export") {
      const sheetId = url.searchParams.get("sheetId") ?? "";
      const variantId = url.searchParams.get("variantId") || null;
      const format = url.searchParams.get("format") ?? "csv";
      const includeUnused = url.searchParams.get("includeUnused") === "1";

      const file = await patchStore.load();
      const sheet = file.sheets.find((s) => s.id === sheetId);
      // 400 naming what was not found, not a 500: the request was well-formed, it
      // just referenced something that is gone.
      if (!sheet) {
        error(res, `No patch sheet with id "${sheetId}"`);
        return;
      }
      const variant = variantId ? sheet.variants.find((v) => v.id === variantId) : null;
      if (variantId && !variant) {
        error(res, `No variant with id "${variantId}" on sheet "${sheet.name}"`);
        return;
      }
      if (format !== "csv" && format !== "xlsx") {
        error(res, `Unsupported export format "${format}"`);
        return;
      }

      // "This week" is a resolution, not a variant: default -> standing variant
      // -> per-plan variant -> that plan's tweaks. Without planId the tab had
      // nothing to send and silently exported the default patch.
      const planId = url.searchParams.get("planId") || null;
      const serviceTypeId = url.searchParams.get("serviceTypeId") || null;
      const plan = planId ? { planId, serviceTypeId } : undefined;

      const rows = exportRows(sheet, variantId, { includeUnused, plan });
      // Name it for what it is. A week export merges tweaks that belong to one
      // plan, so labelling it with the underlying variant would put a file on
      // the rack claiming to be the standing patch.
      const label = plan ? "this-week" : (variant?.name ?? null);
      const filename = exportFilename(sheet.name, label, format);
      if (format === "xlsx") {
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": attachmentDisposition(filename),
        });
        res.end(await toXlsx(rows));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": attachmentDisposition(filename),
      });
      res.end(toCsv(rows));
      return;
    }

    // Stage patch sheet — full file (devices + default endpoints + variants +
    // assignments). Editor GETs on mount then listens for the change broadcast.
    if (method === "GET" && pathname === "/api/patch") {
      json(res, await patchStore.load());
      return;
    }

    if (method === "POST" && pathname === "/api/patch") {
      const body = await readJsonObject(req);
      const file = body.file as PatchFile | undefined;
      // A sheet whose variants, overrides or assignments are not the shape every reader takes is
      // refused whole and said: the editor never writes one (patch-shape.ts).
      const problem = patchShapeProblem(file);
      if (problem) {
        console.warn(`[patch] save refused: ${scrub(problem)}`);
        error(res, problem);
        return;
      }
      // patchStore.save broadcasts patch:updated, for the editor, /patch and stage plots.
      try {
        json(res, await patchStore.save(file!));
      } catch (err) {
        if (!(err instanceof PatchLinksNotUpdated)) throw err;
        // Saved and announced: 500 with a code, so the page can tell it from a save that did not happen.
        error(res, err.message, 500, "plot-links-not-updated");
      }
      return;
    }

    // Parse an uploaded .xlsx (base64) → { headers, rows } for the patch importer.
    if (method === "POST" && pathname === "/api/patch/parse-xlsx") {
      const body = await readJsonObject(req);
      const b64 = typeof body.xlsx === "string" ? body.xlsx : "";
      if (!b64) {
        error(res, "body.xlsx (base64) required");
        return;
      }
      try {
        json(res, await parseXlsx(b64));
      } catch (err) {
        // Still the caller's 400 (the cause is nearly always the file), but said, so a fault in the reader can be told from a bad file.
        console.warn(`[patch] .xlsx import failed: ${scrubCause(errorMessage(err))}`);
        error(res, "Couldn't parse that .xlsx file");
      }
      return;
    }

    if (method === "GET" && pathname === "/api/servicecue/roles") {
      json(res, await stageController.listServiceCueRoles());
      return;
    }

    if (method === "POST" && pathname === "/api/servicecue/roles") {
      const body = await readJsonObject(req);
      // The shape is refused here, before the save: the rest of rolesRefusal reads the
      // stored roles, so it runs inside the save, on the roles committed then.
      if (!Array.isArray(body.roles)) {
        console.warn("[servicecue] refused a roles save: body.roles (array) required");
        error(res, "body.roles (array) required");
        return;
      }
      let saved: CategoryRole[];
      try {
        saved = await stageController.saveServiceCueRoles(body.roles);
      } catch (err) {
        if (!(err instanceof RolesRefused)) throw err;
        console.warn(`[servicecue] refused a roles save: ${scrub(err.message)}`);
        error(res, err.message);
        return;
      }
      json(res, saved);
      servicecuePublisher.nudge();
      return;
    }

    // Adds a role for any category this service type defines that no role covers yet.
    // Only ever adds — never merges, never removes.
    if (method === "POST" && pathname === "/api/servicecue/roles/seed") {
      const body = await readJsonObject(req);
      const serviceTypeId = typeof body.serviceTypeId === "string" ? body.serviceTypeId : "";
      if (!serviceTypeId) {
        error(res, "body.serviceTypeId (string) required");
        return;
      }
      let cats: string[];
      try {
        cats = await stageController.listServiceCueNoteCategories(serviceTypeId);
      } catch (err) {
        // The same failure as the note categories below, so the same answer: 502, or
        // 400 for an id Planning Center was never asked about, not the generic 500.
        // Only this read: a failed save is this app's, and stays a 500.
        pcoReadFailed(res, "roles seed", err);
        return;
      }
      json(res, await stageController.seedServiceCueRoles(serviceTypeId, cats));
      servicecuePublisher.nudge();
      return;
    }

    if (method === "GET" && pathname === "/api/servicecue/note-categories") {
      const serviceTypeId = url.searchParams.get("serviceTypeId");
      if (!serviceTypeId) {
        error(res, "serviceTypeId query param required");
        return;
      }
      try {
        json(res, await stageController.listServiceCueNoteCategories(serviceTypeId));
      } catch (err) {
      // 502, not 500: the request was well-formed, so reaching Planning Center
      // is the only way this fails, and a 500 tells the operator this app broke
      // when the upstream is down. The calendar routes make the same argument
      // the other way round: a 400 would blame the caller. Without a try this
      // reached the dispatcher's generic arm, which is 500 by design because a
      // status is opt-in.
        pcoReadFailed(res, "note categories", err);
      }
      return;
    }

    if (method === "GET" && pathname === "/api/servicecue/rundown") {
      const serviceTypeId = url.searchParams.get("serviceTypeId");
      if (!serviceTypeId) {
        error(res, "serviceTypeId query param required");
        return;
      }
      const planId = url.searchParams.get("planId");
      try {
        json(res, await stageController.getServiceCueRundown(serviceTypeId, planId));
      } catch (err) {
        pcoReadFailed(res, "ServiceCue rundown", err);
      }
      return;
    }

    if (method === "POST" && pathname === "/api/service-type") {
      const body = await readJsonObject(req);
      if (typeof body.id !== "string") {
        error(res, "body.id (string) required");
        return;
      }
      const state = await stageController.setServiceType(body.id);
      json(res, state);
      return;
    }

    if (method === "POST" && pathname === "/api/plan") {
      const body = await readJsonObject(req);
      if (typeof body.id !== "string") {
        error(res, "body.id (string) required");
        return;
      }
      const state = await stageController.setPlan(body.id);
      json(res, state);
      return;
    }

    if (method === "POST" && pathname === "/api/plan/next") {
      const state = await stageController.selectNextPlan();
      json(res, state);
      return;
    }

    if (method === "POST" && pathname === "/api/plan/mode") {
      const body = await readJsonObject(req);
      if (body.mode !== "auto" && body.mode !== "manual") {
        error(res, 'body.mode must be "auto" or "manual"');
        return;
      }
      const state = await stageController.setPlanMode(body.mode as "auto" | "manual");
      json(res, state);
      return;
    }

    if (method === "POST" && pathname === "/api/refresh") {
      const state = await stageController.refresh();
      json(res, state);
      return;
    }

    // PCO Services Live timer controls (next / previous item).
    if (method === "POST" && (pathname === "/api/live/next" || pathname === "/api/live/previous")) {
      const direction = pathname.endsWith("/next") ? "next" : "previous";
      await stageController.controlLive(direction);
      json(res, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/api/slots") {
      const body = await readJsonObject(req);
      const slotsProblem = slotsBodyProblem(body.slots);
      if (slotsProblem) {
        error(res, slotsProblem);
        return;
      }
      // Optional displayId — defaults to primary display if omitted.
      const displayId = typeof body.displayId === "string" ? body.displayId : "";
      try {
        json(res, await stageController.setSlots(displayId, body.slots as Slot[]));
      } catch (err) {
        // The legacy target resolver falls back to "already a view id, or an id
        // we do not know", so an unknown displayId used to write a board nothing
        // would ever read and answer 200. It is a 404 now; anything else here is
        // a real fault and goes up to the dispatcher as a 500.
        if (!(err instanceof SlotsNotFoundError)) throw err;
        error(res, err.message, err.status);
      }
      return;
    }

}
