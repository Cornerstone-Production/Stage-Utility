// Vea refreshes about every 78 seconds. Polling every 15 seconds limits added lag, with a 10-second floor.
// Use space totals for the building when available and fall back to zones.
// Carry day aggregates for up to ten minutes on failure. Read them on each poll because they include attendance.
// Give each instance its own API client because a mint invalidates the preceding token. Retrying 401 on the same token and spacing mints prevents an exchange storm.
// A SafeSpace id is a bearer capability and must stay out of logs.
// Fast attendance advances the last published count from a zone anchor. mainPollInFlight prevents a second read in the same timer sweep.

import { clockOf, zonedDateKey } from "./app-timezone.js";
import { errorMessage } from "./errors.js";
import { DEFAULT_SETTLE_MS, OutageLog } from "./repeat-log.js";
import { redact, SafeSpaceClient, type SafeSpaceReading } from "./safespace-client.js";
import { scrub } from "./scrub.js";
import { Ticker, type TickOutcome } from "./ticker.js";
import type { PeopleCountDTO, PeopleHistoryPoint, PeopleZoneCount } from "../types/stage.js";
import { broadcast } from "./broadcaster.js";
import { StatusIntegration } from "./integration-base.js";
import { pinToOrigin } from "./pinned-origin.js";
import { retryAfterMs } from "./retry-after.js";
import { parseJsonResponse } from "./parse-json.js";


const AUTH_URL = "https://auth.sensourceinc.com/oauth/token";
const API_BASE = "https://vea.sensourceinc.com/api";
const AUTH_ORIGIN = new URL(AUTH_URL).origin;
const API_ORIGIN = new URL(API_BASE).origin;

declare const SENSOURCE_AUTH_URL: unique symbol;
declare const SENSOURCE_API_URL: unique symbol;
/** The token endpoint, the only URL the client id and secret are sent to. Made
 *  only by `senSourceAuthUrl`; a plain string does not type-check at the fetch. */
export type SenSourceAuthUrl = string & { readonly [SENSOURCE_AUTH_URL]: true };
/** A Vea API URL, the only kind the bearer token is sent to. Made only by
 *  `senSourceApiUrl`. */
export type SenSourceApiUrl = string & { readonly [SENSOURCE_API_URL]: true };

export function senSourceAuthUrl(): SenSourceAuthUrl {
  return AUTH_URL as SenSourceAuthUrl;
}

/** `path` is the code's own, with a leading slash and any query already encoded. */
export function senSourceApiUrl(path: string): SenSourceApiUrl {
  return `${API_BASE}${path}` as SenSourceApiUrl;
}

/**
 * The ONLY request to Vea's token host: it carries the API client id and secret.
 * The origin is re-pinned here, at the point the credential is attached, so it
 * holds even if a future caller hands over a URL that went around the brand. The
 * other fetch in this file is `veaFetch`, for the API host; the guard in
 * pinned-fetch-sites.test.ts lists both.
 */
export function senSourceAuthFetch(url: SenSourceAuthUrl, init: RequestInit): Promise<Response> {
  return fetch(pinToOrigin(AUTH_ORIGIN, url, "sensource"), init);
}

/** The ONLY request to the Vea API host: it carries the bearer token. */
export function veaFetch(url: SenSourceApiUrl, init: RequestInit): Promise<Response> {
  return fetch(pinToOrigin(API_ORIGIN, url, "sensource"), init);
}
const REQUEST_TIMEOUT_MS = 15000;
/** Refresh the token this far before it actually expires. */
const TOKEN_SKEW_MS = 60_000;
/** Poll cadence while something is watching, and the floor the poller enforces.
 *  Exported because the settings descriptor and the config reader must offer the
 *  same numbers: a form advertising a default the poller does not use gives an
 *  operator who never opened the panel a different rate from the one shown. */
export const DEFAULT_POLL_SECONDS = 15;
export const MIN_POLL_SECONDS = 10;
/** Rolling trend buffer size — ~3h at HISTORY_MIN_GAP_MS spacing. */
const HISTORY_CAP = 240;
/** Trend graph sample spacing is independent of the poll rate. */
const HISTORY_MIN_GAP_MS = 45_000;
/** Poll rate when no display is watching the people count. The configured rate
 *  is for a live service; between them nobody is reading it. */
const IDLE_POLL_MS = 60_000;
/** How stale a carried-forward set of day aggregates may get before the poll
 *  publishes nulls instead. Long enough to ride out a run of rejected requests,
 *  short enough that a display never shows a peak from a different hour. */
const DAY_AGGREGATE_STALE_MS = 10 * 60_000;
/** Pause before re-issuing a request Vea answered with 401. */
const RETRY_401_DELAY_MS = 500;
/** A token rejected sooner than this after it was minted did not expire —
 *  something else invalidated it. See noteSharedClientSuspicion. */
const FRESH_TOKEN_MS = 60_000;
/** Floor between two client-credentials exchanges, whatever else happens. This
 *  is the hard stop on the mint/invalidate loop two instances sharing one API
 *  client fall into: neither can ask faster than this however often it is
 *  rejected. */
const MIN_EXCHANGE_GAP_MS = 30_000;
/** How long to hold off the exchange after a 429 that names no Retry-After.
 *  Longer than the poll, so the next poll cannot simply ask again. */
const EXCHANGE_RATE_LIMIT_MS = 60_000;
/** Cap a server-directed exchange pause so an oversized Retry-After cannot hold the poller indefinitely. */
const RETRY_AFTER_MAX_MS = 15 * 60_000;
/** The shared-API-client warning describes a condition that lasts until an
 *  operator changes something, so it is written at most this often. */
const SHARED_CLIENT_LOG_GAP_MS = 60 * 60_000;
/** Vea can alternate good and bad responses, so recovery needs several clean polls. */
const SETTLE_POLLS = 4;

/** SafeSpace has its own cadence because Vea refreshes more slowly. */
export const SAFESPACE_DEFAULT_POLL_SECONDS = 10;
export const SAFESPACE_MIN_POLL_SECONDS = 10;
/** Hold the last value for roughly one vendor refresh before falling back. */
const SAFESPACE_HOLD_MS = 60_000;
/** Keep the form interval within the hold window so a healthy source does not expire between reads. */
export const SAFESPACE_MAX_POLL_SECONDS = SAFESPACE_HOLD_MS / 1000;

/** The settle window for a poller ticking every `sec` seconds, which the caller
 *  has already floored — the two pollers in this file have different floors. */
function settleWindowMs(sec: number): number {
  return Math.max(DEFAULT_SETTLE_MS, SETTLE_POLLS * sec * 1000);
}

/** HTTP 401 and friends, carrying the status and body so a caller can tell an
 *  auth rejection from a network fault without parsing the message. */
class SenSourceHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
    /** Keep the token generation because the error can reach /log. */
    readonly tokenId = 0,
  ) {
    super(`SenSource ${path} → HTTP ${status}`);
    this.name = "SenSourceHttpError";
  }
}

/** The 401 in a settled result, or null — the shape the poll's token verdict is
 *  read from. Anything else (a 500, a timeout, a success) is not a token fact. */
function as401(r: PromiseSettledResult<unknown>): SenSourceHttpError | null {
  if (r.status !== "rejected") return null;
  return r.reason instanceof SenSourceHttpError && r.reason.status === 401 ? r.reason : null;
}


const OFFLINE: PeopleCountDTO = {
  connected: false,
  updatedAt: null,
  total: { attendance: null, occupancy: null },
  zones: [],
};

/**
 * What one Vea poll did, which is what its next delay is chosen from.
 *
 * Three values, not two: a tick that DEFERRED is not a tick that failed, and
 * only the failed one may step the back-off. Conflating them is how a Test
 * connection pressed twice would have pushed the poll interval out
 * exponentially while Vea was answering perfectly.
 */
type PollOutcome = "ok" | "failed" | "skip";

export interface SenSourceConfig {
  clientId: string | null;
  clientSecret: string | null;
  /** Optional static token — used directly if present, skipping the exchange. */
  apiToken: string | null;
  pollSeconds: number;
  /** Unset uses pollSeconds. */
  attendancePollSeconds: number;
  /** Restrict to a single location (null = all the client can see). */
  locationId: string | null;
  /** Restrict to specific zones (empty = all zones for the location). */
  zoneIds: string[];
  /** The id is a bearer capability and stays out of snapshots. */
  safeSpaceId: string | null;
  /** Enabled without an id means the credential did not travel. */
  safeSpaceEnabled: boolean;
  safeSpacePollSeconds: number;
}

interface VeaLocation {
  locationId: string;
  name: string;
}

export interface VeaZone {
  zoneId: string;
  name: string;
  /** Parent location, resolved via sensor→site→location (zones carry no locationId). */
  locationId: string | null;
}

export interface VeaSpace {
  spaceId: string;
  name: string;
  /** Parent location (spaces DO carry locationId — used to scope by location). */
  locationId: string | null;
  /** Configured maximum capacity for the space (for the % of capacity metric). */
  maxCapacity: number | null;
}

export interface SpaceOccupancy {
  /** Building "in the room now" = Σ(sumins − sumouts) over the spaces, clamped ≥0. */
  occupancy: number;
  /** Building "entered today" = Σ sumins. */
  attendance: number;
  /** Today's peak occupancy across the spaces (Vea's authoritative max). */
  peak: number;
  /** Today's lowest occupancy across the spaces. */
  min: number;
  /** Today's mean occupancy (Σ per-space avg — exact for one space). */
  avg: number;
  /** How many space rows contributed (0 → caller should fall back to zone traffic). */
  spaces: number;
}

