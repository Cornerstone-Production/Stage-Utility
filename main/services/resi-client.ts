// One Resi account: its sign-in, and what has been cached from it.
//
// The service replaces the whole client when the credentials change, so an answer
// to the old account lands in an object nothing reads any more and cannot be cached
// for the new one.
//
// central.resi.io is undocumented: the Go Live API cannot list active schedules.
// X-Bearer with the password_cookie grant is what Resi's own web app uses.

import { CredentialsRejectedError, errorMessage } from "./errors.js";
import { parseJsonResponse } from "./parse-json.js";
import { encoderNamesFrom, type ResiEncoder, type ResiEvent } from "./resi-broadcasts.js";

const API = "https://central.resi.io/api/v3";
export const RESI_API_V2 = "https://central.resi.io/api_v2.svc";

const REQUEST_TIMEOUT_MS = 10_000;

/** How long the /events join is reused: names rarely change, so a minute costs a quarter of a 15s poll's requests. */
const EVENTS_CACHE_MS = 60_000;

export class ResiClient {
  private token: string | null = null;
  private tokenExpiresAt = 0;
  private customerId: string | null = null;

  /** The cached /events join, and when it was last asked for. */
  events: ResiEvent[] = [];
  private eventsFetchedAt = 0;
  /** Why the join is unavailable, or null. */
  eventsError: string | null = null;

  /** Encoder id -> name. Merged, not replaced: an aged-off broadcast keeps its learned name. */
  readonly names = new Map<string, string>();

  constructor(
    readonly username: string,
    private readonly password: string,
  ) {}

  /** Is this the client for these credentials? */
  isFor(username: string | null, password: string | null): boolean {
    return username === this.username && password === this.password;
  }

  forgetToken(): void {
    this.token = null;
    this.tokenExpiresAt = 0;
  }

  /** One signed-in GET. */
  async get(url: string): Promise<unknown> {
    return this.json(url, { headers: { Authorization: `X-Bearer ${await this.ensureToken()}` } });
  }

  /** One of the customer's lists. A 200 that is not a list (an error object, a changed shape) is a failed read, not an empty one. */
  async list<T>(path: string, what: string): Promise<T[]> {
    const list = await this.get(`${API}/customers/${encodeURIComponent(await this.ensureCustomerId())}/${path}`);
    if (!Array.isArray(list)) throw new Error(`Resi's ${what} was not a list`);
    return list as T[];
  }

  encoderStatus(): Promise<ResiEncoder[]> {
    return this.list("encoders/status?wide=true", "encoder status");
  }

  /**
   * Refresh the cached /events join if due. Returns the failure (null on
   * success) rather than throwing, so a missing name does not put the
   * integration in error; the caller logs the transition. A failed attempt still
   * stamps `eventsFetchedAt`, so it retries on cadence, not every poll.
   */
  async refreshEvents(): Promise<string | null> {
    if (this.eventsFetchedAt && Date.now() - this.eventsFetchedAt < EVENTS_CACHE_MS) return this.eventsError;
    try {
      this.events = await this.list<ResiEvent>("events", "broadcast list");
      for (const [id, name] of encoderNamesFrom(this.events)) this.names.set(id, name);
      return null;
    } catch (err) {
      return errorMessage(err);
    } finally {
      this.eventsFetchedAt = Date.now();
    }
  }

  private async json(url: string, init: RequestInit): Promise<unknown> {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) {
      // 401 usually means wrong credentials, not a changed shape.
      if (res.status === 401) throw new CredentialsRejectedError("Resi rejected the username or password");
      throw new Error(`Resi returned HTTP ${res.status}`);
    }
    // Never res.json(): its error would quote the answer, and the sign-in reads a token through here.
    return parseJsonResponse(res, "Resi's answer");
  }

  /** The one place credentials are sent, so test and poll cannot drift. */
  private async ensureToken(): Promise<string> {
    // 60s of headroom: a token expiring mid-request would read as an auth error.
    if (this.token && Date.now() < this.tokenExpiresAt - 60_000) return this.token;
    const body = (await this.json(`${API}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: this.username, password: this.password, grant_type: "password_cookie" }),
    })) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error("Resi returned no access token");
    this.token = body.access_token;
    this.tokenExpiresAt = Date.now() + (body.expires_in ?? 3600) * 1000;
    return this.token;
  }

  private async ensureCustomerId(): Promise<string> {
    if (this.customerId) return this.customerId;
    const me = (await this.get(`${RESI_API_V2}/users/me`)) as { customerId?: string };
    if (!me.customerId) throw new Error("Resi did not return a customer id");
    this.customerId = me.customerId;
    return this.customerId;
  }
}
