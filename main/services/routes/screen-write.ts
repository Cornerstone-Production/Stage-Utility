// Both screen creation routes read the body here so they agree on every field.

import type * as http from "node:http";

import { ScreenWriteError, ViewSurfaceChangedError } from "../stage-controller.js";
import { isLayoutBody, LAYOUT_BODY_ERROR, nameProblem, type CreateScreenInput } from "../../types/views.js";
import { error, isDisplayKind, json, replyShown, replyFailure } from "./context.js";

/** The creation fields a body may carry. A claim that names an existing screen
 *  carries none of them. */
export const CREATE_SCREEN_FIELDS = ["viewId", "newView", "viewKind", "layout", "slug", "showInSidebar", "expectSurface"] as const;

/**
 * Answer a body that carries a `mode` with a 400, and say whether it did. A
 * screen has no role of its own: it is a control surface when the view it shows
 * is a console. Refused rather than ignored, because an ignored field is a script
 * believing it made a control surface and getting a wall display.
 */
export function refuseMode(res: http.ServerResponse, body: Record<string, unknown>): boolean {
  if (!("mode" in body)) return false;
  error(
    res,
    'body.mode is not accepted: a screen takes its role from the view it shows. Point it at a control-surface view, or create it with newView "control" ("wall" for a read-only one)',
  );
  return true;
}

/** Screen creation tolerates wrong types for name and viewId.
 * Other creation fields are strict, with mode refused by the route.
 * createScreen checks what the supplied values mean. */
export function readCreateScreenBody(body: Record<string, unknown>): CreateScreenInput | { error: string } {
  // A name of another type is still ignored; text is held to what a rename takes.
  const badName = typeof body.name === "string" && nameProblem(body.name, "body.name", { blankOk: true });
  if (badName) return { error: badName };
  const input: CreateScreenInput = {
    name: typeof body.name === "string" ? body.name : undefined,
    viewId: typeof body.viewId === "string" ? body.viewId : null,
  };
  if ("newView" in body) {
    if (body.newView !== "wall" && body.newView !== "control") return { error: 'body.newView must be "wall" or "control"' };
    input.newView = body.newView;
  }
  if ("viewKind" in body) {
    if (!isDisplayKind(body.viewKind)) return { error: "body.viewKind must be a view kind" };
    input.viewKind = body.viewKind;
  }
  if ("layout" in body) {
    if (!isLayoutBody(body.layout)) return { error: LAYOUT_BODY_ERROR };
    input.layout = body.layout;
  }
  if ("expectSurface" in body) {
    if (body.expectSurface !== "display" && body.expectSurface !== "console") return { error: 'body.expectSurface must be "display" or "console"' };
    // Checked against the view in `viewId`, so it means nothing without one, or with
    // a view being made: an ignored field is a caller believing the check ran.
    if (typeof body.viewId !== "string" || "newView" in body) {
      return { error: "body.expectSurface is checked against body.viewId, which must name an existing view (and not come with newView)" };
    }
    input.expectSurface = body.expectSurface;
  }
  if ("slug" in body) {
    if (typeof body.slug !== "string") return { error: "body.slug must be a string" };
    input.slug = body.slug;
  }
  if ("showInSidebar" in body) {
    if (typeof body.showInSidebar !== "boolean") return { error: "body.showInSidebar must be a boolean" };
    input.showInSidebar = body.showInSidebar;
  }
  return input;
}

/** ScreenWriteError answers 500 with the steps, and a view kind mismatch answers 409.
 * Other failures go through replyFailure. */
export function answerScreenWriteFailure(res: http.ServerResponse, err: unknown): void {
  if (err instanceof ViewSurfaceChangedError) {
    json(res, { error: err.message, code: err.code, surface: err.surface }, 409);
    return;
  }
  if (err instanceof ScreenWriteError) {
    json(
      res,
      { error: replyShown(err.message), failed: err.failed, rolledBack: err.rolledBack, notRolledBack: err.notRolledBack },
      500,
    );
    return;
  }
  replyFailure(res, err);
}
