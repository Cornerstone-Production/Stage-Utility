// view-routes.ts — Displays, views, layouts, outputs

import { buildSelectionBundle, buildViewBundle } from "../view-export.js";
import { applyViewBundle, type ImportOptions } from "../view-import.js";
import {
  listLayoutTemplates,
  saveLayoutTemplate,
  updateLayoutTemplate,
  deleteLayoutTemplate,
  listLayoutGroups,
  saveLayoutGroup,
  deleteLayoutGroup,
} from "../layout-library.js";
import { NOTES_CONTENT_ERROR, readNotes } from "../../types/notes.js";
import { errorMessage } from "../errors.js";
import { replyMessage, replyStatus } from "../reply-error.js";
import { scrub, scrubCause } from "../scrub.js";
import { Refused } from "../refused.js";
import { MAX_SERVICE_TYPE_ID, MAX_SERVICE_TYPE_IDS } from "../settings-rules.js";
import { isNameList, isOneLine, isRecord, isStringList, storedOr } from "../../types/is-record.js";
import type { BundleInclude, ViewBundle } from "../../types/view-bundle.js";
import { type RouteCtx, json, error, BodyTooLargeError, MAX_CONFIG_BODY_BYTES, readJsonObject, replyFailure, typedFields, requiredField } from "./context.js";
import { isLayoutBody, isLayoutObjectBody, isLayoutRev, isSlotsLayoutBody, LAYOUT_BODY_ERROR, MAX_NDI_SOURCE, nameProblem, VIEW_KIND_IDS, VIEW_SURFACES, type ViewSurface } from "../../types/views.js";
import { oneOf } from "../field-rules.js";
import type { ViewKind, LayoutDTO, Slot, ViewSlotsLayout, SlotsPreviewTarget, SlotsScope } from "../../types/stage.js";
import { readSlotsTarget, slotsBodyProblem, INVALID_TARGET, TARGET_ERROR } from "../slots-target-body.js";
import { LayoutConflictError, stageController, ViewScreensChangedError, ViewShownError, type OutputPatch } from "../stage-controller.js";
import { isSelectionList } from "../../types/calendar.js";
import { calendarBroadcaster } from "../calendar-broadcaster.js";
import { attachmentDisposition, datedExportFilename } from "../export-filename.js";
import { answerScreenWriteFailure, readCreateScreenBody, refuseMode } from "./screen-write.js";

const IDS_ERROR = "body.ids must be a list of ids, each one text";

/** `stage-utility-view-left-mic-display-2026-08-17.json`. */
export function exportFilename(name: string, now: Date): string {
  return datedExportFilename("stage-utility-view", name, now);
}

/** Answer an export as a download. */
function sendBundle(res: RouteCtx["res"], bundle: ViewBundle, filename: string): void {
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-disposition": attachmentDisposition(filename),
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(bundle, null, 2));
}

/** `?screens=a,b`: the ids it names, none when it is absent. */
const idList = (url: URL, key: string): string[] => (url.searchParams.get(key) ?? "").split(",").map((id) => id.trim()).filter((id) => id !== "");

/** An import's `include`: undefined when absent, and a refusal when it is not two lists. */
function readInclude(v: unknown): BundleInclude | undefined {
  if (v === undefined) return undefined;
  if (!isRecord(v) || !isStringList(v.screens) || !isStringList(v.views)) {
    throw new Refused("body.include must be an object whose screens and views are lists of ids");
  }
  return { screens: v.screens, views: v.views };
}

/** What a failed re-read of the imported views tells the operator, and the log. */
function reloadFailureNotice(err: unknown): string {
  console.warn(`[view-import] the running server could not re-read the views: ${scrub(replyMessage(err))}`);
  return `The running server did not pick the views up: ${replyMessage(err)} — restart it before editing them.`;
}

/** A create's optional `name`: undefined when absent, null having answered 400
 *  when it is not a name a save takes (nameProblem; blank takes the default). */
function optionalName(res: RouteCtx["res"], v: unknown): string | undefined | null {
  if (v === undefined) return undefined;
  const problem = nameProblem(v, "body.name", { blankOk: true });
  if (problem) error(res, problem);
  return problem ? null : (v as string);
}

