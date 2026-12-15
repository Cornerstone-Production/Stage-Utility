// branding-routes.ts — Branding
//
// App name and logo images.
//
// Extracted verbatim from remote-server.ts's route chain; a bare `return` still
// means "handled, stop" (see RouteCtx). Ordering within this module is preserved.

import { type RouteCtx, json, error, MAX_IMAGE_BODY_BYTES, readJsonObject, typedFields } from "./context.js";
import { stageController } from "../stage-controller.js";
import { CROP_PROBLEM, ICON_IMAGE_KEYS, isTabBackground, parseAppIcon, parseCrop, type IconImageField } from "../app-icon.js";
import { brandingImageProblem, isStoredBrandingImage, looksLikeStoredRef } from "../branding-image-store.js";
import { isHex6 } from "../settings-rules.js";
import { appNameProblem } from "../app-name.js";
import { NO_TAB_BACKGROUND } from "../install-metadata.js";
import { isDataUrl, readImageDataUrl } from "../image-files.js";
import { loadSharp } from "../sharp-load.js";

const MAX_BRANDING_EDGE = 8000;
const MAX_BRANDING_PIXELS = MAX_BRANDING_EDGE ** 2;

async function uploadProblem(value: string): Promise<string | null> {
  const image = readImageDataUrl(value, { checkContent: true });
  if ("problem" in image) return "must be a supported image in a base64 data URL.";
  const sharp = await loadSharp();
  const options = { failOn: "warning", animated: true } as const;
  try {
    // Metadata reads the dimensions without decoding pixels. With animation
    // enabled, height is stacked across frames and pageHeight is one frame.
    const { width, height, pageHeight } = await sharp(image.bytes, { ...options, limitInputPixels: false }).metadata();
    if (width > MAX_BRANDING_EDGE || (pageHeight ?? height) > MAX_BRANDING_EDGE) {
      return `must be at most ${MAX_BRANDING_EDGE} pixels wide and ${MAX_BRANDING_EDGE} pixels tall.`;
    }
    if (width * height > MAX_BRANDING_PIXELS) return `must contain at most ${MAX_BRANDING_PIXELS / 1_000_000} million pixels across all frames.`;
    await sharp(image.bytes, { ...options, limitInputPixels: MAX_BRANDING_PIXELS }).stats();
  } catch {
    return "could not be decoded as an image.";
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

      // Validate a data-URL image field; cap size so it can't bloat storage.
      //
      // An `*Original` also accepts a stored reference. The editor reopens an image
      // from GET /api/branding/source, which hands back `/branding-images/<hash>`,
      // and saves that same value back with the new crop: refusing it made every
      // Adjust fail with a 400 (the pre-crop original is only ever stored as a file
      // once it has been saved once). It must be a file this store actually holds.
      const validateSource = async (value: unknown, field: string): Promise<boolean> => {
        const problem = isDataUrl(value) ? await uploadProblem(value)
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
