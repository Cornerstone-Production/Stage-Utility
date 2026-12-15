// preset-routes.ts — Slot presets
//
// Named, reusable slot arrangements.
//
// Extracted verbatim from remote-server.ts's route chain; a bare `return` still
// means "handled, stop" (see RouteCtx). Ordering within this module is preserved.

import { type RouteCtx, json, error, readJsonObject, typedFields } from "./context.js";
import { readSlotsTarget, slotsBodyProblem, INVALID_TARGET, TARGET_ERROR } from "../slots-target-body.js";
import type { Slot } from "../../types/stage.js";
import { MAX_PRESET_NAME } from "../presets-store.js";
import { readablePresets } from "../slot-shape.js";
import { SlotsNotFoundError, stageController } from "../stage-controller.js";
import { isOneLine } from "../../types/is-record.js";

const PRESET_NAME_ERROR = `A preset name must be a non-empty single line of at most ${MAX_PRESET_NAME} characters.`;

function presetNameProblem(name: unknown): string | null {
  return !isOneLine(name, MAX_PRESET_NAME) || !name.trim() ? PRESET_NAME_ERROR : null;
}

export async function presetRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method } = c;
    // ── Presets ───────────────────────────────────────────────────────────
    if (method === "GET" && pathname === "/api/presets") {
      const presets = await stageController.listPresets();
      json(res, readablePresets(presets));
      return;
    }

    if (method === "POST" && pathname === "/api/presets") {
      const body = await readJsonObject(req);
      const nameProblem = presetNameProblem(body.name);
      if (nameProblem) {
        error(res, nameProblem);
        return;
      }
      const name = (body.name as string).trim();
      // `boardId` saves the layout a board shows now, recalled into that board
      // by default. Otherwise the view's (or legacy display's) board — the
      // primary display's when neither is given.
      if (typeof body.boardId === "string" && body.boardId) {
        try {
          json(res, readablePresets(await stageController.savePresetFromBoard(body.boardId, name)));
        } catch (err) {
          if (!(err instanceof SlotsNotFoundError)) throw err;
          error(res, err.message, err.status);
        }
        return;
      }
      const displayIdForPreset =
        typeof body.viewId === "string" && body.viewId
          ? body.viewId
          : typeof body.displayId === "string"
            ? body.displayId
            : "";
      const presets = await stageController.savePreset(displayIdForPreset, name);
      json(res, readablePresets(presets));
      return;
    }

    // POST /api/presets/import — add a preset from imported data (name + slots).
    if (method === "POST" && pathname === "/api/presets/import") {
      const body = await readJsonObject(req);
      const nameProblem = presetNameProblem(body.name);
      if (nameProblem) {
        error(res, nameProblem);
        return;
      }
      const slotsProblem = slotsBodyProblem(body.slots);
      if (slotsProblem) {
        error(res, slotsProblem);
        return;
      }
      // `boardId` (optional) records which board the layout was saved from.
      if (body.boardId !== undefined && (typeof body.boardId !== "string" || !body.boardId)) {
        error(res, "body.boardId must be a board id");
        return;
      }
      try {
        const presets = await stageController.importPreset((body.name as string).trim(), body.slots as Slot[], body.boardId as string | undefined);
        json(res, readablePresets(presets));
      } catch (err) {
        if (!(err instanceof SlotsNotFoundError)) throw err;
        error(res, err.message, err.status);
      }
      return;
    }

    // POST /api/presets/reorder — { ids: string[] } (checked before :id routes)
    if (method === "POST" && pathname === "/api/presets/reorder") {
      const body = await readJsonObject(req);
      if (!Array.isArray(body.ids)) {
        error(res, "body.ids (array) required");
        return;
      }
      const presets = await stageController.reorderPresets(body.ids as string[]);
      json(res, readablePresets(presets));
      return;
    }

    // POST /api/presets/:id/apply
    const presetApplyMatch = pathname.match(/^\/api\/presets\/([^/]+)\/apply$/);
    if (method === "POST" && presetApplyMatch) {
      const id = presetApplyMatch[1];
      const body = await readJsonObject(req);
      // `viewId` is explicit and unambiguous. `displayId` is the legacy shape and
      // resolves through outputs, which is how an apply could land on a different
      // view than the caller was editing.
      const target =
        typeof body.viewId === "string" && body.viewId
          ? body.viewId
          : typeof body.displayId === "string"
            ? body.displayId
            : "";
      // Which BOARD it lands on: the editor sends the target it is showing, so
      // recalling an arrangement while looking at this week does not rewrite the
      // service type's standing board. Absent = wherever a plain save goes.
      const slotsTarget = readSlotsTarget(body.target);
      if (slotsTarget === INVALID_TARGET) {
        error(res, TARGET_ERROR);
        return;
      }
      try {
        const { state, viewId } = await stageController.applyPreset(target, id, slotsTarget);
        // The caller needs to know WHICH view was written, so it can read the
        // right slots back — and notice when that is not the view it was showing.
        json(res, { ...state, appliedViewId: viewId });
      } catch (err) {
        // Recalling an arrangement is a slot write and can be refused for the
        // same reasons one is: an unknown view, a plan target naming another
        // service type. Anything else goes up to the dispatcher as a 500.
        if (!(err instanceof SlotsNotFoundError)) throw err;
        error(res, err.message, err.status);
      }
      return;
    }

    // PATCH /api/presets/:id — rename ({ name }) and/or overwrite ({ overwriteFromDisplayId })
    const presetPatchMatch = pathname.match(/^\/api\/presets\/([^/]+)$/);
    if (method === "PATCH" && presetPatchMatch) {
      const id = presetPatchMatch[1];
      const body = await readJsonObject(req);
      const named = typedFields(res, body, { name: "string" });
      if (!named) return;
      if (named.name !== undefined) {
        const nameProblem = presetNameProblem(named.name);
        if (nameProblem) {
          error(res, nameProblem);
          return;
        }
      }
      let presets = await stageController.listPresets();
      if (body.slots !== undefined) {
        const slotsProblem = slotsBodyProblem(body.slots);
        if (slotsProblem) {
          error(res, slotsProblem);
          return;
        }
      }
      if (body.boardId !== undefined && (typeof body.boardId !== "string" || !body.boardId)) {
        error(res, "body.boardId must be a board id");
        return;
      }
      // The overwrite BEFORE the rename: every refusal (an unknown board, no
      // slots) is decided inside it ahead of its write, so a refused body writes
      // nothing, a name beside it included. A rename cannot be refused.
      //
      // `slots` (explicit) overwrites with those directly (inline mic-slots objects);
      // otherwise overwrite from the given view/display's current slots.
      try {
        if (body.slots !== undefined) {
          presets = await stageController.overwritePreset(id, "", body.slots as Slot[], body.boardId as string | undefined);
        } else if (typeof body.overwriteFromDisplayId === "string") {
          presets = await stageController.overwritePreset(id, body.overwriteFromDisplayId);
        }
      } catch (err) {
        if (!(err instanceof SlotsNotFoundError)) throw err;
        error(res, err.message, err.status);
        return;
      }
      if (named.name !== undefined) presets = await stageController.renamePreset(id, named.name);
      json(res, readablePresets(presets));
      return;
    }

    // DELETE /api/presets/:id
    const presetDeleteMatch = pathname.match(/^\/api\/presets\/([^/]+)$/);
    if (method === "DELETE" && presetDeleteMatch) {
      const id = presetDeleteMatch[1];
      const presets = await stageController.deletePreset(id);
      json(res, readablePresets(presets));
      return;
    }

}