/** Coerce a number OR a numeric string (Vea returns avgoccupancy as a string). */
function numLoose(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Net the space-occupancy rows into a building total. `allow` (space ids) scopes
 *  client-side; empty/undefined sums every returned space. peak/min/avg are summed
 *  across spaces (exact for a single space — the common case; an approximation for
 *  multiple spaces since per-space extrema occur at different times). Exported for tests. */
export function reduceSpaceOccupancy(rows: unknown[], allow?: Set<string> | null): SpaceOccupancy {
  let ins = 0;
  let outs = 0;
  let peak = 0;
  let min = 0;
  let avg = 0;
  let spaces = 0;
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const row = r as Record<string, unknown>;
    const id = typeof row.spaceId === "string" ? row.spaceId : typeof row.entityId === "string" ? row.entityId : null;
    if (!id) continue;
    if (allow && allow.size > 0 && !allow.has(id)) continue;
    ins += num(row.sumins) ?? 0;
    outs += num(row.sumouts) ?? 0;
    peak += num(row.maxoccupancy) ?? 0;
    min += num(row.minoccupancy) ?? 0;
    avg += numLoose(row.avgoccupancy) ?? 0;
    spaces++;
  }
  return {
    occupancy: Math.max(0, Math.round(ins - outs)),
    attendance: Math.max(0, Math.round(ins)),
    peak: Math.max(0, Math.round(peak)),
    min: Math.max(0, Math.round(min)),
    avg: Math.max(0, Math.round(avg)),
    spaces,
  };
}

/** Vea's *live* tracked occupancy = the newest minute bucket per space, summed
 *  (each clamped ≥0). This matches the Vea dashboard's "Most Recent Occupancy",
 *  which clamps every sensor at ≥0 — so a door that logs more exits than entries
 *  never drives the room negative. The day-net Σins−Σouts DOES go negative on such
 *  a door, under-counting a multi-door room (one room, many entrances). `allow`
 *  (space ids) scopes client-side. Returns null when no usable minute row exists so
 *  the caller can fall back to the day-net. Exported for tests. */
export function latestSpaceOccupancy(rows: unknown[], allow?: Set<string> | null): number | null {
  // Keep the newest row per space (don't assume the API returns them sorted).
  const latest = new Map<string, { t: string; occ: number }>();
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const row = r as Record<string, unknown>;
    const id = typeof row.spaceId === "string" ? row.spaceId : typeof row.entityId === "string" ? row.entityId : null;
    if (!id) continue;
    if (allow && allow.size > 0 && !allow.has(id)) continue;
    const t =
      typeof row.recordDate_minute_1 === "string"
        ? row.recordDate_minute_1
        : typeof row.recordDate === "string"
          ? row.recordDate
          : "";
    const occ = num(row.maxoccupancy) ?? numLoose(row.avgoccupancy) ?? 0;
    const cur = latest.get(id);
    if (!cur || t > cur.t) latest.set(id, { t, occ });
  }
  if (latest.size === 0) return null;
  let sum = 0;
  for (const v of latest.values()) sum += Math.max(0, v.occ);
  return Math.max(0, Math.round(sum));
}

/** Vea's static + occupancy endpoints wrap rows in `{ results: [...] }`, but a few
 *  (older /location responses) return a bare array. Tolerate both. */
function asRows(data: unknown): Record<string, unknown>[] {
  const arr = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { results?: unknown }).results)
      ? (data as { results: unknown[] }).results
      : [];
  return arr.filter((r): r is Record<string, unknown> => !!r && typeof r === "object");
}

/** Probe the handful of field names Vea has used for a zone's parent location. */
function probeLocationId(z: Record<string, unknown>): string | null {
  const direct = z.locationId ?? z.location_id ?? z.parentId ?? z.parent_id;
  if (typeof direct === "string" && direct) return direct;
  const nested = z.location;
  if (nested && typeof nested === "object") {
    const id = (nested as Record<string, unknown>).locationId ?? (nested as Record<string, unknown>).id;
    if (typeof id === "string" && id) return id;
  }
  return null;
}

/** Zone-list cache TTL — zones change rarely, the poll runs every ~45s. */
const ZONES_TTL_MS = 5 * 60_000;

export interface ReducedTraffic {
  zones: PeopleZoneCount[];
  /** Raw building-wide sums across all zones (for the correct total occupancy). */
  totalIns: number;
  totalOuts: number;
}

/** Sum a day's traffic rows into per-zone attendance/occupancy + building totals.
 *  Tolerant of both the detailed (`ins`/`outs`) and grouped (`sumins`/`sumouts`)
 *  response shapes, and of rows that omit the zone name. When `allow` is given,
 *  only those zone ids contribute — this is how scoping is enforced, since the Vea
 *  `/data/traffic` endpoint has no working location/zone filter param (we always
 *  request every zone and narrow client-side). Exported for unit tests. */
export function reduceTraffic(rows: unknown[], allow?: Set<string> | null): ReducedTraffic {
  const byZone = new Map<string, { name: string; ins: number; outs: number }>();
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const row = r as Record<string, unknown>;
    const id =
      typeof row.zoneId === "string"
        ? row.zoneId
        : typeof row.entityId === "string"
          ? row.entityId
          : null;
    if (!id) continue;
    if (allow && allow.size > 0 && !allow.has(id)) continue;
    const ins = num(row.sumins) ?? num(row.ins) ?? 0;
    const outs = num(row.sumouts) ?? num(row.outs) ?? 0;
    const name = typeof row.name === "string" && row.name ? row.name : null;
    const cur = byZone.get(id) ?? { name: id, ins: 0, outs: 0 };
    cur.ins += ins;
    cur.outs += outs;
    if (name) cur.name = name;
    byZone.set(id, cur);
  }
  let totalIns = 0;
  let totalOuts = 0;
  const zones = [...byZone.entries()].map(([id, z]) => {
    totalIns += z.ins;
    totalOuts += z.outs;
    return {
      id,
      name: z.name,
      attendance: Math.max(0, Math.round(z.ins)),
      // Per-zone net (for single-zone objects). The BUILDING total is computed
      // from raw sums below — NOT by summing these clamped per-zone values, which
      // would over-count when people enter one door and leave another.
      occupancy: Math.max(0, Math.round(z.ins - z.outs)),
    };
  });
  return { zones, totalIns, totalOuts };
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Zone-derived attendance for one /data/traffic result: Σ ins, clamped ≥0.
 *  Shared by buildDto and the fast attendance read (readAttendance) so the two
 *  can never compute "what the doors saw today" two different ways. Exported
 *  for tests, like the reducers above it. */
export function zoneAttendanceOf(reduced: ReducedTraffic): number {
  return Math.max(0, Math.round(reduced.totalIns));
}

function buildDto(reduced: ReducedTraffic, updatedAt: string): PeopleCountDTO {
  // Building totals from RAW sums: occupancy nets entries against exits across all
  // zones (so a multi-door room reads ~0 when everyone who entered has left),
  // clamped ≥0 once at the building level. Attendance = total entries today.
  const attendance = zoneAttendanceOf(reduced);
  const occupancy = Math.max(0, Math.round(reduced.totalIns - reduced.totalOuts));
  // peak/min/avg are only available from the space endpoint (the poll overrides
  // total when a space exists); the zone-traffic fallback leaves them null.
  return {
    connected: true,
    updatedAt,
    total: { attendance, occupancy, peak: null, min: null, avg: null, capacity: null },
    zones: reduced.zones,
  };
}

class SenSourceService extends StatusIntegration<PeopleCountDTO> {
  private cfg: SenSourceConfig | null = null;

  private token: string | null = null;
  private tokenExpiresAt = 0;
  /** Share the exchange among parallel poll requests. */
  private authInFlight: Promise<string> | null = null;

  private lastCountSig: string | null = null;
  private history: PeopleHistoryPoint[] = [];
  private zonesCache: { at: number; zones: VeaZone[] } | null = null;
  private spacesCache: { at: number; spaces: VeaSpace[] } | null = null;
  /** Carry the last successful day aggregates through short failures. */
  private carriedDay: {
    peak: number;
    min: number;
    avg: number;
    capacity: number | null;
    attendance: number;
    zoneAttendance: number;
    at: number;
    /** Drop carried figures when the app's calendar day changes. */
    dateKey: string;
  } | null = null;
  /** Each poller needs its own outage log because a log has one settle window. */
  private readonly outages = new OutageLog(settleWindowMs(DEFAULT_POLL_SECONDS));
  private readonly safeSpaceOutages = new OutageLog(
    settleWindowMs(SAFESPACE_DEFAULT_POLL_SECONDS),
  );
  private readonly safeSpace = new SafeSpaceClient();
  private safeSpaceAt: { occupancy: number; at: number } | null = null;
  /** Fall back to this Vea count when SafeSpace goes stale. */
  private veaOccupancy: number | null = null;
  private safeSpaceInFlight = false;
  private testing = false;
  private safeSpacePolledIdle = false;
  private readonly safeSpaceTicker = new Ticker<SafeSpaceReading | "skip">({
    tick: () => this.readSafeSpace(),
    nextDelayMs: (r) => this.safeSpaceDelayMs(r),
    // While testing, cfg holds the unsaved form, so wanted() must keep the timer alive.
    wanted: () => this.running && (this.testing || !!this.cfg?.safeSpaceId),
    generation: () => this.pollEpoch,
  });
  private attendanceInFlight = false;
  /** Set before the first await to stop a same-sweep fast attendance read. */
  private mainPollInFlight = false;
  private attendancePolledIdle = false;
  private readonly attendanceTicker = new Ticker({
    tick: () => this.readAttendance(),
    nextDelayMs: () => this.attendanceDelayMs(),
    // During Test, cfg may temporarily change the cadence.
    wanted: () => this.running && (this.testing || this.attendanceIsFaster()),
    generation: () => this.pollEpoch,
  });
  private readonly attendanceOutages = new OutageLog(settleWindowMs(DEFAULT_POLL_SECONDS));
  /** The fast read advances the main cycle's published attendance from this anchor. */
  private attendanceAnchor: { published: number; zoneAttendance: number } | null = null;
  private tokenIssuedAt = 0;
  /** Identify requests by generation without retaining token text in errors. */
  private tokenGen = 0;
  private lastExchangeAt = 0;
  private exchangeBlockedUntil = 0;
  private lastSharedClientLogAt = 0;
  /** Discard the answer if configure() ran mid-poll. */
  private pollEpoch = 0;

