// branding-routes.ts — Branding
//
// App name and logo images.
//
// Extracted verbatim from remote-server.ts's route chain; a bare `return` still
// means "handled, stop" (see RouteCtx). Ordering within this module is preserved.

import { type RouteCtx, json, error, MAX_IMAGE_BODY_BYTES, readJsonObject } from "./context.js";
import { stageController } from "../stage-controller.js";
import { isTabBackground, parseAppIcon, parseCrop } from "../app-icon.js";
import { brandingImageProblem, isStoredBrandingImage, looksLikeStoredRef } from "../branding-image-store.js";
import { isHex6 } from "../settings-rules.js";
import { appNameProblem } from "../app-name.js";
import { NO_TAB_BACKGROUND } from "../install-metadata.js";

export async function brandingRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, url, method } = c;
    // ── Branding (app name + logos) ─────────────────────────────────────────
    if (method === "GET" && pathname === "/api/branding/source") {
      const t = url.searchParams.get("target");
      const target = t === "empty" ? "empty" : t === "avatar" ? "avatar" : t === "icon" ? "icon" : "app";
      json(res, await stageController.getBrandingSource(target));
      return;
    }

    if (method === "POST" && pathname === "/api/branding") {
      // Carries data-URL logos, so it needs headroom over the plain-JSON cap.
      const body = await readJsonObject(req, MAX_IMAGE_BODY_BYTES);
      const partial: Record<string, unknown> = {};
      if (typeof body.name === "string") {
        const problem = appNameProblem(body.name);
        if (problem) {
          error(res, problem);
          return;
        }
        partial.name = body.name;
      }
      if (typeof body.monochrome === "boolean") partial.monochrome = body.monochrome;
      if ("accentColor" in body) {
        const v = body.accentColor;
        if (v === null) partial.accentColor = null;
        else if (isHex6(v)) partial.accentColor = v;
        else {
          error(res, "body.accentColor must be a #rrggbb hex or null");
          return;
        }
      }

      // Validate a data-URL image field; cap size so it can't bloat storage.
      //
      // An `*Original` also accepts a stored reference. The editor reopens an image
      // from GET /api/branding/source, which hands back `/branding-images/<hash>`,
      // and saves that same value back with the new crop: refusing it made every
      // Adjust fail with a 400 (the pre-crop original is only ever stored as a file
      // once it has been saved once). It must be a file this store actually holds.
      const validateImage = async (
        key: "logo" | "logoOriginal" | "emptyLogo" | "emptyLogoOriginal" | "avatar" | "avatarOriginal",
      ): Promise<boolean> => {
        if (!(key in body)) return true;
        const v = body[key];
        const storedRefAllowed = key.endsWith("Original");
        const problem = brandingImageProblem(v, storedRefAllowed);
        if (problem) {
          error(res, `body.${key} ${problem}`);
          return false;
        }
        if (storedRefAllowed && looksLikeStoredRef(v) && !(await isStoredBrandingImage(v))) {
          error(res, `body.${key} names an image that is not stored`);
          return false;
        }
        partial[key] = v;
        return true;
      };
      if (!(await validateImage("logo"))) return;
      if (!(await validateImage("logoOriginal"))) return;
      if (!(await validateImage("emptyLogo"))) return;
      if (!(await validateImage("emptyLogoOriginal"))) return;
      if (!(await validateImage("avatar"))) return;
      if (!(await validateImage("avatarOriginal"))) return;

      const readCrop = (key: "logoCrop" | "emptyLogoCrop" | "avatarCrop"): void => {
        if (key in body) partial[key] = parseCrop(body[key]);
      };
      readCrop("logoCrop");
      readCrop("emptyLogoCrop");
      readCrop("avatarCrop");

      // The tab and home-screen icon is validated as one unit (see app-icon.ts).
      if ("icon" in body) {
        const icon = parseAppIcon(body.icon);
        if (!icon.ok) {
          error(res, icon.error);
          return;
        }
        if (icon.value?.original && looksLikeStoredRef(icon.value.original) && !(await isStoredBrandingImage(icon.value.original))) {
          error(res, "body.icon.original names an image that is not stored");
          return;
        }
        partial.icon = icon.value;
      }

      // One colour on its own, for an icon that is set. The tab's is drawn by the browser from the
      // stored art, so no image changes. The home-screen's is baked into four PNGs the browser draws;
      // saved alone it records the colour and Branding redraws the images when it next opens. A few
      // bytes either way, which is what lets a colour pending as the page closes go out as a
      // keepalive request; the icon as a whole is five PNGs and cannot.
      for (const [field, valid, says] of [
        ["iconBackground", isHex6, "a #rrggbb hex"],
        ["iconTabBackground", isTabBackground, `a #rrggbb hex or "${NO_TAB_BACKGROUND}"`],
      ] as const) {
        if (!(field in body)) continue;
        const v = body[field];
        if (!valid(v)) {
          error(res, `body.${field} must be ${says}`);
          return;
        }
        if ("icon" in body) {
          error(res, `body.${field} cannot be sent with body.icon, which carries its own backgrounds`);
          return;
        }
        if (!stageController.getState().appIcon192) {
          error(res, `body.${field} needs a custom icon, and none is set`);
          return;
        }
        partial[field] = v.toLowerCase();
      }

      const state = await stageController.setBranding(
        partial as Parameters<typeof stageController.setBranding>[0],
      );
      json(res, state);
      return;
    }

}
