// One Resi account: its sign-in, and what has been cached from it.
//
// The service replaces the whole client when the credentials change, so an answer
// to the old account lands in an object nothing reads any more and cannot be cached
// for the new one.
//
// central.resi.io is undocumented: the Go Live API cannot list active schedules.
// X-Bearer with the password_cookie grant is what Resi's own web app uses.

import type { ResiInventoryDTO } from "../types/resi.js";
import { readCapped } from "./capped-download.js";
import { CredentialsRejectedError, errorMessage } from "./errors.js";
import { parseJsonResponse } from "./parse-json.js";
import { encoderNamesFrom, type ResiEncoder, type ResiEvent } from "./resi-broadcasts.js";
import { readDecoder, readEncoder } from "./resi-readings.js";

const API = "https://central.resi.io/api/v3";
const API_V2 = "https://central.resi.io/api_v2.svc";
const STATUS_API = "https://status.resi.io/api/v1";

const REQUEST_TIMEOUT_MS = 10_000;
/** Far above a long service's manifest. */
const MANIFEST_MAX_BYTES = 2 * 1024 * 1024;

/** How long the /events join is reused: names rarely change, so a minute costs a quarter of a 15s poll's requests. */
const EVENTS_CACHE_MS = 60_000;

export class ResiClient {
  private token: string | null = null;
  private tokenExpiresAt = 0;
  /** A sign-in under way: requests made together wait for the one. */
  private signingIn: Promise<string> | null = null;
  private customerId: string | null = null;

  /** The cached /events join, and when it was last asked for. */
  events: ResiEvent[] = [];
  private eventsFetchedAt = 0;
  /** Why the join is unavailable, or null. */
  eventsError: string | null = null;

  /**
   * The event each encoder last named as its own, null for none. One that cannot be read
   * just now is still on it: taking it for one that named none would match it by the clock.
   */
  readonly namedEvents = new Map<string, string | null>();

  /** Encoder id -> name. Merged, not replaced: an aged-off broadcast keeps its learned name. */
  readonly names = new Map<string, string>();

  constructor(
    readonly username: string,
    private readonly password: string,
  ) {}

  /** A name from an answer about the encoder itself, for one no broadcast has named. */
  learnName(id: string, name: string | null): void {
    if (name && !this.names.has(id)) this.names.set(id, name);
  }

  /** Is this the client for these credentials? */
  isFor(username: string, password: string): boolean {
    return username === this.username && password === this.password;
  }

  forgetToken(): void {
    this.token = null;
    this.tokenExpiresAt = 0;
  }

  /** One signed-in GET. A refused token is dropped, so the next request signs in again. */
  async get(url: string): Promise<unknown> {
    try {
      return await this.json(url, { headers: { Authorization: `X-Bearer ${await this.ensureToken()}` } });
    } catch (err) {
      if (err instanceof CredentialsRejectedError) this.forgetToken();
      throw err;
    }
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

  decoders(): Promise<unknown[]> {
    return this.list("venuedecoders", "decoder list");
  }

  telemetry(encoderId: string): Promise<unknown> {
    return this.unit(encoderId, "");
  }

  inputs(encoderId: string): Promise<unknown> {
    return this.unit(encoderId, "/minimum/option");
  }

  private async unit(encoderId: string, path: string): Promise<unknown> {
    return this.get(`${STATUS_API}/customers/${encodeURIComponent(await this.ensureCustomerId())}/encoders/${encodeURIComponent(encoderId)}${path}`);
  }

  /** A stream's manifest, from an address manifestUrl() passed. It is public: the sign-in is not sent with it, and a redirect could lead off Resi's host. */
  async manifest(url: string): Promise<string> {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Resi's media host returned HTTP ${res.status}`);
    const body = await readCapped(res, MANIFEST_MAX_BYTES);
    if (!body) throw new Error("Resi's stream manifest was too large to read");
    return body.toString("utf8");
  }

  /** Every encoder and decoder on the account, by name. */
  async inventory(): Promise<ResiInventoryDTO> {
    const [encoders, decoders] = await Promise.all([this.get(`${API_V2}/encoders`), this.decoders()]);
    if (!Array.isArray(encoders)) throw new Error("Resi's encoder list was not a list");
    const named = encoders.map(readEncoder).filter((e) => e !== null);
    for (const { id, name } of named) this.learnName(id, name);
    return {
      encoders: named,
      decoders: decoders.map(readDecoder).filter((d) => d !== null).map((d) => ({ id: d.id, name: d.name ?? "" })),
    };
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

  private async ensureToken(): Promise<string> {
    // 60s of headroom: a token expiring mid-request would read as an auth error.
    if (this.token && Date.now() < this.tokenExpiresAt - 60_000) return this.token;
    return (this.signingIn ??= this.signIn().finally(() => (this.signingIn = null)));
  }

  /** The one place credentials are sent, so test and poll cannot drift. */
  private async signIn(): Promise<string> {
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
    const me = (await this.get(`${API_V2}/users/me`)) as { customerId?: string };
    if (!me.customerId) throw new Error("Resi did not return a customer id");
    this.customerId = me.customerId;
    return this.customerId;
  }
}