  private polledIdle = false;

  private readonly pollTicker = new Ticker<PollOutcome>({
    tick: () => this.pollOnce(),
    nextDelayMs: (outcome) => this.pollDelayMs(outcome),
    wanted: () => this.running,
    generation: () => this.pollEpoch,
  });

  /** When the trend buffer last took a sample. Its own clock, not the poll's. */
  private lastHistoryAt = 0;

  /**
   * Add a building-total sample to the rolling trend buffer, no more often than
   * HISTORY_MIN_GAP_MS.
   *
   * The gate is a floor, not a ceiling: an operator who polls every five minutes
   * still gets a point every five minutes. It only stops a fast poll from
   * spending the fixed 240-point buffer on minutes instead of hours.
   *
   * Spacing is measured between the timestamps actually stored, not wall-clock
   * call times, so the gate and the graph agree on what "45s apart" means.
   */
  private appendHistory(dto: PeopleCountDTO): void {
    const parsed = Date.parse(dto.updatedAt ?? "");
    const at = Number.isFinite(parsed) ? parsed : Date.now();
    if (at - this.lastHistoryAt < HISTORY_MIN_GAP_MS) return;
    this.lastHistoryAt = at;
    this.history.push({
      t: dto.updatedAt!,
      attendance: dto.total.attendance ?? 0,
      occupancy: dto.total.occupancy ?? 0,
    });
    if (this.history.length > HISTORY_CAP) this.history.splice(0, this.history.length - HISTORY_CAP);
  }

  /**
   * Something started needing counts — poll now rather than finishing the wait.
   *
   * The idle gate decides the cadence at the END of each poll, so a consumer
   * appearing just after one was scheduled waits out the full idle minute. That
   * is exactly what happens at the start of a service: the recorder opens its
   * record on a live tick, and the first sample of the pre-service arrival ramp
   * — the steepest part of the curve, and the part an operator watches — could
   * be up to a minute stale, with the graph drawing a flat lead-in that never
   * happened.
   *
   * Only pre-empts an IDLE wait. A poll already scheduled at the service
   * cadence is close enough, and cancelling it would let a flapping consumer
   * poll faster than the operator's configured rate — the thing the gate's
   * `Math.max` exists to prevent.
   */
  pollNowIfIdle(): void {
    if (!this.running || !this.inDemand) return;
    // THREE tickers now, so three gates. The SafeSpace and attendance readings
    // have the same problem — each one's next tick is up to a minute out and
    // the number it holds is what the arriving consumer is about to read — but
    // neither can be gated on `polledIdle`, which belongs to the Vea poll and is
    // false whenever the Vea interval alone is 60s or more. Gated on its own
    // flag each pre-empts an IDLE wait only, so a flapping consumer still cannot
    // read either faster than its configured rate.
    //
    // No "is SafeSpace even on" check here any more: each ticker's own
    // `wanted()` answers that, in one place, for every caller that arms it.
    if (this.safeSpacePolledIdle) {
      this.safeSpacePolledIdle = false;
      this.safeSpaceTicker.arm(0);
    }
    if (this.attendancePolledIdle) {
      this.attendancePolledIdle = false;
      this.attendanceTicker.arm(0);
    }
    if (!this.polledIdle) return;
    this.polledIdle = false;
    console.log("[sensource] a consumer arrived — polling now rather than waiting out the idle interval");
    this.pollTicker.arm(0);
  }

  constructor() {
    super("sensource", "people:count", OFFLINE);
  }

  /** Polls on a fixed interval rather than reconnecting with back-off, so the
   *  base's retry timer is unused here — connect() is one poll. */
  protected get configured(): boolean {
    return !!this.cfg && (!!this.cfg.apiToken || (!!this.cfg.clientId && !!this.cfg.clientSecret));
  }

  configure(cfg: SenSourceConfig): void {
    this.cfg = cfg;
    this.resetAuth();
    this.resetReport();
    this.zonesCache = null;
    this.spacesCache = null;
    this.carriedDay = null;
    this.outages.forget();
    this.outages.settleAfter(settleWindowMs(this.veaSeconds()));
    this.safeSpace.forget();
    this.safeSpaceAt = null;
    this.veaOccupancy = null;
    this.safeSpaceOutages.forget();
    this.safeSpaceOutages.settleAfter(settleWindowMs(this.safeSpaceSeconds()));
    this.attendanceOutages.forget();
    this.attendanceOutages.settleAfter(settleWindowMs(this.attendanceSeconds()));
    this.attendanceAnchor = null;
    this.lastExchangeAt = 0;
    this.exchangeBlockedUntil = 0;
    this.lastSharedClientLogAt = 0;
    this.pollEpoch++;
    // Report here because start() returns early without Vea credentials.
    if (this.safeSpaceState() === "no-id") {
      console.warn(
        "[sensource] SafeSpace is switched on but no space ID is stored — occupancy is coming " +
          "from Vea. A config snapshot deliberately does not carry the ID; re-enter it in " +
          "Settings → Integrations → SenSource Vea, or save that card with the field left empty " +
          "to turn SafeSpace off.",
      );
    }
    this.restart();
  }

  override start(): void {
    if (this.running || !this.configured) return;
    const sec = this.veaSeconds();
    console.log(`[sensource] polling every ${sec}s`);
    super.start(); // sets `running`, then begin() runs the first poll
    // Read SafeSpace immediately and schedule attendance because the main poll already fetches it.
    if (this.cfg?.safeSpaceId) {
      console.log(`[sensource] reading SafeSpace live occupancy every ${this.safeSpaceSeconds()}s`);
      void this.safeSpaceTicker.run();
    }
    if (this.attendanceIsFaster()) {
      console.log(`[sensource] reading attendance every ${this.attendanceSeconds()}s`);
      this.attendanceTicker.arm(this.attendanceSeconds() * 1000);
    }
  }

  protected override begin(): void {
    void this.pollTicker.run();
  }

  protected override teardown(): void {
    // Cancel after running becomes false so an in-flight tick cannot re-arm.
    this.pollTicker.cancel();
    this.safeSpaceTicker.cancel();
    this.attendanceTicker.cancel();
  }

  // ── SafeSpace ─────────────────────────────────────────────────────────────

  /**
   * What the SafeSpace half of this integration is doing.
   *
   *   "off"   — the operator has not switched it on. Vea answers everything, and
   *             that is the ordinary state, not a fault. Nothing is said.
   *   "on"    — switched on with an id; the reading runs.
   *   "no-id" — switched on and the id is GONE. The usual cause is a config
   *             snapshot restored onto another box: the snapshot carries the
   *             marker and deliberately leaves the credential behind.
   *
   * "no-id" exists because the alternative is the failure this is guarding —
   * falling back to Vea, which is CORRECT, while looking exactly like a site
   * that never had SafeSpace. The count still comes through, so nothing else in
   * the app has any reason to complain.
   */
  private safeSpaceState(): "off" | "on" | "no-id" {
    if (this.cfg?.safeSpaceId) return "on";
    return this.cfg?.safeSpaceEnabled ? "no-id" : "off";
  }

  /**
   * What the integration row says about SafeSpace, appended to its message.
   *
   * Empty in every state but "no-id" — a row that is working has nothing to add,
   * and a row saying "SafeSpace off" on sixteen sites that never had it is noise.
   */
  private safeSpaceNote(): string {
    return this.safeSpaceState() === "no-id"
      ? " — SafeSpace is on but has no space ID; re-enter it in Settings → Integrations → SenSource Vea"
      : "";
  }

  /** The SafeSpace interval in seconds, floored. */
  private safeSpaceSeconds(): number {
    return Math.max(
      SAFESPACE_MIN_POLL_SECONDS,
      this.cfg?.safeSpacePollSeconds || SAFESPACE_DEFAULT_POLL_SECONDS,
    );
  }

  /** The held SafeSpace occupancy, if it is fresh enough to still be the better
   *  of the two numbers. Null means the published occupancy comes from Vea. */
  private safeSpaceOccupancy(now: number): number | null {
    const held = this.safeSpaceAt;
    if (!held) return null;
    return now - held.at <= SAFESPACE_HOLD_MS ? held.occupancy : null;
  }

  /** Publish the reading immediately instead of waiting for Vea. */
  private async readSafeSpace(): Promise<SafeSpaceReading | "skip"> {
    const id = this.cfg?.safeSpaceId;
    // Defer during Test because cfg then holds the unsaved space id.
    // Avoid concurrent reads because overlapping responses would distort the measured request cost.
    if (!id || this.safeSpaceInFlight || this.testing) return "skip";
    this.safeSpaceInFlight = true;
    const epoch = this.pollEpoch;
    let reading: SafeSpaceReading;
    try {
      reading = await this.safeSpace.read(id);
    } catch (err) {
      reading = { kind: "failed", why: redact(errorMessage(err), id), status: null };
    }
    try {
      this.applySafeSpace(reading, epoch);
    } finally {
      this.safeSpaceInFlight = false;
    }
    return reading;
  }

