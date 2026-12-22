// POST /api/log/client sends browser failures to /log.
// Use it for individual failures only.
// Scrubbing prevents forged lines, and the rate limit keeps a spinning client from flooding the log.

import { scrub } from "../scrub.js";
import { type RouteCtx, error, json, readJsonObject } from "./context.js";

/** A short tag the log page can filter on. */
const TAG = /^[a-z][a-z0-9-]{0,23}$/;

const MAX_MESSAGE = 300;

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 10;

/** A Map because the key is request-controlled. */
const seen = new Map<string, { count: number; until: number }>();

/** The LAN address is for rate limiting only and never enters the log. */
function clientKey(c: RouteCtx): string {
  return c.req.socket?.remoteAddress ?? "unknown";
}

/** The first refusal logs once so throttled silence is explained. */
function allow(key: string, now: number): { ok: boolean; firstRefusal: boolean } {
  const hit = seen.get(key);
  if (!hit || now >= hit.until) {
    seen.set(key, { count: 1, until: now + WINDOW_MS });
    return { ok: true, firstRefusal: false };
  }
  hit.count += 1;
  if (hit.count <= MAX_PER_WINDOW) return { ok: true, firstRefusal: false };
  return { ok: false, firstRefusal: hit.count === MAX_PER_WINDOW + 1 };
}

/** Reset process-global counters between tests. */
export function resetClientLogLimits(): void {
  seen.clear();
}

export async function clientLogRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method } = c;
  if (method !== "POST" || pathname !== "/api/log/client") return;

  const body = await readJsonObject(req);
  const tag = typeof body.tag === "string" ? body.tag : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!TAG.test(tag)) {
    error(res, "body.tag must be a short lower-case tag, e.g. \"history\"");
    return;
  }
  if (!message) {
    error(res, "body.message (a non-empty string) required");
    return;
  }

  const { ok, firstRefusal } = allow(clientKey(c), Date.now());
  if (!ok) {
    if (firstRefusal) {
      console.warn(`[${scrub(tag)}] a browser is logging faster than this route accepts; the rest of the minute is dropped`);
    }
    // A 429 tells the client to stop sending.
    error(res, "too many client log lines; try again shortly", 429);
    return;
  }

  // Use warn so a browser cannot claim the server raised an error.
  console.warn(`[${scrub(tag)}] ${scrub(message.slice(0, MAX_MESSAGE), MAX_MESSAGE)}`);
  json(res, { ok: true });
}
