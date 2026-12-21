// Use the undocumented central.resi.io API because the Go Live API cannot list active schedules.
// Authenticate with X-Bearer and the password_cookie grant.
// /encoders/status?wide=true supplies live state. Join /events on encoderId for names and start times.
// The join may fail without taking down the encoder status.

import { CredentialsRejectedError, errorMessage } from "./errors.js";
import { scrub } from "./scrub.js";
import type { StreamStatusDTO } from "../types/stage.js";
import { StatusIntegration } from "./integration-base.js";
import { streamStartStore } from "./stream-start-store.js";
import { plural } from "./plural.js";
import { parseJsonResponse } from "./parse-json.js";

const API = "https://central.resi.io/api/v3";
const API_V2 = "https://central.resi.io/api_v2.svc";

const REQUEST_TIMEOUT_MS = 10_000;

/** RESI_DEBUG=1 logs one encoder object, once per connection, scrubbed: the one field read is `status`, and the payload's other fields are inspected from real shapes, not guessed. */
const RESI_DEBUG = process.env.RESI_DEBUG === "1";
/** While something is watching; Resi's own status is ~20s fresh, so faster buys nothing. */
const POLL_MS = 15_000;
/** Nobody watching: the automation engine still wants to know we went live. */
const IDLE_POLL_MS = 120_000;
/** How long the /events join is reused: names rarely change, so a minute costs a quarter of a 15s poll's requests. */
const EVENTS_CACHE_MS = 60_000;

const OFFLINE: StreamStatusDTO = {
  connected: false,
  live: false,
  startedAt: null,
  detail: null,
};

/** One encoder, as much of it as we rely on. */
export interface ResiEncoder {
  uuid: string;
  /** Not sent by /encoders/status; the name comes from the /events join. */
  name?: string | null;
  status?: string | null;
  videoInputSource?: unknown;
  /** "stop" while the encoder is not running. Contradicts a stale `status`. */
  operationalState?: string | null;
  lastUpdate?: string | null;
  /** Not observed either; a start time comes from the matching /events row (`startedAtFrom`). */
  startedAt?: string | null;
  startTime?: string | null;
}

/** One broadcast, from `GET /customers/{id}/events`. Readers pick by `startTime`, not row order. */
export interface ResiEvent {
  uuid?: string;
  /** The BROADCAST's name ("11:30a"), not the encoder's. */
  name?: string | null;
  encoderId?: string | null;
  encoderName?: string | null;
  scheduleId?: string | null;
  /** ISO. The real moment this broadcast began. */
  startTime?: string | null;
  /** ISO. Resi's own scheduled auto-stop for it. */
  stopAfter?: string | null;
}

/**
 * How long past its scheduled stop an event row still describes a live encoder.
 * One encoder's windows never overlap, so "now is inside the window" matches;
 * erring short, since an unjustified start time is worse than none.
 */
const EVENT_OVERRUN_GRACE_MS = 15 * 60_000;

/** Encoder id -> name from the broadcast list (the status endpoint has no name). Newest row per encoder wins. */
export function encoderNamesFrom(events: readonly ResiEvent[]): Map<string, string> {
  const best = new Map<string, { name: string; start: number }>();
  for (const row of events) {
    const id = row.encoderId?.trim();
    const name = row.encoderName?.trim();
    if (!id || !name) continue;
    const parsed = Date.parse(row.startTime ?? "");
    const start = Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
    const prev = best.get(id);
    if (!prev || start > prev.start) best.set(id, { name, start });
  }
  return new Map([...best].map(([id, v]) => [id, v.name]));
}

/**
 * The event row describing what this encoder is broadcasting right now, or null.
 * Strict: needs a passed start and an unpassed stop (plus grace); the caller
 * falls back to the observed start. Unconfirmed whether Resi adds a row mid-stream.
 */
export function currentEventFor(
  events: readonly ResiEvent[],
  encoderId: string,
  now: number,
): ResiEvent | null {
  let best: { row: ResiEvent; start: number } | null = null;
  for (const row of events) {
    if (row.encoderId?.trim() !== encoderId) continue;
    const start = Date.parse(row.startTime ?? "");
    if (!Number.isFinite(start) || start > now) continue;
    const stop = Date.parse(row.stopAfter ?? "");
    if (!Number.isFinite(stop) || now > stop + EVENT_OVERRUN_GRACE_MS) continue;
    if (!best || start > best.start) best = { row, start };
  }
  return best?.row ?? null;
}

/** How long an encoder record may go unrefreshed before it stops being evidence. */
const ENCODER_STALE_AFTER_MS = 10 * 60_000;