  /** Keep apply separate so readSafeSpace clears the in-flight flag even if applying throws. */
  private applySafeSpace(reading: SafeSpaceReading, epoch: number): void {
    // Reconfigured mid-read: this answer describes a space the operator has
    // replaced, and the new configuration's start() has already armed a timer.
    if (!this.running || epoch !== this.pollEpoch) return;

    const now = Date.now();
    if (reading.kind === "ok") {
      this.safeSpaceAt = { occupancy: reading.occupancy, at: now };
      const back = this.safeSpaceOutages.ok("safespace", now);
      if (back.log) console.log(`[sensource] SafeSpace live occupancy is answering again${back.note}`);
      this.republishOccupancy(reading.occupancy, "safespace");
    } else {
      // Not this reading's number — but the last one may still be young enough
      // to stand, which is what carries the occupancy over the one reading in six
      // that comes back empty. Silent while it does: nothing a display shows has
      // changed, and the empty response is the normal case.
      const held = this.safeSpaceOccupancy(now);
      if (held !== null) this.republishOccupancy(held, "safespace");
      else {
        this.noteSafeSpaceOutage(reading, now);
        // ...and the payload says the same thing the line just did. Every read,
        // not only the one that logged: emit() drops a re-broadcast that repeats
        // itself, so this costs nothing after the first.
        if (this.veaOccupancy !== null) this.republishOccupancy(this.veaOccupancy, "vea");
      }
    }
  }

  /**
   * How long until the next reading, at whichever cadence the moment calls for.
   *
   * `"skip"` and `null` (the tick threw) both take the ordinary cadence: a tick
   * that never reached the endpoint has learned nothing about the quota, and
   * deferring it by one interval is the whole cost of a deferral.
   */
  private safeSpaceDelayMs(reading: SafeSpaceReading | "skip" | null): number {
    const sec = this.safeSpaceSeconds();
    const demand = this.inDemand;
    this.safeSpacePolledIdle = !demand && IDLE_POLL_MS > sec * 1000;
    const normal = demand ? sec * 1000 : Math.max(sec * 1000, IDLE_POLL_MS);
    // A held reading already knows when the bucket refills, and waking every ten
    // seconds through a five-minute hold to be told "still held" thirty times is
    // work for nothing. Never SHORTER than the normal cadence.
    return reading && reading !== "skip" && reading.kind === "held"
      ? Math.max(normal, reading.untilMs - Date.now())
      : normal;
  }

  /**
   * Say — once per outage — that the occupancy has gone back to Vea.
   *
   * Called only when there is no usable SafeSpace number at all, which is the
   * event an operator can actually see. An empty response with a young value
   * behind it is NOT reported: about one sample in six is empty by design, and a
   * line for each would be six an hour saying nothing changed.
   *
   * The KIND is taken from the reading's shape and never from its prose. A
   * "waiting 20s" countdown inside the message would be a different kind on every
   * report, which makes each one a fresh first failure and defeats the reminder
   * floor: the same mistake, one level down, that this integration's per-poll
   * logging was.
   */
  private noteSafeSpaceOutage(
    reading: Exclude<SafeSpaceReading, { kind: "ok" }>,
    now: number,
  ): void {
    const kind =
      reading.kind === "failed" ? (reading.status ? `HTTP ${reading.status}` : "transport") : reading.kind;
    const out = this.safeSpaceOutages.fail("safespace", kind, now);
    if (out.log) {
      // `reading.why` arrives redacted and scrubbed: safespace-client.ts is the
      // ONE choke point for the space id, because it is the only thing that knows
      // the URL. A second redact() here was tried and removed — it could not be
      // shown to do anything, and defence that cannot be proved is how a guard
      // goes green on the bug it was written for.
      console.warn(
        `[sensource] SafeSpace live occupancy unavailable (${reading.why}); ` +
          `the occupancy falls back to Vea${out.note}`,
      );
    }
  }

  /** Publish the last snapshot again with a newer occupancy, naming its source.
   *  Nothing else about it has changed, and emit() drops a re-broadcast that says
   *  the same thing. */
  private republishOccupancy(occupancy: number, source: "vea" | "safespace"): void {
    const last = this.last;
    if (!last.connected) return;
    const next: PeopleCountDTO = {
      ...last,
      updatedAt: new Date().toISOString(),
      total: { ...last.total, occupancy, occupancySource: source },
    };
    this.appendHistory(next);
    this.emit(next);
  }

  // ── Attendance interval ──────────────────────────────────────────────────

  /** The effective Vea poll interval, floored — what start() and the
   *  poll-rearm code below each computed inline before this factored out a
   *  third caller: attendanceSeconds() anchors its own fallback to it. */
  private veaSeconds(): number {
    return Math.max(MIN_POLL_SECONDS, this.cfg?.pollSeconds || DEFAULT_POLL_SECONDS);
  }

  /** The attendance interval in seconds, floored. Falls back to the Vea
   *  interval itself, not a constant of its own — see the field's doc comment
   *  on SenSourceConfig for why. */
  private attendanceSeconds(): number {
    return Math.max(MIN_POLL_SECONDS, this.cfg?.attendancePollSeconds || this.veaSeconds());
  }

  /** Is the attendance interval actually faster than the Vea poll it would
   *  otherwise just repeat? Equal or slower is "unset" in effect: the main
   *  cycle's own traffic fetch already IS that tick's attendance reading, and a
   *  second timer alongside it would only ever ask Vea the same question twice,
   *  never sooner than the poll already does. */
  private attendanceIsFaster(): boolean {
    return this.attendanceSeconds() < this.veaSeconds();
  }

  /**
   * The one /data/traffic query the main poll and the fast attendance read
   * both use, kept in one place so they can never drift into asking two
   * different questions of the same endpoint.
   *
   * The Vea /data/traffic endpoint has NO working location/zone filter param
   * (locationIds/entityIds are silently ignored — confirmed against the public
   * API + every reference client), so both callers always request all zones
   * for today and narrow to the selected zones CLIENT-SIDE. excludeClosedHours
   * matches the reference clients (drops after-hours sensor noise).
   */
  private trafficPath(): string {
    const params = new URLSearchParams({
      relativeDate: "today",
      dateGroupings: "day",
      entityType: "zone",
      metrics: "ins,outs",
      excludeClosedHours: "true",
    });
    return `/data/traffic?${params.toString()}`;
  }

  /**
   * Record a fresh zone-derived attendance sample from whichever poller just
   * fetched /data/traffic, and push the fast attendance timer out from now.
   *
   * Called from the MAIN cycle's own success path too, not only the fast
   * read's — the main cycle already IS an attendance sample, and re-arming the
   * fast timer from here is what stops the two from ever landing on the same
   * tick. Without this, a fast interval that divides evenly into the poll
   * interval coincides with it at their LCM forever, not just once at start();
   * pushing the fast timer out from every successful fetch — the main cycle's
   * or its own — keeps it always at least a full attendance interval away from
   * the last one, from either source.
   */
  private noteAttendanceSample(published: number, zoneAttendance: number): void {
    this.attendanceAnchor = { published, zoneAttendance };
    this.attendanceTicker.arm(this.attendanceSeconds() * 1000);
  }

  /**
   * One fast attendance read: fetch /data/traffic alone, advance the anchor by
   * how far it has moved, publish, re-arm.
   *
   * Deliberately the ONE endpoint this feature touches: re-fetching
   * /data/occupancy here for the authoritative space-derived figure would be
   * the second and third request per fast tick the whole feature exists to
   * avoid, and the main cycle already supplies that number on its own
   * schedule — see attendanceAnchor's own note on why this advances it
   * instead of asking Vea for it again.
   */
  private async readAttendance(): Promise<TickOutcome> {
    // THREE DEFERRALS, and a return value rather than a bare `return` for the
    // reason readSafeSpace's are — attendanceTicker arms the next tick whichever
    // way this goes, so none of them can cancel the reading.
    //
    // `testing` is the Test-connection button, for the same reason
    // readSafeSpace checks it: test() swaps this.cfg for the operator's
    // UNSAVED form config across an await, and a read landing in that window
    // would advance the anchor with a scope nobody has saved.
    //
    // `mainPollInFlight` is checked FIRST and before any await in this
    // function, for the same reason it is set before the poll's own first
    // await: when the fast interval divides evenly into the poll interval,
    // both tickers share a target instant and both callbacks run in the same
    // timer-phase sweep, main's first. By the time this line runs, a
    // same-tick main poll has already set the flag — checking it here is what
    // actually stops the redundant fetch; noteAttendanceSample's re-arm only
    // stops the NEXT tick from coinciding again.
    if (this.attendanceInFlight || this.testing || this.mainPollInFlight) return "skip";
    this.attendanceInFlight = true;
    const epoch = this.pollEpoch;
    try {
      const allow = await this.resolveAllowedZones();
      const traffic = await this.apiGet<{ results?: unknown[] }>(this.trafficPath());
      // Reconfigured mid-read: this answer describes a scope the operator has
      // replaced, the same guard the poll and applySafeSpace() both open with.
      // The ticker sees the moved generation and leaves the timer to whoever
      // moved it, so this is a plain return rather than an outcome.
      if (!this.running || epoch !== this.pollEpoch) return "done";
      const zoneAttendance = zoneAttendanceOf(reduceTraffic(traffic.results ?? [], allow));
      const anchor = this.attendanceAnchor;
      const attendance = anchor
        ? Math.max(0, anchor.published + (zoneAttendance - anchor.zoneAttendance))
        : zoneAttendance;
      this.attendanceAnchor = { published: attendance, zoneAttendance };
      this.republishAttendance(attendance);
      const back = this.attendanceOutages.ok("attendance", Date.now());
      if (back.log) console.log(`[sensource] the fast attendance read is answering again${back.note}`);
    } catch (err) {
      // Not swallowed: reported through the same outage log every other part of
      // this poller uses, once per outage rather than once per failing tick —
      // and NOT rethrown, because this runs off its own ticker with no caller to
      // hand a rejection to, the same shape the poll and readSafeSpace are in.
      const kind =
        err instanceof SenSourceHttpError ? `HTTP ${err.status}` : scrub(errorMessage(err), 60) || "unknown";
      const out = this.attendanceOutages.fail("attendance", kind, Date.now());
      if (out.log) {
        console.warn(
          `[sensource] the fast attendance read failed (${scrub(errorMessage(err), 120)}); attendance holds ` +
            `at its last value until the poll interval's own reading catches up${out.note}`,
        );
      }
    } finally {
      this.attendanceInFlight = false;
    }
    return "done";
  }

