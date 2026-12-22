// settings-rules.ts — the rules a settings.json value is held to.
//
// Each is used by the setter or route that saves the value AND by a config
// restore (settings-restore-check.ts), so the two cannot drift apart. Pure: no
// store, no I/O.

import * as path from "node:path";

import { isOneLine, MAX_PATH_LENGTH } from "../types/is-record.js";
import { clamp, inRange, type Range } from "./clamp.js";
import { PORT_RANGE, configPort } from "./integration-targets.js";
import { isSafeKey } from "./safe-key.js";

/** A `#rrggbb` colour, either case. */
export function isHex6(v: unknown): v is string {
  return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v);
}

/** An icon-colour or icon-glyph key: an id or a tool path, never a prototype name. */
export function isIconKey(key: string): boolean {
  return /^[A-Za-z0-9/_-]{1,64}$/.test(key) && isSafeKey(key);
}

/** An icon colour as stored: lowercase `#rrggbb` (the setter lowercases first). */
export const ICON_COLOR = /^#[0-9a-f]{6}$/;

/** An icon glyph name. */
export const ICON_GLYPH = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

/** A caption channel colour, with or without its `#`. */
export const CAPTION_COLOR = /^#?[0-9a-f]{3,8}$/i;

/** The longest caption channel name a pick may be saved under. One already saved past it can still be cleared. */
export const MAX_CAPTION_CHANNEL = 64;

/** A caption colour as setCaptionChannelColor stores it: trimmed, with its `#`. */
export function normalizeCaptionColor(color: string): string {
  const c = color.trim();
  return c.startsWith("#") ? c : `#${c}`;
}

/** The longest keyword that starts the baptism testimonies by itself. */
export const MAX_TESTIMONY_KEYWORD = 80;

/** How many plan-note categories or teams the checklist may name, and how long each name
 *  may be: both lists ride every state broadcast and every backup. */
export const MAX_CHECKLIST_NAMES = 200;
export const MAX_CHECKLIST_NAME_LENGTH = 100;

/** Most service types the allowlist holds, and the longest id in it: a Planning
 *  Center id is a number of a few digits. POST /api/allowed-service-types and a
 *  restore both hold the list to these. */
export const MAX_SERVICE_TYPE_IDS = 500;
export const MAX_SERVICE_TYPE_ID = 64;

/** The sound-level metrics list a restore keeps. Nothing writes it since the
 *  list moved to each browser, so this only keeps an old or hand-edited file small. */
export const MAX_SPL_METRICS = 32;
export const MAX_SPL_METRIC = 64;

/**
 * The wireless metering interval's range. Under 100 ms is a busy loop that
 * floods the LAN with polls; over a minute, a pack going flat or out of range is
 * not seen for too long. Shure documents METER_RATE as five
 * digits, 100 to 99999 ms, for its MXA and SLX-D lines; the ceiling sits inside
 * that (unchecked against ULX-D, Axient and PSM, which take the same command).
 */
export const METER_RATE_MS = { min: 100, max: 60_000 } as const;

/**
 * A user-entered base URL: trimmed, `http://` when it names no scheme, no
 * trailing slash; null for blank. Null too for anything that is then not an
 * http or https URL, which the caller refuses.
 */
export function normalizeBaseUrl(url: string | null): string | null {
  if (!url) return null;
  let s = url.trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  return s.replace(/\/+$/, "");
}

/**
 * Whether a normalized base URL parses as http or https with a host, and has no
 * `@` anywhere. This one goes on the connect QR code and into every display
 * link, so a password in it would be handed to everyone who scans. hasUserinfo
 * alone is not enough: normalizeBaseUrl puts `http://` in front of a mistyped
 * scheme, so `https:/admin:pw@host` parses with `https` as the host and the
 * password in the path. No address anyone reaches this server by has an `@`.
 */
export function isHttpBaseUrl(url: string): boolean {
  if (url.includes("@")) return false;
  try {
    const u = new URL(url);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "";
  } catch {
    // Not a URL at all: that is the answer, not a swallowed failure.
    return false;
  }
}

export function clampAutoUpdateHour(hour: number): number {
  return clamp(Math.round(hour), 0, 23);
}

export function clampAutoUpdateDay(day: number | null): number | null {
  return day == null ? null : clamp(Math.round(day), 0, 6);
}

/** Reconnect-schedule minutes, each into its own range. */
export const RECONNECT_RANGES = { leadMin: [0, 1440], tailMin: [0, 1440], dormantMin: [1, 1440] } as const;

