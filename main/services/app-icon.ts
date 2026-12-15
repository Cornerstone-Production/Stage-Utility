// app-icon.ts — the custom tab and home-screen icon: what a request may carry, and
// what the server hands back for it.
//
// An icon is ONE thing made of five images. The operator uploads a square; the
// browser draws every size from it and sends all of them together. The server's job is to
// refuse a set that would be served wrongly: a PNG that is not the size its name
// and the manifest promise, a size left out, a colour that is not a colour.
//
// Either every image is present or none is. Five optional keys would let a request
// set a 180 icon and leave a stale 512 one behind, which a phone then shows.

import { LOGO_LIMIT_LABEL } from "../types/limits.js";
import { MAX_BRANDING_DATA_URL_CHARS, looksLikeStoredRef } from "./branding-image-store.js";
import { isDataUrl } from "./image-files.js";
import { isHex6 } from "./settings-rules.js";
import { DEFAULT_ICON_BACKGROUND, ICON_SIZES, NO_TAB_BACKGROUND, type IconField } from "./install-metadata.js";
import { isRecord } from "../types/is-record.js";

export interface IconCrop {
  scale: number;
  x: number;
  y: number;
}

/** What POST /api/branding takes as `icon`: the square art, the sizes drawn from
 *  it, and what they were drawn over. */
export interface AppIconInput {
  /** The square art itself, transparent where the upload was. Kept so a changed
   *  background can redraw the sizes without the operator uploading again. */
  art: string;
  /** The pre-crop upload, for Adjust. Null when it was built from the logo and no
   *  original exists, or arrived through the API. */
  original: string | null;
  crop: IconCrop | null;
  /** `#rrggbb`, the home-screen icon's background. Never "none": phones fill
   *  transparency with black. */
  background: string;
  /** The browser tab's background: `#rrggbb`, or "none" for just the logo. Optional
   *  on the wire so a client written before the tab had its own setting still
   *  saves; it reads as "none". */
  tabBackground?: string;
  apple: string;
  any192: string;
  any512: string;
  maskable: string;
}

/** The custom icon fields of the settings file, and the one place they are named. */
export interface AppIconSettings {
  appIcon: string | null;
  appIconOriginal: string | null;
  appIconCrop: IconCrop | null;
  /** The home-screen icon's background. Installs that had one setting keep it here. */
  appIconBackground: string;
  /** The tab icon's background; absent in settings written before it existed, which read as "none". */
  appIconTabBackground: string;
  /** The colour the stored PNGs were drawn in. It differs from `appIconBackground` only after a colour was
   *  saved alone as a page closed; Branding redraws the images then. Absent reads as "matches". */
  appIconDrawnBackground: string;
  appIconApple: string | null;
  appIcon192: string | null;
  appIcon512: string | null;
  appIconMaskable: string | null;
}

/** The icon with nothing set. Spread into a settings patch to remove a custom icon. */
export const NO_APP_ICON: AppIconSettings = {
  appIcon: null,
  appIconOriginal: null,
  appIconCrop: null,
  appIconBackground: DEFAULT_ICON_BACKGROUND,
  appIconTabBackground: NO_TAB_BACKGROUND,
  appIconDrawnBackground: DEFAULT_ICON_BACKGROUND,
  appIconApple: null,
  appIcon192: null,
  appIcon512: null,
  appIconMaskable: null,
};

const PNG_PREFIX = "data:image/png;base64,";