  /** How long until the next fast attendance read, at whichever cadence the
   *  moment calls for — the same idle handling safeSpaceDelayMs uses, on the
   *  attendance interval instead of SafeSpace's. */
  private attendanceDelayMs(): number {
    const sec = this.attendanceSeconds();
    const demand = this.inDemand;
    this.attendancePolledIdle = !demand && IDLE_POLL_MS > sec * 1000;
    return demand ? sec * 1000 : Math.max(sec * 1000, IDLE_POLL_MS);
  }

  /** Publish the last snapshot again with a newer attendance — republishOccupancy's
   *  shape, for the other half of the DTO. Nothing else about it has changed,
   *  and emit() drops a re-broadcast that says the same thing. */
  private republishAttendance(attendance: number): void {
    const last = this.last;
    if (!last.connected) return;
    const next: PeopleCountDTO = { ...last, updatedAt: new Date().toISOString(), total: { ...last.total, attendance } };
    this.appendHistory(next);
    this.emit(next);
  }

  /**
   * What Test connection says about SafeSpace, or "" when it is switched off.
   *
   * Never fails the test. Vea IS the integration and SafeSpace layers one field
   * onto it, so a wrong space id — or a missing one — is worth reporting and is
   * not worth calling the whole connection broken. Uses the live client, so a
   * Test pressed while the poller is holding off on the quota says so rather
   * than spending it.
   */
  private async testSafeSpace(cfg: SenSourceConfig): Promise<string> {
    const id = cfg.safeSpaceId;
    // Switched on with no id. Test is where an operator looks first after a
    // restore, and "Authenticated — 3 location(s) visible" on its own would tell
    // them everything is fine while the occupancy quietly came from Vea.
    if (!id && cfg.safeSpaceEnabled) return "; SafeSpace is on but has no space ID — re-enter it";
    if (!id) return "";
    const reading = await this.safeSpace.read(id);
    if (reading.kind === "ok") return `; SafeSpace reading ${reading.occupancy}`;
    // `why` arrives redacted from the client — see the note in noteSafeSpaceOutage.
    return `; SafeSpace did not answer (${reading.why})`;
  }

