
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
/**
 * How long to hold off when the server says the bucket is empty but not when it
 * refills. The measured refill was about twenty seconds; this is the fallback for
 * a response that omits `X-RateLimit-Reset`, not a belief about the quota.
 */
const DEFAULT_RESET_MS = 20_000;
/** Ceiling on a hold-off, however long the server asks for. A quota reading that
 *  is wrong, or a Retry-After from a box with a bad clock, must not take the
 *  occupancy off the air for the rest of a service. */
const MAX_HOLD_MS = 5 * 60_000;
/** Headers, spelled as they appear on the wire. `Headers.get` is case-insensitive. */
const LIMIT_HEADER = "X-RateLimit-Limit";
const REMAINING_HEADER = "X-RateLimit-Remaining";
const RESET_HEADER = "X-RateLimit-Reset";

/** A header as a finite non-negative number, or null. */
function num(raw: string | null): number | null {
  if (raw === null) return null;
  const t = raw.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Numeric reset values use magnitude to distinguish epoch milliseconds, epoch seconds and relative seconds. */
export function resetDelayMs(raw: string | null, now: number): number | null {
  const n = num(raw);
  if (n === null) {
    // Not a number — it may still be the HTTP-date form Retry-After allows.
    return retryAfterMs(raw, now, MAX_HOLD_MS);
  }
  if (n >= 1e12) return clampHold(n - now);
  return clampHold(n >= 1e9 ? n * 1000 - now : n * 1000);
}

function clampHold(ms: number): number {
  return Math.min(Math.max(0, ms), MAX_HOLD_MS);
}

/** What the server last said about the quota. All fields optional: a response
 *  carrying none of the headers must not be read as a quota of zero. */
export interface SafeSpaceQuota {
  limit: number | null;
  remaining: number | null;
  /** Requests spent by the last call, MEASURED from consecutive remainings — null
   *  until two responses have carried the header. */
  cost: number | null;
}

/** One reading, or the reason there is not one. */
export type SafeSpaceReading =
  /** A number the endpoint actually returned. */
  | { kind: "ok"; occupancy: number }
  /**
   * The endpoint answered 200 with nothing usable — an empty body, or text that
   * is not an integer. UNKNOWN, never zero, and expected about one time in six,
   * so a caller must not treat one of these as a fault.
   */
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

/**
 * The live-occupancy endpoint for one space, with the quota the server reports.
 *
 * Stateful only about the quota — the last good VALUE is the caller's business,
 * because the caller is the one that knows what to fall back to.
 */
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
      // The URL carries the space id and fetch errors quote causes, so this
      // message is redacted before it can reach anyone.
      return { kind: "failed", why: redact(String(err), spaceId), status: null };
    }

    this.observe(res.headers, now);

    if (res.status === 429) {
      // The LONGER of the two. observe() has already run and may have taken a
      // hold from X-RateLimit-Reset; overwriting it with Retry-After meant a 429
      // carrying `X-RateLimit-Reset: 120` and no Retry-After got twenty seconds.
      const after = resetDelayMs(res.headers.get("retry-after"), now) ?? DEFAULT_RESET_MS;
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
      // The server says the bucket cannot pay for another request, and it also
      // says when it refills. Believe both.
      if (remaining < (this.cost ?? 1)) {
        this.holdUntil = now + (resetDelayMs(headers.get(RESET_HEADER), now) ?? DEFAULT_RESET_MS);
      }
    }
  }
}
