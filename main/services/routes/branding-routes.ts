// branding-routes.ts — Branding
//
// App name and logo images.

import { type RouteCtx, json, error, MAX_IMAGE_BODY_BYTES, readJsonObject, typedFields } from "./context.js";
import { stageController } from "../stage-controller.js";
import { CROP_PROBLEM, ICON_IMAGE_KEYS, isTabBackground, parseAppIcon, parseCrop, type IconImageField } from "../app-icon.js";
import { brandingImageProblem, isStoredBrandingImage, looksLikeStoredRef } from "../branding-image-store.js";
import { isHex6 } from "../settings-rules.js";
import { appNameProblem } from "../app-name.js";
import { NO_TAB_BACKGROUND } from "../install-metadata.js";
import { imageDimensions, isDataUrl, readImageDataUrl } from "../image-files.js";

const MAX_BRANDING_EDGE = 8000;
const MAX_BRANDING_PIXELS = MAX_BRANDING_EDGE ** 2;

function uploadProblem(value: string): string | null {
  const image = readImageDataUrl(value, { checkContent: true });
  if ("problem" in image) return "must be a supported image in a base64 data URL.";
  // SVG is vector art. Its raster dimensions depend on where it is drawn.
  if (image.mime === "image/svg+xml") return null;
  const dimensions = imageDimensions(image.bytes, image.mime);
  if (!dimensions) return "could not be decoded as an image.";
  const { width, height } = dimensions;
  if (width > MAX_BRANDING_EDGE || height > MAX_BRANDING_EDGE) {
    return `must be at most ${MAX_BRANDING_EDGE} pixels wide and ${MAX_BRANDING_EDGE} pixels tall.`;
  }
  if (width * height > MAX_BRANDING_PIXELS) {
    return `must contain at most ${MAX_BRANDING_PIXELS / 1_000_000} million pixels.`;
  }
  return null;
}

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
      const typed = typedFields(res, body, { name: "string", monochrome: "boolean" });
      if (!typed) return;
      const problem = typed.name === undefined ? null : appNameProblem(typed.name);
      if (problem) {
        error(res, problem);
        return;
      }
      const partial: Record<string, unknown> = { ...typed };
      if ("accentColor" in body) {
        const v = body.accentColor;
        if (v === null) partial.accentColor = null;
        else if (isHex6(v)) partial.accentColor = v;
        else {
          error(res, "body.accentColor must be a #rrggbb hex or null");
          return;
        }
      }

      // `*Original` also accepts the stored ref the editor got from /api/branding/source.
      const validateSource = async (value: unknown, field: string): Promise<boolean> => {
        const problem = isDataUrl(value) ? uploadProblem(value)
          : looksLikeStoredRef(value) && !(await isStoredBrandingImage(value)) ? "names an image that is not stored." : null;
        if (problem) error(res, `${field} ${problem}`);
        return problem === null;
      };
      for (const key of ["logo", "logoOriginal", "emptyLogo", "emptyLogoOriginal", "avatar", "avatarOriginal"]) {
        if (!(key in body)) continue;
        const v = body[key];
        const problem = brandingImageProblem(v, key.endsWith("Original"));
        if (problem) {
          error(res, `body.${key} ${problem}`);
          return;
        }
        if (!(await validateSource(v, `body.${key}`))) return;
        partial[key] = v;
      }

      for (const key of ["logoCrop", "emptyLogoCrop", "avatarCrop"]) {
        if (!(key in body)) continue;
        const crop = parseCrop(body[key]);
        if (body[key] !== null && crop === null) {
          error(res, `body.${key} ${CROP_PROBLEM}`);
          return;
        }
        partial[key] = crop;
      }

      // The tab and home-screen icon is validated as one unit (see app-icon.ts).
      if ("icon" in body) {
        const icon = parseAppIcon(body.icon);
        if (!icon.ok) {
          error(res, icon.error);
          return;
        }
        if (icon.value) {
          for (const key of [...Object.keys(ICON_IMAGE_KEYS) as IconImageField[], "original"] as const) {
            if (!(await validateSource(icon.value[key], `body.icon.${key}`))) return;
          }
        }
        partial.icon = icon.value;
      }

      // Colour alone stays a few bytes, so it can go out as a keepalive.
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