  /** One-shot reachability check for the Integrations "Test connection" button. */
  async test(cfg: SenSourceConfig): Promise<{ ok: boolean; message?: string }> {
    try {
      const prev = this.cfg;
      this.cfg = cfg;
      this.testing = true;
      this.resetAuth();
      try {
        const locations = await this.listLocations();
        // The descriptor's help walks an operator through pasting a space id, so
        // Test is where they will expect it checked. It used to report a green
        // "Authenticated" for a wrong one and leave a /log line as the only hint.
        const safeSpace = await this.testSafeSpace(cfg);
        return {
          ok: true,
          message: `Authenticated — ${locations.length} location(s) visible${safeSpace}`,
        };
      } finally {
        this.cfg = prev;
        this.testing = false;
        this.resetAuth();
      }
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  }

  /** List locations using a given config without disturbing a running poller —
   *  if already configured (same creds), reuse the live cfg + token. */
  async listLocationsWith(cfg: SenSourceConfig): Promise<VeaLocation[]> {
    if (this.cfg) return this.listLocations();
    const prev = this.cfg;
    this.cfg = cfg;
    try {
      return await this.listLocations();
    } finally {
      this.cfg = prev;
      this.resetAuth();
    }
  }

  /** List the locations the client can see (backs the settings picker). */
  async listLocations(): Promise<VeaLocation[]> {
    const data = await this.apiGet<unknown>("/location");
    return asRows(data)
      .map((l) => ({
        locationId: String(l.locationId ?? l.id ?? ""),
        name: typeof l.name === "string" ? l.name : String(l.locationId ?? ""),
      }))
      .filter((l) => l.locationId);
  }

  /** List the zones the client can see (backs the zone multi-select + scoping).
   *  Zones carry no locationId, so resolve it via zone→sensor→site→location.
   *  The sensor/site joins are best-effort: if either fails, locationId is null
   *  (the zone still lists; the user can scope it manually). */
  async listZones(): Promise<VeaZone[]> {
    const [zoneData, sensorSite, siteLoc] = await Promise.all([
      this.apiGet<unknown>("/zone"),
      this.sensorToSite(),
      this.siteToLocation(),
    ]);
    return asRows(zoneData)
      .map((z) => {
        const sensorId = typeof z.sensorId === "string" ? z.sensorId : null;
        const siteId = sensorId ? sensorSite.get(sensorId) ?? null : null;
        const locationId = (siteId ? siteLoc.get(siteId) : null) ?? probeLocationId(z);
        return {
          zoneId: String(z.zoneId ?? z.entityId ?? z.id ?? ""),
          name: typeof z.name === "string" && z.name ? z.name : String(z.zoneId ?? ""),
          locationId,
        };
      })
      .filter((z) => z.zoneId);
  }

  private async sensorToSite(): Promise<Map<string, string>> {
    const m = new Map<string, string>();
    try {
      for (const s of asRows(await this.apiGet<unknown>("/sensor"))) {
        if (typeof s.sensorId === "string" && typeof s.siteId === "string") m.set(s.sensorId, s.siteId);
      }
      const joinBack = this.recovered("sensor-join");
      if (joinBack.log) console.log(`[sensource] the /sensor join is readable again${joinBack.note}`);
    } catch (err) {
      // Once per outage, not once per poll and not once per flap — see the note
      // on `outages`, and repeat-log.ts for why a transition flag was not enough.
      const d = this.failed("sensor-join", err);
      if (d.log) {
        console.warn(
          `[sensource] /sensor join failed (zones won't map to locations): ${scrub(errorMessage(err), 120)}${d.note}`,
        );
      }
    }
    return m;
  }

  private async siteToLocation(): Promise<Map<string, string>> {
    const m = new Map<string, string>();
    try {
      for (const s of asRows(await this.apiGet<unknown>("/site"))) {
        if (typeof s.siteId === "string" && typeof s.locationId === "string") m.set(s.siteId, s.locationId);
      }
      const siteBack = this.recovered("site-join");
      if (siteBack.log) console.log(`[sensource] the /site join is readable again${siteBack.note}`);
    } catch (err) {
      const d = this.failed("site-join", err);
      if (d.log) {
        console.warn(
          `[sensource] /site join failed (zones won't map to locations): ${scrub(errorMessage(err), 120)}${d.note}`,
        );
      }
    }
    return m;
  }

  /** List the spaces the client can see (spaces back the authoritative building
   *  occupancy; they carry locationId so they scope cleanly by location). */
  async listSpaces(): Promise<VeaSpace[]> {
    const data = await this.apiGet<unknown>("/space");
    return asRows(data)
      .map((s) => ({
        spaceId: String(s.spaceId ?? s.entityId ?? s.id ?? ""),
        name: typeof s.name === "string" && s.name ? s.name : String(s.spaceId ?? ""),
        locationId: typeof s.locationId === "string" ? s.locationId : null,
        maxCapacity: num(s.maxCapacity) ?? num(s.capacity) ?? null,
      }))
      .filter((s) => s.spaceId);
  }

  /** List zones with a given config without disturbing a running poller. */
  async listZonesWith(cfg: SenSourceConfig): Promise<VeaZone[]> {
    if (this.cfg) return this.listZones();
    const prev = this.cfg;
    this.cfg = cfg;
    try {
      return await this.listZones();
    } finally {
      this.cfg = prev;
      this.resetAuth();
    }
  }

  /** Cached zone list (5-min TTL) — the poll resolves a location's zones from it
   *  without re-listing every tick. */
  private async cachedZones(): Promise<VeaZone[]> {
    const now = Date.now();
    if (this.zonesCache && now - this.zonesCache.at < ZONES_TTL_MS) return this.zonesCache.zones;
    const zones = await this.listZones();
    this.zonesCache = { at: now, zones };
    return zones;
  }

  /** Resolve the set of zone ids the building total should sum. Explicit zone
   *  selection wins; otherwise a selected location is mapped to its zones (when
   *  the API exposes the parent-location field); otherwise null = all zones. */
  private async resolveAllowedZones(): Promise<Set<string> | null> {
    const cfg = this.cfg;
    if (!cfg) return null;
    if (cfg.zoneIds.length) return new Set(cfg.zoneIds);
    if (cfg.locationId) {
      try {
        const ids = (await this.cachedZones())
          .filter((z) => z.locationId === cfg.locationId)
          .map((z) => z.zoneId);
        if (ids.length) {
          const mapBack = this.recovered("zone-location-map");
          if (mapBack.log) {
            console.log(`[sensource] the selected location maps to zones again${mapBack.note}`);
          }
          const zoneBack = this.recovered("zone-resolution");
          if (zoneBack.log) console.log(`[sensource] zone resolution is working again${zoneBack.note}`);
          return new Set(ids);
        }
        // A misconfiguration rather than an outage — it lasts until an operator
        // changes something, which is exactly the shape that must not write a
        // line per poll for weeks.
        const d = this.failed("zone-location-map", new Error("no zones map to the selected location"));
        if (d.log) {
          console.warn(
            "[sensource] a location is selected but no zones map to it (the API may not expose zone→location); counting all visible zones. Pick specific zones to scope reliably." +
              d.note,
          );
        }
      } catch (err) {
        const d = this.failed("zone-resolution", err);
        if (d.log) {
          console.warn(
            `[sensource] zone resolution failed; counting all zones: ${scrub(errorMessage(err), 120)}${d.note}`,
          );
        }
      }
    }
    return null;
  }

  /**
   * The /space listing, cached, and the ONE place its failure is reported.
   *
   * Three callers each swallowed a failure here into a fallback value —
   * "no spaces", "no scope", "no capacity" — so a listing endpoint answering 500
   * for an hour was indistinguishable from a site that simply has no spaces.
   * Reported here, once per transition, and rethrown: the callers still choose
   * their fallback, but none of them is the last thing to see the error.
   */
  private async cachedSpaces(): Promise<VeaSpace[]> {
    const now = Date.now();
    if (this.spacesCache && now - this.spacesCache.at < ZONES_TTL_MS) return this.spacesCache.spaces;
    try {
      const spaces = await this.listSpaces();
      this.spacesCache = { at: now, spaces };
      const r = this.recovered("space-listing");
      if (r.log) console.log(`[sensource] the space listing is readable again${r.note}`);
      return spaces;
    } catch (err) {
      const d = this.failed("space-listing", err);
      if (d.log) {
        console.warn(
          `[sensource] the space listing could not be read (${scrub(errorMessage(err), 120)}); ` +
            "the building total falls back to the zone-derived net and capacity is unknown" +
            d.note,
        );
      }
      throw err;
    }
  }

  /** Which space ids the building total sums — the selected location's spaces, or
   *  all spaces. Spaces carry locationId, so this scopes cleanly. null = all. */
  private async resolveAllowedSpaces(): Promise<Set<string> | null> {
    const cfg = this.cfg;
    if (!cfg?.locationId) return null;
    try {
      const ids = (await this.cachedSpaces())
        .filter((s) => s.locationId === cfg.locationId)
        .map((s) => s.spaceId);
      return ids.length ? new Set(ids) : null;
    } catch {
      return null;
    }
  }

  // ── Auth ──────────────────────────────────────────────────────────────────

  private resetAuth(): void {
    this.token = null;
    this.tokenExpiresAt = 0;
    this.tokenIssuedAt = 0;
    this.authInFlight = null;
  }

  /** Expire only the generation the poll found unusable. */
  private expireToken(tokenId: number): void {
    if (!this.token || tokenId !== this.tokenGen) return;
    this.token = null;
    this.tokenExpiresAt = 0;
    this.tokenIssuedAt = 0;
  }

  private tokenAgeMs(tokenId: number, now: number): number {
    if (tokenId === 0 || tokenId !== this.tokenGen || this.tokenIssuedAt === 0) {
      return Number.POSITIVE_INFINITY;
    }
    return now - this.tokenIssuedAt;
  }

  private exchangeWaitMs(now = Date.now()): number {
    return Math.max(0, this.exchangeBlockedUntil - now, this.lastExchangeAt + MIN_EXCHANGE_GAP_MS - now);
  }

  private async authHeader(): Promise<string> {
    const cfg = this.cfg;
    if (!cfg) throw new Error("SenSource not configured");
    if (cfg.apiToken) {
      const t = cfg.apiToken.trim();
      return /^bearer\s/i.test(t) ? t : `Bearer ${t}`;
    }
    if (this.token && Date.now() < this.tokenExpiresAt) return `Bearer ${this.token}`;
    if (!cfg.clientId || !cfg.clientSecret) throw new Error("Missing client id / secret");

    // Join pending exchanges so parallel requests share one mint.
    if (this.authInFlight) return this.authInFlight;

    // Enforce the mint gap so retries cannot churn tokens.
    const wait = this.exchangeWaitMs();
    if (wait > 0) {
      // Keep countdowns out of messages because report() compares their text.
      throw new Error("Auth deferred — waiting before the next token request");
    }

    this.lastExchangeAt = Date.now();
    this.authInFlight = this.exchangeToken(cfg.clientId, cfg.clientSecret).finally(() => {
      this.authInFlight = null;
    });
    return this.authInFlight;
  }

  private async exchangeToken(clientId: string, clientSecret: string): Promise<string> {
    let res: Response;
    try {
      res = await senSourceAuthFetch(senSourceAuthUrl(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: clientSecret,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`could not reach Vea's token endpoint: ${scrub(errorMessage(err), 120)}`, {
        cause: err,
      });
    }
    if (res.status === 429) {
      // Honor Retry-After up to the exchange delay ceiling.
      const after = retryAfterMs(res.headers.get("retry-after"), Date.now(), RETRY_AFTER_MAX_MS);
      const waitMs = Math.max(after ?? 0, EXCHANGE_RATE_LIMIT_MS);
      this.exchangeBlockedUntil = Date.now() + waitMs;
      const rateLimited = this.failed("token-exchange", new Error("HTTP 429"));
      if (rateLimited.log) {
        console.warn(
          `[sensource] the token exchange is rate-limited (HTTP 429); waiting ${Math.round(waitMs / 1000)}s. ` +
            "Two instances sharing one Vea API client will do this to each other — give each its own." +
            rateLimited.note,
        );
      }
      throw new Error("Auth rate-limited (HTTP 429)");
    }
    if (!res.ok) {
      // Only client rejection warrants asking the operator to check credentials.
      throw new Error(
        res.status === 401 || res.status === 403
          ? `Auth refused (HTTP ${res.status}) — check the client id and secret`
          : `Vea's token endpoint answered HTTP ${res.status}`,
      );
    }
    // Parse without quoting the response body, which can contain a token.
    const json = (await parseJsonResponse(res, "Vea's token answer")) as { access_token?: string; expires_in?: number };
    if (!json.access_token) throw new Error("Auth response had no access_token");
    const exchangeBack = this.recovered("token-exchange");
    if (exchangeBack.log) {
      console.log(`[sensource] the token exchange is answering again${exchangeBack.note}`);
    }
    this.token = json.access_token;
    this.tokenIssuedAt = Date.now();
    this.tokenGen++;
    const ttlMs = (json.expires_in ?? 3600) * 1000;
    this.tokenExpiresAt = Date.now() + Math.max(0, ttlMs - TOKEN_SKEW_MS);
    return `Bearer ${this.token}`;
  }

  /** A fresh token's rejection can mean another instance sharing the client minted a replacement. */
  private noteSharedClientSuspicion(ageMs: number): void {
    const now = Date.now();
    if (now - this.lastSharedClientLogAt < SHARED_CLIENT_LOG_GAP_MS) return;
    this.lastSharedClientLogAt = now;
    console.warn(
      `[sensource] token rejected ${Math.round(ageMs / 1000)}s after issue — another instance may be ` +
        "using the same API client; each new token invalidates the last. Give each instance its own Vea API client.",
    );
  }

  /** Retry a transient 401 once with the same token and generation. The poll decides its fate from all responses together. */
  private async apiGet<T>(path: string, carry?: { auth: string; tokenId: number }): Promise<T> {
    const auth = carry?.auth ?? (await this.authHeader());
    const tokenId = carry?.tokenId ?? (this.cfg?.apiToken ? 0 : this.tokenGen);
    const res = await veaFetch(senSourceApiUrl(path), {
      headers: { "Content-Type": "application/json", Authorization: auth },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 401) {
      const body = await res.text().catch(() => "");
      if (!carry) {
        await new Promise((r) => setTimeout(r, RETRY_401_DELAY_MS));
        return this.apiGet<T>(path, { auth, tokenId });
      }
      const refused = this.failed(`auth:${path}`, new SenSourceHttpError(401, path, "", tokenId));
      if (refused.log) {
        const snippet = scrub(body.replace(/\s+/g, " ").trim(), 120) || "(empty response body)";
        console.warn(`[sensource] HTTP 401 from ${path}: ${snippet}${refused.note}`);
      }
      throw new SenSourceHttpError(401, path, body, tokenId);
    }
    if (!res.ok) throw new SenSourceHttpError(res.status, path, "", tokenId);
    const authBack = this.recovered(`auth:${path}`);
    if (authBack.log) console.log(`[sensource] ${path} is answering again${authBack.note}`);
    return (await parseJsonResponse(res, `Vea's answer to ${path}`)) as T;
  }

  // ── Poll ──────────────────────────────────────────────────────────────────

  private failed(key: string, err: unknown, now = Date.now()): { log: boolean; note: string } {
    // Group failures by kind so changing response detail does not start another outage.
    const kind =
      err instanceof SenSourceHttpError
        ? `HTTP ${err.status}`
        : scrub(errorMessage(err), 60) || "unknown";
    return this.outages.fail(key, kind, now);
  }

  private recovered(key: string, now = Date.now()): { log: boolean; note: string } {
    return this.outages.ok(key, now);
  }

  /** Vea's live tracked occupancy — the newest per-minute bucket per space.
   *  Null when the minute series is unavailable, which leaves the caller on the
   *  day-net; the reason is logged once per outage, not once per poll. */
  private async liveOccupancy(allow: Set<string> | null): Promise<number | null> {
    const mParams = new URLSearchParams({
      relativeDate: "today",
      dateGroupings: "minute",
      entityType: "space",
      metrics: "occupancy(max)",
    });
    try {
      const body = await this.apiGet<{ results?: unknown[] }>(`/data/occupancy?${mParams.toString()}`);
      const live = latestSpaceOccupancy(body.results ?? [], allow);
      const minuteBack = this.recovered("minute-occupancy");
      if (minuteBack.log) {
        console.log(`[sensource] the live minute occupancy is available again${minuteBack.note}`);
      }
      return live;
    } catch (err) {
      const minuteOut = this.failed("minute-occupancy", err);
      if (minuteOut.log) {
        console.warn(
          `[sensource] live minute occupancy unavailable; using the day total: ${scrub(errorMessage(err), 120)}${minuteOut.note}`,
        );
      }
      return null;
    }
  }

  /** Building capacity = Σ maxCapacity over the allowed spaces, or null when the
   *  space listing is unavailable. Null rather than a throw: a missing capacity
   *  must not cost the occupancy beside it, and the listing failure is already
   *  on the log through apiGet and the poll's own error handler. */
  private async spaceCapacity(allow: Set<string> | null): Promise<number | null> {
    try {
      const cap = (await this.cachedSpaces())
        .filter((s) => !allow || allow.size === 0 || allow.has(s.spaceId))
        .reduce((a, s) => a + (s.maxCapacity ?? 0), 0);
      return cap > 0 ? cap : null;
    } catch {
      return null;
    }
  }

  /** The poll's two data requests, issued together, both answers kept. */
  private pollPair(
    trafficPath: string,
    dayPath: string,
  ): Promise<
    [PromiseSettledResult<{ results?: unknown[] }>, PromiseSettledResult<{ results?: unknown[] }>]
  > {
    return Promise.allSettled([
      this.apiGet<{ results?: unknown[] }>(trafficPath),
      this.apiGet<{ results?: unknown[] }>(dayPath),
    ]) as Promise<
      [PromiseSettledResult<{ results?: unknown[] }>, PromiseSettledResult<{ results?: unknown[] }>]
    >;
  }

  /** Can a new token be minted at all? A pasted static token cannot be replaced
   *  from here, and neither can nothing. */
  private canMint(): boolean {
    return !this.cfg?.apiToken && !!this.cfg?.clientId && !!this.cfg?.clientSecret;
  }

  /** Does this site have space(s) in scope? From the /space listing, which is
   *  what actually knows. FALSE when the listing cannot be read: "have we ever
   *  carried a value" is the same wrong question that made a cold-start failure
   *  invisible, and the listing failure is reported by cachedSpaces. */
  private async siteHasSpaces(allow: Set<string> | null): Promise<boolean> {
    try {
      return (await this.cachedSpaces()).some(
        (sp) => !allow || allow.size === 0 || allow.has(sp.spaceId),
      );
    } catch {
      return false;
    }
  }

  /** Drop carried day aggregates once the app-time-zone date rolls over.
   *  Yesterday's peak published as today's is worse than no peak, and the
   *  ten-minute age check alone does not catch a restart-free midnight. */
  private dropCarriedAtMidnight(now: number): void {
    const key = zonedDateKey(now);
    if (!this.carriedDay || this.carriedDay.dateKey === key) return;
    console.log(`[sensource] the date rolled over to ${key}; dropping the carried day aggregates`);
    this.carriedDay = null;
  }

  /**
   * The base class's connect(), which for this integration is one poll.
   *
   * Kept as a thin pass-through because `connect` is what ConnectionLifecycle
   * declares and what scheduleIn would call; the cadence itself rides
   * {@link pollTicker}, whose body is pollOnce() directly so it can read the
   * outcome. Nothing in this file calls scheduleIn or scheduleReconnect any
   * more, so this is only ever reached through the ticker.
   */
  protected async connect(): Promise<void> {
    await this.pollOnce();
  }

  /**
   * One Vea poll, and what it did.
   *
   * NOTHING HERE TOUCHES THE TIMER — pollTicker arms the next tick from the
   * outcome, including after a throw. Before, the re-arm lived in this
   * function's own `finally`, which was correct but was the third copy of that
   * rule in this file and the copy the other two were written from; one of those
   * two had it wrong.
   */
  private async pollOnce(): Promise<PollOutcome> {
    if (!this.running || !this.cfg) return "skip";
    // The Test-connection button holds the operator's UNSAVED config in
    // `this.cfg` across two network round-trips (see test()). A poll landing in
    // that window authenticates with unsaved credentials and publishes counts —
    // and carries day aggregates for ten minutes — for a location scope nobody
    // has saved. readSafeSpace and readAttendance have guarded this since they
    // were written; the poll beside them did not, because until the ticker there
    // was no way to say "not this tick" that did not also mean either "stop" or
    // "back off".
    if (this.testing) return "skip";
    const epoch = this.pollEpoch;
    let ok = false;
    // Set SYNCHRONOUSLY, before the first await below — see readAttendance's
    // own check of this flag for why. Two independent tickers with the same
    // target instant (the main poll's own schedule and the fast attendance
    // one's, exactly when the fast interval divides evenly into the poll
    // interval) both have their callbacks invoked in the SAME timer-phase
    // sweep, back to back, before either one reaches an await — so cancelling
    // the other timer from inside noteAttendanceSample happens far too late to
    // stop a read that already started. A flag checked at the top of
    // readAttendance, before its own first await, is what actually closes that
    // window; the generation-guarded re-arm in noteAttendanceSample is what
    // keeps it from recurring on the NEXT tick.
    this.mainPollInFlight = true;
    try {
      // Day stats: attendance (Σ entries), peak/min/avg occupancy for the day.
      const oParams = new URLSearchParams({
        relativeDate: "today",
        dateGroupings: "day",
        entityType: "space",
        metrics: "occupancy(max),occupancy(min),occupancy(avg)",
      });

      // Nothing in this poll depends on anything else in it, so it all goes out
      // at once rather than in a chain. At the fast cadence a serial round-trip
      // is a tenth of the interval, and every millisecond of it is staleness
      // added on top of Vea's own ~78s refresh. The zone and space listings are
      // usually cache hits, but on a cold cache they are round-trips too.
      //
      // allSettled, not all: the two failures are not alike. Losing traffic
      // loses the poll; losing the day aggregates only costs peak/min/avg until
      // the carried set is too old. And the PAIR is what the token verdict is
      // read from — see below — which is only possible if both answers survive.
      const now = Date.now();
      this.dropCarriedAtMidnight(now);
      const trafficPath = this.trafficPath();
      const dayPath = `/data/occupancy?${oParams.toString()}`;
      let [allow, allowSpaces, [trafficRes, dayRes]] = await Promise.all([
        this.resolveAllowedZones(),
        this.resolveAllowedSpaces(),
        this.pollPair(trafficPath, dayPath),
      ]);

      // ONE verdict on the token, per poll, from both responses together.
      //
      // Everything on this token was rejected, so this is the token and not an
      // endpoint. (One 401 beside one 200 is the endpoint's problem and is left
      // to the carry-forward path below, whichever order they arrived in.)
      const dead = as401(trafficRes) && as401(dayRes) ? as401(trafficRes) : null;
      if (dead) {
        const ageMs = this.tokenAgeMs(dead.tokenId, now);
        if (ageMs < FRESH_TOKEN_MS) {
          // Minted seconds ago and already rejected: somebody else is minting on
          // this API client. Do not mint back — that is the loop. Drop it, say
          // so, and let the base class back off.
          this.noteSharedClientSuspicion(ageMs);
          this.expireToken(dead.tokenId);
          throw dead;
        }
        if (this.canMint()) {
          // An ordinary rollover. Replace the token and run the pair once more,
          // so a token reaching its end costs a display nothing.
          this.expireToken(dead.tokenId);
          [trafficRes, dayRes] = await this.pollPair(trafficPath, dayPath);
        }
      }
      // Traffic is the poll. Its failure — 401 or anything else — ends it here,
      // through the error path that reports and backs off.
      if (trafficRes.status === "rejected") throw trafficRes.reason;
      const traffic = trafficRes.value;
      const dayOcc = dayRes.status === "fulfilled" ? dayRes.value : null;
      const dayOccErr: unknown = dayRes.status === "rejected" ? dayRes.reason : null;
      const reduced = reduceTraffic(traffic.results ?? [], allow);
      const dto = buildDto(reduced, new Date().toISOString());
      // Today's entries as the DOORS saw them. Kept beside the space-derived
      // count, never silently substituted for it — see the carry below.
      const zoneAttendance = dto.total.attendance ?? 0;

      // This poll's day aggregates, or nothing if the request was rejected.
      const day = dayOcc ? reduceSpaceOccupancy(dayOcc.results ?? [], allowSpaces) : null;
      const spaces = day?.spaces ?? 0;
      // Does this site have spaces at all? From the /space listing, which is the
      // authority. Asking "have we carried any?" instead meant a cold start
      // whose FIRST day request failed concluded the site had none, took the
      // zone-net path, and logged nothing whatsoever — the failure was invisible
      // and the error object was discarded unread.
      const hasSpaces = spaces > 0 || (await this.siteHasSpaces(allowSpaces));
      const carried =
        this.carriedDay && now - this.carriedDay.at < DAY_AGGREGATE_STALE_MS ? this.carriedDay : null;

      // The day-aggregate verdict is logged HERE, before anything is built from
      // it, so the failure is reported whether or not this site has spaces.
      const dayReason = !dayOccErr
        ? spaces === 0 && hasSpaces
          ? "the response listed no spaces"
          : null
        : dayOccErr instanceof SenSourceHttpError
          ? `HTTP ${dayOccErr.status}`
          : scrub(errorMessage(dayOccErr), 120);
      if (dayReason) {
        const dayOut = this.failed("day-aggregates", dayOccErr ?? new Error(dayReason));
        if (dayOut.log) {
          console.warn(
            (carried
              ? `[sensource] day aggregates unavailable (${dayReason}); carrying the last good values from ${clockOf(carried.at)}`
              : `[sensource] day aggregates unavailable (${dayReason}); nothing recent enough to carry, so peak, min, avg and capacity are unavailable`) +
              dayOut.note,
          );
        }
      } else {
        const dayBack = this.recovered("day-aggregates");
        if (dayBack.log) console.log(`[sensource] day aggregates are available again${dayBack.note}`);
      }

      // Override the building total with the authoritative space-occupancy endpoint
      // (matches the Vea dashboard's live "Most Recent Occupancy"). Falls back to the
      // zone-derived net already in `dto.total` if a site has no spaces at all.
      let occSource = "zone-net";
      if (hasSpaces) {
        // CURRENT "in the room now" = Vea's live tracked occupancy from the most
        // recent per-minute bucket (matches the dashboard's "Most Recent Occupancy",
        // which clamps each sensor ≥0). The day-net Σins−Σouts under-counts a
        // multi-door room when a door logs more exits than entries. Vea has no
        // server-side time window (startDate/endDate 500), so we fetch the day's
        // minute series (occupancy max only) and take the newest bucket per space.
        // Falls back to the day-net if the minute series is unavailable.
        // Together, not in a chain — the same reason the requests above are.
        const [live, capacity] = await Promise.all([
          this.liveOccupancy(allowSpaces),
          this.spaceCapacity(allowSpaces),
        ]);
        if (spaces > 0 && day) {
          // A failed space listing must not blank a capacity read a minute ago:
          // null here means unknown, not zero.
          const heldCapacity = capacity ?? carried?.capacity ?? null;
          dto.total = {
            attendance: day.attendance,
            occupancy: live ?? day.occupancy,
            peak: day.peak,
            min: day.min,
            avg: day.avg,
            capacity: heldCapacity,
          };
          // Guarded here as well as before the emit: a configure() landing in
          // between would otherwise keep the old scope's aggregates alive for
          // another ten minutes.
          if (epoch === this.pollEpoch) {
            this.carriedDay = {
              peak: day.peak,
              min: day.min,
              avg: day.avg,
              capacity: heldCapacity,
              attendance: day.attendance,
              zoneAttendance,
              at: now,
              dateKey: zonedDateKey(now),
            };
          }
          occSource = `space×${spaces}/${live != null ? "minute" : "day-net"}`;
        } else {
          // No aggregates this poll. The live occupancy and today's attendance
          // are still this poll's; peak/min/avg/capacity are the last good set,
          // until it ages past DAY_AGGREGATE_STALE_MS and goes back to null.
          //
          // Before this, one rejected request took the whole space total with it
          // and the tiles for peak, avg and capacity flashed a dash on every
          // other poll. The reason was logged above, for both branches.
          if (live != null) dto.total.occupancy = live;
          // ATTENDANCE STAYS CONTINUOUS. buildDto has put the zone-derived total
          // in dto.total, and publishing that raw is a step change on every
          // degraded poll — 1600 to 2020 and back, with a second zone in scope —
          // in the very field the attendance recorder writes into service
          // history. So: the last space-derived count, advanced by what the
          // doors have counted since it was taken. Only with nothing to carry
          // does the zone total stand alone, which is then the best available
          // and is marked stale.
          if (carried) {
            dto.total.attendance = Math.max(
              0,
              carried.attendance + (zoneAttendance - carried.zoneAttendance),
            );
          }
          dto.total.peak = carried?.peak ?? null;
          dto.total.min = carried?.min ?? null;
          dto.total.avg = carried?.avg ?? null;
          dto.total.capacity = capacity ?? carried?.capacity ?? null;
          dto.total.dayAggregatesStale = true;
          occSource = `${live != null ? "minute" : "zone-net"}/day-${carried ? "carried" : "missing"}`;
        }
      }

      // SAFESPACE WINS THE OCCUPANCY, and only the occupancy. Applied here, in
      // one place past every branch above, rather than inside each of them: the
      // zone-net path, the space path and the carried path all produce an
      // occupancy, and three copies of this override is how the fourth one gets
      // written without it.
      const veaOccupancy = dto.total.occupancy ?? null;
      const fresh = this.safeSpaceOccupancy(now);
      if (fresh !== null) {
        dto.total.occupancy = fresh;
        occSource = `safespace/${occSource}`;
      }
      dto.total.occupancySource = fresh !== null ? "safespace" : "vea";

      // Reconfigured while this poll was in flight: its answers describe a scope
      // the operator has replaced. Nothing is published and nothing is carried —
      // the poll the new configuration started is the one that speaks.
      if (epoch !== this.pollEpoch) {
        console.log("[sensource] the integration was reconfigured mid-poll; dropping this poll's answer");
        // The ticker reads the generation again after the tick and leaves the
        // timer to whoever moved it, so the outcome here is never consulted.
        return "skip";
      }

      // Kept past the epoch check, so a poll from a replaced scope cannot leave
      // its number behind as the thing SafeSpace falls back to.
      this.veaOccupancy = veaOccupancy;
      // This poll's traffic fetch is itself an attendance sample — see
      // noteAttendanceSample for why the fast read anchors to it instead of
      // asking Vea again, and why doing this here is what keeps the two
      // pollers from ever landing on the same tick.
      this.noteAttendanceSample(dto.total.attendance ?? 0, zoneAttendance);

      const scope = allow ? `${reduced.zones.length} of selected zone(s)` : `${reduced.zones.length} zone(s)`;
      // The note is empty unless SafeSpace is on with no id — see safeSpaceNote.
      // report() drops a repeat of the same state AND the same message, so an
      // unchanged occupancy source is silent and a CHANGED one reaches the row
      // on the next poll. That matters because `occSource` genuinely varies:
      // the `safespace/` prefix is only there while a fresh SafeSpace reading
      // exists, and the row used to keep whichever wording the first connected
      // poll happened to produce. The SenSource panel is still the surface that
      // keeps saying it, because this one goes quiet once it stops changing.
      this.report("connected", `${scope}, occ via ${occSource}${this.safeSpaceNote()}`);
      // Append a building-total sample to the rolling trend buffer, at the
      // buffer's own resolution rather than the poll's — see HISTORY_MIN_GAP_MS.
      this.appendHistory(dto);
      this.emit(dto);
      this.resetBackoff();
      const pollBack = this.recovered("poll");
      if (pollBack.log) console.log(`[sensource] the poll is answering again${pollBack.note}`);
      ok = true;
    } catch (err) {
      const msg = errorMessage(err);
      // Once per OUTAGE. This was `if (this.attempt === 0)`, which is the same
      // transition rule the rest of this file has just moved off, defeated the
      // same way: resetBackoff() above runs on every successful poll, so an
      // upstream that alternates resets the counter and every failure is a fresh
      // "first failure". The production backoff never grew past ~90s, which is
      // that fact from the other side — the poll really was succeeding between
      // the failures. The last `attempt === 0` gate in this integration.
      const pollOut = this.failed("poll", err);
      if (pollOut.log) console.error(`[sensource] poll error: ${scrub(msg, 200)}${pollOut.note}`);
      this.report("error", msg);
      this.goOffline();
    } finally {
      // Cleared unconditionally, including on the reconfigured-mid-poll return
      // above: a stale `true` here would block every fast attendance read for
      // good, on an epoch nothing is ever going to complete.
      this.mainPollInFlight = false;
    }
    return ok ? "ok" : "failed";
  }

  /**
   * How long until the next poll, from what the last tick did.
   *
   * A DEFERRED tick (`"skip"`, or `null` for a tick that threw before this
   * function could learn anything) waits the ordinary cadence — never the
   * back-off. Stepping the back-off for a poll that never left the building is
   * how "press Test connection twice" would have quietly pushed the interval
   * out to minutes while Vea was answering perfectly.
   */
  private pollDelayMs(outcome: PollOutcome | null): number {
    // Only a real failure backs off, and asking for the delay is what advances
    // the attempt counter — so this is asked once per failed tick.
    if (outcome === "failed") return this.nextReconnectDelayMs();
    // Poll at the configured rate while something is watching, and slowly
    // otherwise — the same shape REAPER and ProPresenter use. Never FASTER
    // than configured: pollSeconds has no upper bound, so an operator who
    // set 300s to stay inside Vea's quota would have been polled every 60s
    // all week by the idle path.
    const sec = this.veaSeconds();
    const demand = this.inDemand;
    // Remembered, so a consumer arriving during the wait can pre-empt it
    // rather than sitting out the full idle interval. See pollNowIfIdle.
    this.polledIdle = !demand && IDLE_POLL_MS > sec * 1000;
    return demand ? sec * 1000 : Math.max(sec * 1000, IDLE_POLL_MS);
  }

  protected override emit(snapshot: PeopleCountDTO): void {
    // Carry the rolling history on every snapshot (incl. OFFLINE) so the trend
    // graph holds its shape through a transient disconnect.
    this.last = { ...snapshot, history: this.history.slice() };
    // Skip re-broadcasting when the substantive counts are unchanged (updatedAt
    // ticks every poll but the count often doesn't, especially when idle). The next
    // real change carries the full history, so the trend graph still catches up.
    const sig = JSON.stringify([snapshot.connected, snapshot.total, snapshot.zones]);
    if (sig === this.lastCountSig) return;
    this.lastCountSig = sig;
    // Stamped, and bumped only here — past the unchanged-count return above, so
    // the version advances exactly when a real change is published. The hydrate
    // read answers from getLatest(), which carries the same counter, letting a
    // display drop a read that is older than a push it already applied. `sig` is
    // taken from the UNSTAMPED snapshot so the change test is unaffected.
    this.bumpRev();
    broadcast(this.channel, this.stamped(this.last));
  }
}

export const sensourceService = new SenSourceService();