/**
 * Is this encoder streaming? `status === "started"` alone is not evidence: a
 * stopped encoder keeps its last `status` forever. Two independent
 * disqualifiers: `operationalState` saying "stop", and a stale `lastUpdate`.
 * `status` is compared case-insensitively (undocumented API).
 */
export function encoderIsLive(e: ResiEncoder, now: number = Date.now()): boolean {
  if ((e.status ?? "").trim().toLowerCase() !== "started") return false;

  // Only a stop-ish value disqualifies; an unknown word proves nothing either way.
  const op = (e.operationalState ?? "").trim().toLowerCase();
  if (op.startsWith("stop")) return false;

  const seen = Date.parse(e.lastUpdate ?? "");
  if (Number.isFinite(seen) && now - seen > ENCODER_STALE_AFTER_MS) return false;

  return true;
}

/**
 * A start time Resi itself reports for this encoder, if any: two payload fields
 * never seen sent, then the `startTime` of the /events row whose window contains
 * `now`. Unparseable is treated as absent.
 */
export function startedAtFrom(
  e: ResiEncoder,
  events: readonly ResiEvent[] = [],
  now: number = Date.now(),
): string | null {
  const reported = currentEventFor(events, e.uuid, now)?.startTime ?? null;
  for (const v of [e.startedAt, e.startTime, reported]) {
    if (typeof v !== "string" || !v) continue;
    const t = Date.parse(v);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return null;
}

/** Pick the encoders this integration reports on; an empty selection means all of them. */
export function selectedEncoders(all: ResiEncoder[], wanted: readonly string[]): ResiEncoder[] {
  if (!wanted.length) return all;
  const want = new Set(wanted);
  return all.filter((e) => want.has(e.uuid));
}

class ResiService extends StatusIntegration<StreamStatusDTO> {
  private username: string | null = null;
  private password: string | null = null;
  private encoderIds: string[] = [];

  private token: string | null = null;
  private tokenExpiresAt = 0;
  private customerId: string | null = null;

  /** RESI_DEBUG: whether the one-off payload dump has already gone out. */
  private loggedShape = false;

  /** Encoder id -> name, for the sub-line. Built from the /events join. */
  private names = new Map<string, string>();

  /** The cached /events join, and when it was last asked for. */
  private events: ResiEvent[] = [];
  private eventsFetchedAt = 0;
  /** Why the join is unavailable, or null; held so connect() logs the transition, not every poll. */
  private eventsError: string | null = null;

  constructor() {
    super("resi", "resi:status", OFFLINE);
  }

  protected get configured(): boolean {
    return !!this.username && !!this.password;
  }

  /** Outlasts the idle poll, so a box failing on alternate polls is one outage. */
  protected override get outageSettleMs(): number {
    return 2 * IDLE_POLL_MS;
  }

  configure(username: string, password: string, encoderIds: string[] = []): void {
    const nextUser = username?.trim() || null;
    const nextPass = password || null;
    // Another account's stream is not this one's: its stored start goes. Not at boot, when there was no account before.
    if (this.username !== null && nextUser !== this.username) streamStartStore.clear("resi");
    // Credentials changed: the cached token, names and broadcast rows belong to the old account.
    if (nextUser !== this.username || nextPass !== this.password) {
      this.token = null;
      this.tokenExpiresAt = 0;
      this.customerId = null;
      this.events = [];
      this.eventsFetchedAt = 0;
      this.eventsError = null;
      this.names.clear();
    }
    this.username = nextUser;
    this.password = nextPass;
    this.encoderIds = encoderIds.filter(Boolean);
    this.reconfigure();
  }

  protected override get startNote(): string {
    return "polling encoder status";
  }

  /** An off-air sighting is only good for the encoders and account it watched, and only while it kept watching. */
  protected override forgetTarget(): void {
    this.sawOffAir = false;
  }

  /** One-shot check for the Integrations "Test connection" button. */
  async test(username: string, password: string): Promise<{ ok: boolean; message?: string }> {
    try {
      const { token } = await this.fetchToken(username, password);
      const customerId = await this.fetchCustomerId(token);
      const encoders = await this.fetchEncoderStatus(token, customerId);
      if (RESI_DEBUG && encoders[0] && !this.loggedShape) {
        this.loggedShape = true;
        // One encoder, once: for identifying a field, not watching one.
        console.log(`[resi] encoder payload shape: ${scrub(JSON.stringify(encoders[0]))}`);
      }
      const live = encoders.filter(encoderIsLive).length;
      return {
        ok: true,
        message: `Connected to Resi — ${plural(encoders.length, "encoder")}, ${live} streaming`,
      };
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  }

  /** Encoders to choose from, for the picker. Throws so the caller can report. The join is fetched fresh here so the picker names them. */
  async listEncoders(): Promise<{ id: string; name: string }[]> {
    const token = await this.ensureToken();
    const customerId = await this.ensureCustomerId(token);
    const [list, events] = await Promise.all([
      this.fetchEncoderStatus(token, customerId),
      // A picker that names most encoders beats one that errors because the join blinked.
      this.fetchEvents(token, customerId).catch(() => [] as ResiEvent[]),
    ]);
    const named = encoderNamesFrom(events);
    return list.map((e) => ({ id: e.uuid, name: e.name || named.get(e.uuid) || e.uuid }));
  }

  private async json<T>(url: string, init: RequestInit): Promise<T> {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) {
      // 401 usually means wrong credentials, not a changed shape.
      if (res.status === 401) throw new CredentialsRejectedError("Resi rejected the username or password");
      throw new Error(`Resi returned HTTP ${res.status}`);
    }
    // Never res.json(): its error would quote the answer, and fetchToken reads a token through here.
    return (await parseJsonResponse(res, "Resi's answer")) as T;
  }

  /** Sign in: the one place credentials are sent, so test and poll cannot drift. */
  private async fetchToken(username: string, password: string): Promise<{ token: string; expiresInSec: number }> {
    const body = await this.json<{ access_token?: string; expires_in?: number }>(`${API}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, grant_type: "password_cookie" }),
    });
    if (!body.access_token) throw new Error("Resi returned no access token");
    return { token: body.access_token, expiresInSec: body.expires_in ?? 3600 };
  }

  private async ensureToken(): Promise<string> {
    // 60s of headroom: a token expiring mid-request would read as an auth error.
    if (this.token && Date.now() < this.tokenExpiresAt - 60_000) return this.token;
    const { username, password } = this;
    if (!username || !password) throw new Error("Resi is not configured");
    const { token, expiresInSec } = await this.fetchToken(username, password);
    // Cached only for the account it was issued to: a reconfigure in that await must not get the old token back.
    if (this.isAccount(username, password)) {
      this.token = token;
      this.tokenExpiresAt = Date.now() + expiresInSec * 1000;
    }
    return token;
  }

  /** Are these still the credentials this instance is configured with? */
  private isAccount(username: string | null, password: string | null): boolean {
    return username === this.username && password === this.password;
  }

  private async fetchCustomerId(token: string): Promise<string> {
    const me = await this.json<{ customerId?: string }>(`${API_V2}/users/me`, {
      headers: { Authorization: `X-Bearer ${token}` },
    });
    if (!me.customerId) throw new Error("Resi did not return a customer id");
    return me.customerId;
  }

  private async ensureCustomerId(token: string): Promise<string> {
    if (this.customerId) return this.customerId;
    const { username, password } = this;
    const customerId = await this.fetchCustomerId(token);
    // The same rule as the token: cached for the account that asked.
    if (this.isAccount(username, password)) this.customerId = customerId;
    return customerId;
  }

  /** One of the customer's lists. A 200 that is not a list (an error object, a changed shape) is a failed read, not an empty one. */
  private async customerList<T>(token: string, customerId: string, path: string, what: string): Promise<T[]> {
    const list = await this.json<unknown>(`${API}/customers/${encodeURIComponent(customerId)}/${path}`, {
      headers: { Authorization: `X-Bearer ${token}` },
    });
    if (!Array.isArray(list)) throw new Error(`Resi's ${what} was not a list`);
    return list as T[];
  }

  private fetchEncoderStatus(token: string, customerId: string): Promise<ResiEncoder[]> {
    return this.customerList(token, customerId, "encoders/status?wide=true", "encoder status");
  }

  private fetchEvents(token: string, customerId: string): Promise<ResiEvent[]> {
    return this.customerList(token, customerId, "events", "broadcast list");
  }

  /**
   * Refresh the cached /events join if due. Returns the failure (null on
   * success) rather than throwing, so a missing name does not put the
   * integration in error; the caller logs the transition. A failed attempt still
   * stamps `eventsFetchedAt`, so it retries on cadence, not every poll.
   */
  private async refreshEvents(token: string, customerId: string): Promise<string | null> {
    if (this.eventsFetchedAt && Date.now() - this.eventsFetchedAt < EVENTS_CACHE_MS) return this.eventsError;
    const { username, password } = this;
    try {
      const rows = await this.fetchEvents(token, customerId);
      // Another account's broadcasts and names are not this one's to cache.
      if (!this.isAccount(username, password)) return null;
      this.eventsFetchedAt = Date.now();
      this.events = rows;
      // Merged, not replaced: an aged-off broadcast keeps its learned name.
      for (const [id, name] of encoderNamesFrom(rows)) this.names.set(id, name);
      return null;
    } catch (err) {
      if (this.isAccount(username, password)) this.eventsFetchedAt = Date.now();
      return errorMessage(err);
    }
  }

  protected async connect(): Promise<void> {
    if (!this.running || !this.configured) return;
    const run = this.run;
    try {
      const token = await this.ensureToken();
      const customerId = await this.ensureCustomerId(token);
      const all = await this.fetchEncoderStatus(token, customerId);
      // The run, not `running`: a reconfigure restarts inside these awaits, and the old account's data must not be published or cached as the new one's.
      if (!this.current(run)) return;

      // After the status call and not fatal: it supplies names and a start, and the readout survives without it.
      const eventsError = await this.refreshEvents(token, customerId);
      if (!this.current(run)) return;
      if (eventsError !== this.eventsError) {
        this.eventsError = eventsError;
        if (eventsError) {
          console.warn(
            `[resi] broadcast list unavailable (${scrub(eventsError)}) — encoder names fall back to ids and the elapsed clock to what we observed`,
          );
        } else {
          console.log("[resi] broadcast list readable again — encoder names and reported start times are back");
        }
      }

      for (const e of all) if (e.name) this.names.set(e.uuid, e.name);
      const watched = selectedEncoders(all, this.encoderIds);
      const live = watched.filter(encoderIsLive);

      if (!this.last.connected) this.reachable(`Connected to Resi — watching ${watched.length || "all"} encoder(s)`);

      this.emitIfChanged({
        connected: true,
        live: live.length > 0,
        startedAt: this.startedFor(live),
        detail: this.nameList(live.length ? live : watched),
      });

      this.scheduleIn(this.inDemand ? POLL_MS : IDLE_POLL_MS, run);
    } catch (err) {
      // A replaced run's failure keeps the new run's state.
      if (this.current(run)) {
        // Only a refused token is dropped: a timeout or a 5xx keeps it, so a retry does not send the password again.
        if (err instanceof CredentialsRejectedError) {
          this.token = null;
          this.tokenExpiresAt = 0;
        }
        // What happened while it could not see is unknown: a stream that starts now was not watched starting.
        this.sawOffAir = false;
      }
      const msg = errorMessage(err);
      this.failAttempt(run, `status unavailable (${msg}) — backing off quietly`, `Can't reach Resi — ${msg}`);
    }
  }

  /** The sub-line: what these encoders are called. One writer; falls back to the uuid until the join answers. */
  private nameList(encoders: readonly ResiEncoder[]): string | null {
    return encoders.map((e) => this.names.get(e.uuid) ?? e.uuid).join(" + ") || null;
  }

  /**
   * Whether a previous successful poll found Resi reachable and not streaming:
   * what makes an elapsed clock honest, since the only derivable start is the
   * moment we watched it change. In memory: yesterday's sighting must not vouch for today.
   */
  private sawOffAir = false;

  /**
   * When the stream started, in order of trust: (1) a start Resi reports (the
   * /events row containing now); (2) one already established for this stream,
   * persisted so a restart mid-service keeps the number; (3) null, when found
   * already streaming and never seen to start. Widgets then show LIVE with no
   * number rather than time the integration.
   */
  private startedFor(live: ResiEncoder[]): string | null {
    if (!live.length) {
      // Off air and watching: the next stream is one we will see begin.
      streamStartStore.clear("resi");
      this.sawOffAir = true;
      return null;
    }

    const now = Date.now();
    const reported = live.map((e) => startedAtFrom(e, this.events, now)).filter((x): x is string => !!x);
    if (reported.length) {
      const earliest = new Date(Math.min(...reported.map((x) => Date.parse(x)))).toISOString();
      streamStartStore.remember("resi", earliest);
      return earliest;
    }

    const known = streamStartStore.known("resi");
    if (known) return known;

    // First sighting of this stream. Only trust a clock we started ourselves.
    return this.sawOffAir ? streamStartStore.observe("resi") : null;
  }

  override stop(): void {
    super.stop();
    this.token = null;
    this.tokenExpiresAt = 0;
    this.sawOffAir = false;
  }
}

export const resiService = new ResiService();