/** The pixel size an icon PNG declares, read from its IHDR; null if it is not a PNG. */
export function pngSize(dataUrl: string): { width: number; height: number } | null {
  if (!dataUrl.startsWith(PNG_PREFIX)) return null;
  // The first 24 bytes hold the signature, the IHDR chunk header, width and height.
  // 44 base64 characters decode to 33, so slicing there cannot cut a byte short.
  const head = Buffer.from(dataUrl.slice(PNG_PREFIX.length, PNG_PREFIX.length + 44), "base64");
  if (head.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!signature.every((b, i) => head[i] === b)) return null;
  if (head.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/** A tab background: a colour, or "none" for the logo alone. */
export function isTabBackground(v: unknown): v is string {
  return v === NO_TAB_BACKGROUND || isHex6(v);
}

/**
 * The two backgrounds a saved icon is drawn over, from the settings file.
 *
 * Installs from before the tab had its own setting stored one `appIconBackground`,
 * which filled every size including the tab's. It stays the home-screen
 * background (phones still need a colour); the tab, which has no stored value,
 * starts transparent.
 */
export function iconBackgrounds(settings: { appIconBackground?: string; appIconTabBackground?: string; appIconDrawnBackground?: string }): {
  home: string;
  tab: string;
  drawn: string;
} {
  const home = settings.appIconBackground ?? DEFAULT_ICON_BACKGROUND;
  return {
    home,
    tab: settings.appIconTabBackground ?? NO_TAB_BACKGROUND,
    drawn: settings.appIconDrawnBackground ?? home,
  };
}

type IconParse = { ok: true; value: AppIconInput | null } | { ok: false; error: string };

export function parseCrop(v: unknown, { stored = false } = {}): IconCrop | null {
  if (!isRecord(v)) return null;
  const { scale, x, y } = v;
  if (typeof scale !== "number" || typeof x !== "number" || typeof y !== "number") return null;
  if (!stored && (scale <= 0 || ![scale, x, y].every(Number.isFinite))) return null;
  return { scale, x, y };
}

export const CROP_PROBLEM = "must be null or have a positive scale and finite numeric x and y coordinates.";

/** The sizes the icon images must be, by request field. `art` only has to be square. */
const IMAGE_SIZES: Record<"art" | IconField, number | null> = { art: null, ...ICON_SIZES };

/** The reason a field is not an acceptable icon PNG, or null when it is.
 *  `label` names it in the reason: the request field, or the settings key. */
export function iconPngProblem(key: IconImageField, value: unknown, label = `body.icon.${key}`): string | null {
  if (typeof value !== "string" || !value.startsWith(PNG_PREFIX)) return `${label} must be a PNG data URL`;
  if (value.length > MAX_BRANDING_DATA_URL_CHARS) return `${label} too large (max ~${LOGO_LIMIT_LABEL})`;
  const dims = pngSize(value);
  if (!dims) return `${label} is not a valid PNG`;
  const size = IMAGE_SIZES[key];
  if (size === null) return dims.width === dims.height ? null : `${label} must be square`;
  return dims.width === size && dims.height === size
    ? null
    : `${label} must be ${size} x ${size}, got ${dims.width} x ${dims.height}`;
}

/** The request fields of the icon's images. */
export type IconImageField = keyof typeof IMAGE_SIZES;

/** The settings key each icon image is stored under, by its request field: the
 *  pairing iconToSettings writes. */
export const ICON_IMAGE_KEYS: Record<IconImageField, keyof AppIconSettings> = {
  art: "appIcon",
  apple: "appIconApple",
  any192: "appIcon192",
  any512: "appIcon512",
  maskable: "appIconMaskable",
};

/**
 * Check the `icon` field of a branding request.
 *
 * `null` is "remove the custom icon". Anything else must be a complete set, each
 * PNG the exact size it is served as. The error names the field, as the other
 * branding fields' do.
 */
export function parseAppIcon(v: unknown): IconParse {
  if (v === null) return { ok: true, value: null };
  if (typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "body.icon must be an object or null" };
  const body = v as Record<string, unknown>;

  for (const key of Object.keys(IMAGE_SIZES) as IconImageField[]) {
    const problem = iconPngProblem(key, body[key]);
    if (problem) return { ok: false, error: problem };
  }

  const background = body.background;
  if (!isHex6(background)) {
    return { ok: false, error: "body.icon.background must be a #rrggbb hex" };
  }
  const tabBackground = body.tabBackground === undefined ? NO_TAB_BACKGROUND : body.tabBackground;
  if (!isTabBackground(tabBackground)) {
    return { ok: false, error: `body.icon.tabBackground must be a #rrggbb hex or "${NO_TAB_BACKGROUND}"` };
  }

  let original: string | null = null;
  if (body.original !== null && body.original !== undefined) {
    // A stored reference is accepted for the editor's source, which hands back what
    // GET /api/branding/source gave it; the route checks the file exists.
    if (!isDataUrl(body.original) && !looksLikeStoredRef(body.original)) {
      return { ok: false, error: "body.icon.original must be an image data URL, a stored image or null" };
    }
    if (body.original.length > MAX_BRANDING_DATA_URL_CHARS) {
      return { ok: false, error: `body.icon.original too large (max ~${LOGO_LIMIT_LABEL})` };
    }
    original = body.original;
  }

  const crop = parseCrop(body.crop);
  if (body.crop !== undefined && body.crop !== null && crop === null) {
    return { ok: false, error: `body.icon.crop ${CROP_PROBLEM}` };
  }

  return {
    ok: true,
    value: {
      art: body.art as string,
      original,
      crop,
      background: background.toLowerCase(),
      tabBackground: tabBackground.toLowerCase(),
      apple: body.apple as string,
      any192: body.any192 as string,
      any512: body.any512 as string,
      maskable: body.maskable as string,
    },
  };
}

/** The settings fields for a custom icon, from a validated request; `null` is the
 *  icon removed. Image fields are still data URLs here; the settings store turns
 *  them into stored files. */
export function iconToSettings(icon: AppIconInput | null): AppIconSettings {
  if (icon === null) return NO_APP_ICON;
  return {
    appIcon: icon.art,
    appIconOriginal: icon.original,
    appIconCrop: icon.crop,
    appIconBackground: icon.background,
    appIconTabBackground: icon.tabBackground ?? NO_TAB_BACKGROUND,
    appIconDrawnBackground: icon.background,
    appIconApple: icon.apple,
    appIcon192: icon.any192,
    appIcon512: icon.any512,
    appIconMaskable: icon.maskable,
  };
}
