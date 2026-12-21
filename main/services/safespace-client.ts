
import { pinToOrigin } from "./pinned-origin.js";
import { retryAfterMs } from "./retry-after.js";
import { scrub } from "./scrub.js";

/** Host serving the raw live-occupancy value. */
const BASE = "https://app.safespace.io/api/raw-data/live-occupancy";
const ORIGIN = new URL(BASE).origin;

declare const SAFESPACE_URL: unique symbol;
/** A live-occupancy URL for one space, the only kind the fetch below sends. Made
 *  only by `safeSpaceUrl`; a plain string does not type-check at the fetch. */
export type SafeSpaceUrl = string & { readonly [SAFESPACE_URL]: true };

export function safeSpaceUrl(spaceId: string): SafeSpaceUrl {
  return `${BASE}/${encodeURIComponent(spaceId)}` as SafeSpaceUrl;
}

export function safeSpaceFetch(url: SafeSpaceUrl, init: RequestInit): Promise<Response> {
  return fetch(pinToOrigin(ORIGIN, url, "safespace"), init);
}

/** SafeSpace answers sub-second; anything past this is a fault, not slowness. */
const REQUEST_TIMEOUT_MS = 8_000;
/** Hold-off fallback when a response omits `X-RateLimit-Reset`. */
const DEFAULT_RESET_MS = 20_000;
/** Ceiling on any hold-off, so a bad quota or clock cannot take occupancy off the air for a service. */
const MAX_HOLD_MS = 5 * 60_000;
/** Headers, spelled as they appear on the wire. `Headers.get` is case-insensitive. */
const LIMIT_HEADER = "X-RateLimit-Limit";
const REMAINING_HEADER = "X-RateLimit-Remaining";
const RESET_HEADER = "X-RateLimit-Reset";

/** A header as a finite non-negative decimal number, or null. Not Number(): it
 *  reads "0x10" as 16 and "1e3" as 1000, and a header that is neither is not a quota. */
function num(raw: string | null): number | null {
  const t = raw?.trim();
  if (!t || !/^\d+(?:\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** Numeric reset values use magnitude to distinguish epoch milliseconds, epoch seconds and relative seconds. */
export function resetDelayMs(raw: string | null, now: number): number | null {
  const n = num(raw);
  if (n === null) {
    // May be an HTTP-date.
    return retryAfterMs(raw, now, MAX_HOLD_MS);
  }
  if (n >= 1e12) return clampHold(n - now);
  return clampHold(n >= 1e9 ? n * 1000 - now : n * 1000);
}

function clampHold(ms: number): number {
  return Math.min(Math.max(0, ms), MAX_HOLD_MS);
}

/** What the server last said about the quota; null when a response carried no headers, never zero. */
export interface SafeSpaceQuota {
  limit: number | null;
  remaining: number | null;
  /** Measured from consecutive remainings; null until two responses carried the header. */
  cost: number | null;
}

/** One reading, or the reason there is not one. */
export type SafeSpaceReading =
  /** A number the endpoint actually returned. */
  | { kind: "ok"; occupancy: number }
  /** 200 with nothing usable (empty or non-integer body). UNKNOWN, never zero, and common, so not a fault. */
  | { kind: "empty"; why: string }
  /** The request was refused or never completed. `kind` groups it for the log. */
  | { kind: "failed"; why: string; status: number | null }
  /** Nothing was asked, because the quota the SERVER reported says not to. */
  | { kind: "held"; why: string; untilMs: number };

/** A space id is the entire credential. Use redact() for every outward error. */
export function redact(text: string, spaceId: string | null): string {
  if (!spaceId) return scrub(text, 160);
  // Redact before scrub because truncation can split the id.
  const out = text.split(spaceId).join(PLACEHOLDER);
  // Fetch errors can quote the URL-encoded id.
  const encoded = encodeURIComponent(spaceId);
  return scrub(encoded === spaceId ? out : out.split(encoded).join(PLACEHOLDER), 160);
}

const PLACEHOLDER = "<space id>";

/** The live-occupancy endpoint for one space. Stateful only about the quota; the caller keeps the last good value. */
export class SafeSpaceClient {
  private limit: number | null = null;
  private remaining: number | null = null;
  private cost: number | null = null;
  /** No request before this instant, from a 429 or an exhausted bucket. */
  private holdUntil = 0;

  /** What the server last said. For the caller's diagnostics, not a decision. */
  quota(): SafeSpaceQuota {
    return { limit: this.limit, remaining: this.remaining, cost: this.cost };
  }

  forget(): void {
    this.limit = null;
    this.remaining = null;
    this.cost = null;
    this.holdUntil = 0;
  }

  async read(spaceId: string, now = Date.now()): Promise<SafeSpaceReading> {
    if (now < this.holdUntil) {
      return {
        kind: "held",
        why:
          `SafeSpace reported ${this.remaining ?? "?"} of ${this.limit ?? "?"} left, less than a ` +
          `request costs; waiting ${Math.round((this.holdUntil - now) / 1000)}s`,
        untilMs: this.holdUntil,
      };
    }
    let res: Response;
    try {
      res = await safeSpaceFetch(safeSpaceUrl(spaceId), {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // Fetch errors quote the URL, which carries the id.
      return { kind: "failed", why: redact(String(err), spaceId), status: null };
    }

    this.observe(res.headers, now);

    // Neither refusal reads its body, and an unread body holds the connection
    // until it is collected.
    if (!res.ok) await res.body?.cancel().catch(() => undefined);

    if (res.status === 429) {
      // Take the longer of Retry-After and any hold observe() already set from X-RateLimit-Reset.
      // Retry-After is delta-seconds or a date, never the epoch-magnitude forms X-RateLimit-Reset
      // may take, so it has its own reader.
      const after = retryAfterMs(res.headers.get("retry-after"), now, MAX_HOLD_MS) ?? DEFAULT_RESET_MS;
      const wait = Math.max(after, this.holdUntil - now);
      this.holdUntil = now + wait;
      return {
        kind: "failed",
        why: `HTTP 429 — waiting ${Math.round(wait / 1000)}s`,
        status: 429,
      };
    }
    if (!res.ok) return { kind: "failed", why: `HTTP ${res.status}`, status: res.status };

    let body: string;
    try {
      body = await res.text();
    } catch (err) {
      return { kind: "failed", why: redact(String(err), spaceId), status: res.status };
    }

    const text = body.trim();
    // An empty body means unknown occupancy even though Number would coerce it to zero.
    if (text === "") return { kind: "empty", why: "the response body was empty" };
    const n = Number(text);
    if (!Number.isFinite(n) || n < 0) {
      return { kind: "empty", why: `the response was not a count (${redact(text, spaceId)})` };
    }
    return { kind: "ok", occupancy: Math.round(n) };
  }

  /** Measure cost from consecutive Remaining values rather than assuming a request costs one unit. */
  private observe(headers: { get(name: string): string | null }, now: number): void {
    const limit = num(headers.get(LIMIT_HEADER));
    if (limit !== null) this.limit = limit;
    const remaining = num(headers.get(REMAINING_HEADER));
    if (remaining !== null) {
      if (this.remaining !== null && this.remaining > remaining) {
        this.cost = this.remaining - remaining;
      }
      this.remaining = remaining;
      // The bucket cannot pay for another request; hold until it refills.
      if (remaining < (this.cost ?? 1)) {
        this.holdUntil = now + (resetDelayMs(headers.get(RESET_HEADER), now) ?? DEFAULT_RESET_MS);
      }
    }
  }
}