export async function viewRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method, url } = c;
    if (method === "GET" && pathname === "/api/displays") {
      json(res, stageController.getDisplays());
      return;
    }


    // ── Views (content definitions) ───────────────────────────────────────
    if (method === "GET" && pathname === "/api/views") {
      json(res, stageController.getViews());
      return;
    }

    // POST /api/notes — { objectId, content }
    // What an operator typed into a notes/checklist object. Awaited before the
    // response, so a failed write is a failed request rather than a silent loss.
    if (method === "POST" && pathname === "/api/notes") {
      const body = await readJsonObject(req);
      const objectId = requiredField(body, "objectId", "string");
      // Held to what the page can draw: text that was not text once made the
      // notes object throw, and blanked the screen it was on.
      const notes = readNotes(body.content);
      if (notes.dropped.length > 0) {
        error(res, NOTES_CONTENT_ERROR);
        return;
      }
      try {
        json(res, await stageController.setNotes(objectId, notes.content));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }

    if (method === "POST" && pathname === "/api/views") {
      const body = await readJsonObject(req);
      const name = optionalName(res, body.name);
      if (name === null) return;
      // Absent takes the default; sent, it is held to the same rule an edit is.
      const kind = "kind" in body ? oneOf(body.kind, "body.kind", VIEW_KIND_IDS) : "slots";
      const surface = "surface" in body ? oneOf(body.surface, "body.surface", VIEW_SURFACES) : "display";
      const state = await stageController.createView(name ?? "", kind, surface);
      json(res, state, 201);
      return;
    }

    // POST /api/views/reorder — { ids: string[] }
    if (method === "POST" && pathname === "/api/views/reorder") {
      const body = await readJsonObject(req);
      if (!isStringList(body.ids)) {
        error(res, IDS_ERROR);
        return;
      }
      const state = await stageController.reorderViews(body.ids);
      json(res, state);
      return;
    }

    // Resolve the preview before matching /api/views/:id/slots.
    if (method === "POST" && pathname === "/api/views/resolve-slots") {
      const body = await readJsonObject(req);
      const slotsProblem = slotsBodyProblem(body.slots);
      if (slotsProblem) {
        error(res, slotsProblem);
        return;
      }
      // Reject a malformed target so the preview cannot use the wrong week.
      let target: SlotsPreviewTarget | undefined;
      if (body.target !== undefined && body.target !== null) {
        if (typeof body.target !== "object" || Array.isArray(body.target)) {
          error(res, "body.target must be an object");
          return;
        }
        const t = body.target as Record<string, unknown>;
        if (typeof t.serviceTypeId !== "string" || t.serviceTypeId === "") {
          error(res, "body.target.serviceTypeId must be a non-empty string");
          return;
        }
        // Only null selects the default board. An empty string is invalid.
        if (t.planId !== null && (typeof t.planId !== "string" || t.planId === "")) {
          error(res, "body.target.planId must be a non-empty string or null");
          return;
        }
        target = { serviceTypeId: t.serviceTypeId, planId: t.planId };
      }
      json(res, await stageController.resolveSlotsPreview(body.slots as Slot[], target));
      return;
    }

    const targetsMatch = pathname.match(/^\/api\/(views|layout-objects)\/([^/]+)\/slot-targets$/);
    if (method === "GET" && targetsMatch) {
      const scope: SlotsScope = targetsMatch[1] === "views" ? "view" : "object";
      const wantType = url.searchParams.get("serviceTypeId");
      const want = wantType
        ? { serviceTypeId: wantType, planId: url.searchParams.get("planId") }
        : undefined;
      json(res, await stageController.getSlotTargets(scope, decodeURIComponent(targetsMatch[2]), want));
      return;
    }

    // DELETE /api/views/:id/slots/override/:planId (and the layout-object form) —
    // "Revert to default". 404 when there was no override, so the client can tell
    // a revert that happened from one that had nothing to do.
    const overrideMatch = pathname.match(
      /^\/api\/(views|layout-objects)\/([^/]+)\/slots\/override\/([^/]+)$/,
    );
    if (method === "DELETE" && overrideMatch) {
      const scope: SlotsScope = overrideMatch[1] === "views" ? "view" : "object";
      json(res, await stageController.clearSlotsOverride(
        scope,
        decodeURIComponent(overrideMatch[2]),
        decodeURIComponent(overrideMatch[3]),
      ));
      return;
    }

    // POST /api/views/:id/slots/promote — { planId } — "Set as default": copy the
    // plan's board onto the service type's default and drop the override.
    const promoteMatch = pathname.match(/^\/api\/(views|layout-objects)\/([^/]+)\/slots\/promote$/);
    if (method === "POST" && promoteMatch) {
      const body = await readJsonObject(req);
      const planId = requiredField(body, "planId", "string");
      const scope: SlotsScope = promoteMatch[1] === "views" ? "view" : "object";
      json(res, await stageController.promoteSlotsOverride(
        scope,
        decodeURIComponent(promoteMatch[2]),
        planId,
      ));
      return;
    }

    // POST /api/views/:id/slots — { slots, target? }
    const viewSlotsMatch = pathname.match(/^\/api\/views\/([^/]+)\/slots$/);
    if (method === "POST" && viewSlotsMatch) {
      const body = await readJsonObject(req);
      const slotsProblem = slotsBodyProblem(body.slots);
      if (slotsProblem) {
        error(res, slotsProblem);
        return;
      }
      const target = readSlotsTarget(body.target);
      if (target === INVALID_TARGET) {
        error(res, TARGET_ERROR);
        return;
      }
      json(res, await stageController.setViewSlots(viewSlotsMatch[1], body.slots as Slot[], target));
      return;
    }

    // POST /api/layout-objects/:objectId/slots — { slots, target? } (inline grid)
    const objectSlotsMatch = pathname.match(/^\/api\/layout-objects\/([^/]+)\/slots$/);
    if (method === "POST" && objectSlotsMatch) {
      const body = await readJsonObject(req);
      const slotsProblem = slotsBodyProblem(body.slots);
      if (slotsProblem) {
        error(res, slotsProblem);
        return;
      }
      const target = readSlotsTarget(body.target);
      if (target === INVALID_TARGET) {
        error(res, TARGET_ERROR);
        return;
      }
      json(res, await stageController.setLayoutObjectSlots(objectSlotsMatch[1], body.slots as Slot[], target));
      return;
    }

    if (method === "POST" && pathname === "/api/views/import") {
      try {
        // An import wrapper is detected by its lack of `kind`.
        const body = await readJsonObject(req, MAX_CONFIG_BODY_BYTES);
        const wrapped = body?.kind === undefined && !!body?.bundle;
        const opts: ImportOptions = wrapped
          ? {
            ...(typeof body.serviceTypeId === "string" ? { serviceTypeId: body.serviceTypeId } : {}),
            ...(body.onClash === "keep" || body.onClash === "replace" ? { onClash: body.onClash } : {}),
            include: readInclude(body.include),
            ...(body.feeds === undefined ? {} : { feeds: requiredField(body, "feeds", "boolean") }),
          }
          : {};
        const report = await applyViewBundle(wrapped ? body.bundle : body, opts);

        // Reload before replying so the next edit cannot write back a stale list.
        await stageController.reloadViews().catch((reloadErr: unknown) => {
          report.skipped.push(reloadFailureNotice(reloadErr));
        });
        json(res, report);
      } catch (err) {
        const reloadFailure = await stageController.reloadViews().then(() => null, reloadFailureNotice);
        // Too large to read is a 413 from the server, not a bad bundle.
        if (err instanceof BodyTooLargeError) throw err;
        console.warn(`[view-import] refused: ${scrubCause(replyMessage(err))}`);
        error(res, [replyMessage(err), reloadFailure].filter(Boolean).join(" "), replyStatus(err, 400));
      }
      return;
    }

    // GET /api/views/:id/export — the whole view as one file.
    const viewExportMatch = pathname.match(/^\/api\/views\/([^/]+)\/export$/);
    if (method === "GET" && viewExportMatch) {
      try {
        const bundle = await buildViewBundle(decodeURIComponent(viewExportMatch[1]));
        sendBundle(res, bundle, exportFilename(bundle.views[0].name, new Date()));
      } catch (err) {
        const msg = errorMessage(err);
        error(res, msg, /unknown view/.test(msg) ? 404 : 500);
      }
      return;
    }

    // GET /api/outputs/export?screens=a,b&views=c,d — any mix of them as one file.
    if (method === "GET" && pathname === "/api/outputs/export") {
      const bundle = await buildSelectionBundle(idList(url, "screens"), idList(url, "views"));
      sendBundle(res, bundle, datedExportFilename(bundle.screens ? "stage-utility-screens" : "stage-utility-views", "", new Date()));
      return;
    }

    // POST /api/views/:id/duplicate — { name? }
    const viewDuplicateMatch = pathname.match(/^\/api\/views\/([^/]+)\/duplicate$/);
    if (method === "POST" && viewDuplicateMatch) {
      const body = await readJsonObject(req);
      const name = optionalName(res, body.name);
      if (name === null) return;
      const { state, view } = await stageController.duplicateView(viewDuplicateMatch[1], name, { copyBoards: body.copyBoards !== false });
      // The copy this call made, beside the state, as POST /api/outputs answers.
      json(res, { ...state, viewId: view.id }, 201);
      return;
    }

    // PUT /api/views/:id/board — { boardId: string | null }: point a slots screen
    // at a board, or at none.
    const viewBoardMatch = pathname.match(/^\/api\/views\/([^/]+)\/board$/);
    if (method === "PUT" && viewBoardMatch) {
      const body = await readJsonObject(req);
      const boardId = body?.boardId;
      if (boardId !== null && (typeof boardId !== "string" || !boardId)) {
        error(res, "body.boardId (a board id, or null for none) required");
        return;
      }
      json(res, await stageController.setViewBoard(decodeURIComponent(viewBoardMatch[1]), boardId));
      return;
    }

    // POST /api/views/:id/copy-slots — { fromViewId, target? }
    const viewCopySlotsMatch = pathname.match(/^\/api\/views\/([^/]+)\/copy-slots$/);
    if (method === "POST" && viewCopySlotsMatch) {
      const body = await readJsonObject(req);
      const fromViewId = requiredField(body, "fromViewId", "string");
      const target = readSlotsTarget(body.target);
      if (target === INVALID_TARGET) {
        error(res, TARGET_ERROR);
        return;
      }
      json(res, await stageController.copyViewSlots(viewCopySlotsMatch[1], fromViewId, target));
      return;
    }

    const viewSurfaceMatch = pathname.match(/^\/api\/views\/([^/]+)\/surface$/);
    if (method === "POST" && viewSurfaceMatch) {
      const body = await readJsonObject(req);
      if (body.surface !== "display" && body.surface !== "console") {
        error(res, 'body.surface ("display"|"console") required');
        return;
      }
      const { screens } = body;
      if (screens !== undefined && !isStringList(screens)) {
        error(res, "body.screens must be an array of screen ids");
        return;
      }
      try {
        json(res, await stageController.setViewRole(viewSurfaceMatch[1], body.surface, { screens: screens as string[] | undefined }));
      } catch (err) {
        if (err instanceof ViewScreensChangedError) {
          json(res, { error: err.message, code: err.code, screens: err.screens }, 409);
          return;
        }
        answerScreenWriteFailure(res, err);
      }
      return;
    }

    const viewPatchMatch = pathname.match(/^\/api\/views\/([^/]+)$/);
    if (method === "PATCH" && viewPatchMatch) {
      const id = viewPatchMatch[1];
      const body = await readJsonObject(req);
      const hasName = body.name !== undefined;
      const badName = hasName && nameProblem(body.name, "body.name", { stored: stageController.getViews().find((v) => v.id === id)?.name });
      if (badName) {
        error(res, badName);
        return;
      }
      // A field sent malformed is refused naming it, never dropped: a dropped field
      // answered 200 having saved nothing of it.
      const typed = typedFields(res, body, {
        ndiSource: "string|null",
        serviceCueLayoutId: "string|null",
        scriptViewLayoutId: "string|null",
        hideChrome: "boolean",
        showInSidebar: "boolean",
        layoutRev: "number",
      });
      if (!typed) return;
      if ("kind" in body) oneOf(body.kind, "body.kind", VIEW_KIND_IDS);
      if ("surface" in body) oneOf(body.surface, "body.surface", VIEW_SURFACES);
      // A revision that is not one a save counts would skip the stale-edit check.
      if (typed.layoutRev !== undefined && !isLayoutRev(typed.layoutRev)) {
        error(res, "body.layoutRev must be the whole number of the revision the editor opened");
        return;
      }
      const hasKind = "kind" in body;
      const hasNdiSource = typed.ndiSource !== undefined;
      const storedNdi = stageController.getViews().find((v) => v.id === id)?.ndiSource ?? undefined;
      // Refused, never cut to fit: a cut name is a different NDI source.
      if (typeof typed.ndiSource === "string" && !storedOr(typed.ndiSource, storedNdi, (s) => isOneLine(s, MAX_NDI_SOURCE))) {
        error(res, `body.ndiSource must be one line of at most ${MAX_NDI_SOURCE} characters`);
        return;
      }
      const hasLayout = "layout" in body && isLayoutBody(body.layout);
      if ("layout" in body && !hasLayout) {
        error(res, LAYOUT_BODY_ERROR);
        return;
      }
      const hasSlotsLayout = "slotsLayout" in body && isSlotsLayoutBody(body.slotsLayout);
      if ("slotsLayout" in body && !hasSlotsLayout) {
        error(res, "body.slotsLayout must be null, or an object whose displayWidthIn is a positive number (and columnWidthIn, if sent, too)");
        return;
      }
      // Keep accepting scriptViewLayoutId from older scripts, with serviceCueLayoutId taking precedence.
      const serviceCueLayoutId = "serviceCueLayoutId" in typed ? typed.serviceCueLayoutId : typed.scriptViewLayoutId;
      const hasServiceCueLayout = serviceCueLayoutId !== undefined;
      const hasHideChrome = typed.hideChrome !== undefined;
      const hasShowInSidebar = typed.showInSidebar !== undefined;
      const calendarFilters =
        isSelectionList(body.calendarSources) && isSelectionList(body.calendarTags)
          ? { sources: body.calendarSources, tags: body.calendarTags }
          : null;
      if (("calendarSources" in body || "calendarTags" in body) && !calendarFilters) {
        error(res, "body.calendarSources and body.calendarTags must BOTH be arrays of { id, name } strings");
        return;
      }
      const surface = "surface" in body ? (body.surface as ViewSurface) : null;
      const hasSurface = surface !== null;
      if (!hasName && !hasKind && !hasNdiSource && !hasLayout && !hasSlotsLayout && !hasServiceCueLayout && !hasSurface && !hasHideChrome && !hasShowInSidebar && !calendarFilters) {
        error(res, "body.name (string), body.kind, body.ndiSource (string|null), body.layout (object), body.slotsLayout (object|null), body.surface (\"display\"|\"console\"), body.serviceCueLayoutId (string|null), body.hideChrome (boolean), body.showInSidebar (boolean), or body.calendarSources + body.calendarTags (arrays) required");
        return;
      }
      const refused = stageController.viewPatchRefusal(id, {
        ...(hasKind ? { kind: body.kind as ViewKind } : {}),
        ...(hasSurface ? { surface } : {}),
      });
      if (refused) {
        error(res, refused);
        return;
      }
      const cueRefused = hasServiceCueLayout ? await stageController.serviceCueLayoutRefusal(serviceCueLayoutId) : null;
      if (cueRefused) {
        error(res, cueRefused);
        return;
      }
      let state = stageController.getState();
      // Write the layout first so its revision check can return 409 before any other field lands.
      if (hasLayout) {
        try {
          state = await stageController.setViewLayout(id, body.layout as LayoutDTO, typed.layoutRev);
        } catch (err) {
          if (err instanceof LayoutConflictError) {
            json(res, { error: err.message, code: err.code, currentRev: err.currentRev }, 409);
            return;
          }
          throw err;
        }
      }
      if (hasName) state = await stageController.renameView(id, body.name as string);
      // Set kind first for a console and surface first for a wall view to keep the view valid.
      if (surface === "console" && hasKind) state = await stageController.setViewKind(id, body.kind as ViewKind);
      if (hasSurface) state = await stageController.setViewSurface(id, surface);
      if (surface !== "console" && hasKind) state = await stageController.setViewKind(id, body.kind as ViewKind);
      if (hasNdiSource) state = await stageController.setViewNdiSource(id, typed.ndiSource ?? null);
      if (hasSlotsLayout) state = await stageController.setViewSlotsLayout(id, body.slotsLayout as ViewSlotsLayout | null);
      if (hasServiceCueLayout) state = await stageController.setViewServiceCueLayout(id, serviceCueLayoutId);
      if (typed.hideChrome !== undefined) state = await stageController.setViewHideChrome(id, typed.hideChrome);
      if (typed.showInSidebar !== undefined) state = await stageController.setViewShowInSidebar(id, typed.showInSidebar);
      if (calendarFilters) {
        state = await stageController.setViewCalendarFilters(id, calendarFilters.sources, calendarFilters.tags);
        // Force a refresh past the subscriber gate without making the save wait on Planning Center.
        calendarBroadcaster.refreshInBackground("filter change", true);
      }
      json(res, state);
      return;
    }

    // DELETE /api/views/:id
    const viewDeleteMatch = pathname.match(/^\/api\/views\/([^/]+)$/);
    if (method === "DELETE" && viewDeleteMatch) {
      const ifUnshown = url.searchParams.get("ifUnshown") === "1";
      try {
        json(res, await stageController.deleteView(viewDeleteMatch[1], { ifUnshown }));
      } catch (err) {
        if (err instanceof ViewShownError) {
          json(res, { error: err.message, code: err.code, screens: err.screens }, 409);
          return;
        }
        throw err;
      }
      return;
    }

    // ── Layout templates (reusable custom layouts) ────────────────────────
    if (method === "GET" && pathname === "/api/layout-templates") {
      json(res, await listLayoutTemplates());
      return;
    }

    if (method === "POST" && pathname === "/api/layout-templates") {
      const body = await readJsonObject(req);
      const badName = nameProblem(body.name, "body.name", { blankOk: true });
      if (badName || !isLayoutBody(body.layout)) {
        error(res, badName ?? LAYOUT_BODY_ERROR);
        return;
      }
      const list = await saveLayoutTemplate(body.name as string, body.layout);
      json(res, list, 201);
      return;
    }

    const tplPatchMatch = pathname.match(/^\/api\/layout-templates\/([^/]+)$/);
    if (method === "PATCH" && tplPatchMatch) {
      const body = await readJsonObject(req);
      const named = typedFields(res, body, { name: "string" });
      if (!named) return;
      const stored = (await listLayoutTemplates()).find((t) => t.id === tplPatchMatch[1])?.name;
      const badName = named.name !== undefined && nameProblem(named.name, "body.name", { stored, blankOk: true });
      if (badName) {
        error(res, badName);
        return;
      }
      const patch: { name?: string; layout?: LayoutDTO } = named;
      if ("layout" in body) {
        if (!isLayoutBody(body.layout)) {
          error(res, LAYOUT_BODY_ERROR);
          return;
        }
        patch.layout = body.layout;
      }
      if (patch.name === undefined && patch.layout === undefined) {
        error(res, "body.name (string) or body.layout (object) required");
        return;
      }
      const list = await updateLayoutTemplate(tplPatchMatch[1], patch);
      json(res, list);
      return;
    }

    const tplDeleteMatch = pathname.match(/^\/api\/layout-templates\/([^/]+)$/);
    if (method === "DELETE" && tplDeleteMatch) {
      const list = await deleteLayoutTemplate(tplDeleteMatch[1]);
      json(res, list);
      return;
    }

    // ── Layout groups (reusable object/container library) ─────────────────
    if (method === "GET" && pathname === "/api/layout-groups") {
      json(res, await listLayoutGroups());
      return;
    }

    if (method === "POST" && pathname === "/api/layout-groups") {
      const body = await readJsonObject(req);
      const badName = nameProblem(body.name, "body.name", { blankOk: true });
      if (badName || !isLayoutObjectBody(body.object)) {
        error(res, badName ?? "body.object must be a layout object: an object with a config object, every child one too");
        return;
      }
      const list = await saveLayoutGroup(body.name as string, body.object);
      json(res, list, 201);
      return;
    }

    const grpDeleteMatch = pathname.match(/^\/api\/layout-groups\/([^/]+)$/);
    if (method === "DELETE" && grpDeleteMatch) {
      const list = await deleteLayoutGroup(grpDeleteMatch[1]);
      json(res, list);
      return;
    }

    // ── Outputs (physical screens + routing) ──────────────────────────────
    if (method === "GET" && pathname === "/api/outputs") {
      json(res, stageController.getOutputs());
      return;
    }

    if (method === "POST" && pathname === "/api/outputs") {
      const body = await readJsonObject(req);
      if (refuseMode(res, body)) return;
      const input = readCreateScreenBody(body);
      if ("error" in input) {
        error(res, input.error);
        return;
      }
      try {
        const { state, output } = await stageController.createScreen(input);
        json(res, { ...state, outputId: output.id }, 201);
      } catch (err) {
        answerScreenWriteFailure(res, err);
      }
      return;
    }

    // POST /api/outputs/reorder — { ids: string[] }
    if (method === "POST" && pathname === "/api/outputs/reorder") {
      const body = await readJsonObject(req);
      if (!isStringList(body.ids)) {
        error(res, IDS_ERROR);
        return;
      }
      const state = await stageController.reorderOutputs(body.ids);
      json(res, state);
      return;
    }

    const outputPatchMatch = pathname.match(/^\/api\/outputs\/([^/]+)$/);
    if (method === "PATCH" && outputPatchMatch) {
      const id = outputPatchMatch[1];
      const body = await readJsonObject(req);
      const hasName = body.name !== undefined;
      const badName = hasName && nameProblem(body.name, "body.name", { stored: stageController.getOutputs().find((o) => o.id === id)?.name });
      if (badName) {
        error(res, badName);
        return;
      }
      // A field sent with the wrong kind is refused, never dropped: a dropped
      // blackout answered 200 and left the screen showing.
      const flags = typedFields(res, body, { blackout: "boolean", locked: "boolean", hideTopBar: "boolean", allowHls: "boolean", slug: "string" });
      if (!flags) return;
      if ("viewId" in body && typeof body.viewId !== "string" && body.viewId !== null) {
        error(res, "body.viewId must be a view id, or null for none");
        return;
      }
      if (refuseMode(res, body)) return;
      const expectSurface = body.expectSurface;
      if ("expectSurface" in body) {
        if (expectSurface !== "display" && expectSurface !== "console") {
          error(res, 'body.expectSurface must be "display" or "console"');
          return;
        }
        if (typeof body.viewId !== "string") {
          error(res, "body.expectSurface is checked against body.viewId, which must name a view");
          return;
        }
      }
      const fields: OutputPatch = {
        ...flags,
        ...(hasName ? { name: body.name as string } : {}),
        ...("viewId" in body ? { viewId: body.viewId as string | null, expectSurface: expectSurface as ViewSurface | undefined } : {}),
        ...("groups" in body ? { groups: body.groups } : {}),
        ...("textSize" in body ? { textSize: body.textSize } : {}),
        ...("rotation" in body ? { rotation: body.rotation } : {}),
        ...("videoMode" in body ? { videoMode: body.videoMode } : {}),
        ...("videoQuality" in body ? { videoQuality: body.videoQuality } : {}),
      };
      if (Object.keys(fields).length === 0) {
        error(res, "body.name (string), body.viewId (string|null), body.blackout (boolean), body.locked (boolean), body.hideTopBar (boolean), body.allowHls (boolean), body.groups (string[]), body.textSize (number, 50 to 300), body.rotation (0, 90, 180 or 270), body.videoMode (string), body.videoQuality (auto, full or 720p), or body.slug (string) required");
        return;
      }
      let state;
      try {
        // One write: every field is checked before any lands, so a refusal of one
        // (a 400, or a 409 for the view's kind) leaves the screen as it was.
        state = await stageController.patchOutput(id, fields);
      } catch (err) {
        answerScreenWriteFailure(res, err);
        return;
      }
      json(res, state);
      return;
    }

    // DELETE /api/outputs/:id
    const outputDeleteMatch = pathname.match(/^\/api\/outputs\/([^/]+)$/);
    if (method === "DELETE" && outputDeleteMatch) {
      let state;
      try {
        state = await stageController.removeOutput(outputDeleteMatch[1]);
      } catch (err) {
        answerScreenWriteFailure(res, err);
        return;
      }
      json(res, state);
      return;
    }

    if (method === "POST" && pathname === "/api/plan-switcher-mode") {
      const body = await readJsonObject(req);
      if (body.mode !== "within-type" && body.mode !== "upcoming") {
        error(res, 'body.mode must be "within-type" or "upcoming"');
        return;
      }
      json(res, await stageController.setPlanSwitcherMode(body.mode));
      return;
    }

    if (method === "POST" && pathname === "/api/allowed-service-types") {
      const body = await readJsonObject(req);
      // Stored, so bounded: a number in the list made every later backup refuse to restore.
      if (!isNameList(body.ids, MAX_SERVICE_TYPE_IDS, MAX_SERVICE_TYPE_ID, stageController.getState().allowedServiceTypeIds)) {
        error(res, `body.ids must be a list of at most ${MAX_SERVICE_TYPE_IDS} service type ids, each text of at most ${MAX_SERVICE_TYPE_ID} characters`);
        return;
      }
      const state = await stageController.setAllowedServiceTypes(body.ids);
      json(res, state);
      return;
    }

}