/** Attendance capture windows, in minutes. */
export const TAPER_RANGES = { preMin: [0, 240], postMin: [0, 240] } as const;

/** Every numeric field `ranges` names, rounded and clamped; the rest as given. */
export function clampFields<T extends object>(value: T, ranges: Record<string, readonly [number, number]>): T {
  const out = { ...value } as Record<string, unknown>;
  for (const [field, [lo, hi]] of Object.entries(ranges)) {
    if (typeof out[field] === "number") out[field] = clamp(Math.round(out[field] as number), lo, hi);
  }
  return out as T;
}

export function clampOscFeedbackPort(port: number): number {
  return clamp(Math.floor(port), 1, 65535);
}

/**
 * Planning Center's refresh interval, `refreshIntervalMin`, in minutes. Its menu
 * offers 5 to 120; a save or a restore takes a minute to a day.
 */
export const PCO_REFRESH_MIN = { min: 1, max: 1440 } as const;

/** A refreshIntervalMin as minutes: a whole number, or the digits the menu sends. NaN otherwise. */
function refreshMinutes(v: unknown): number {
  if (typeof v === "number") return Number.isInteger(v) ? v : NaN;
  return typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
}

/** A port field that is set must be a whole number from 1 to 65535. Unset (null or "") is allowed. */
function portProblem(field: string, v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  return configPort(v) === null ? `${field} must be a whole number from ${PORT_RANGE.min} to ${PORT_RANGE.max}` : null;
}

/** Why an integration's config cannot be saved, or null. Planning Center's
 *  refreshIntervalMin is held to a range (unset, null or "", runs at 60); any
 *  `port`, and each ProPresenter instance's, to a real port number. */
export function integrationConfigProblem(id: string, config: Record<string, unknown>): string | null {
  const port = portProblem("port", config.port);
  if (port) return port;
  if (id === "propresenter" && Array.isArray(config.instances)) {
    for (const [i, inst] of config.instances.entries()) {
      const p = inst && typeof inst === "object" ? portProblem(`instances[${i}].port`, (inst as Record<string, unknown>).port) : null;
      if (p) return p;
    }
  }
  if (id !== "planning-center" || !Object.hasOwn(config, "refreshIntervalMin")) return null;
  const v = config.refreshIntervalMin;
  if (v === null || v === "") return null;
  const n = refreshMinutes(v);
  return inRange(PCO_REFRESH_MIN, n)
    ? null
    : `refreshIntervalMin must be a whole number of minutes, ${PCO_REFRESH_MIN.min} to ${PCO_REFRESH_MIN.max}`;
}

/** A number as a backup may hold one, whatever a route once took: a finite
 *  number, or a numeric string with an optional sign and fraction. NaN otherwise. */
export function storedNumber(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  return typeof v === "string" && /^\s*[-+]?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
}

/** What a stored number comes to in `range`: rounded and clamped, with whether
 *  that changed what was stored, or left out when it is not a number at all. */
export type HeldNumber = { kind: "left-out" } | { kind: "held"; value: number; changed: boolean };

export function holdStoredNumber(v: unknown, range: Range): HeldNumber {
  const n = storedNumber(v);
  if (Number.isNaN(n)) return { kind: "left-out" };
  const value = clamp(Math.round(n), range.min, range.max);
  return { kind: "held", value, changed: value !== v };
}

export function clampMeterRate(ms: number): number {
  return clamp(Math.floor(ms), METER_RATE_MS.min, METER_RATE_MS.max);
}

/** The automatic-backup schedule as setSchedule stores it. */
/**
 * A backup destination a save takes: blank (the data directory), or an absolute
 * path of one line within MAX_PATH_LENGTH. A relative one would resolve against
 * wherever the server was started from, which moves with the service manager.
 */
export function isBackupDestination(d: string): boolean {
  if (!isOneLine(d, MAX_PATH_LENGTH)) return false;
  const trimmed = d.trim();
  return trimmed === "" || path.isAbsolute(trimmed);
}

export function clampSchedule<S extends { intervalDays?: number; keep?: number; destination?: string }>(s: S): S {
  const out = { ...s };
  if (out.intervalDays != null) out.intervalDays = clamp(Math.round(out.intervalDays), 1, 365);
  if (out.keep != null) out.keep = clamp(Math.round(out.keep), 1, 100);
  if (out.destination != null) out.destination = out.destination.trim();
  return out;
}
