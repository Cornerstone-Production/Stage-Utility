// A key can inspect public uploads. Reading mine=true requires OAuth.
// The chosen endpoints cost 1–2 quota units per poll. search.list has its own 100-call limit.
// A quota 403 backs polling off for 30 minutes.

import { CredentialsRejectedError, errorMessage } from "./errors.js";
import type { YouTubeStatusDTO } from "../types/stage.js";
import { StatusIntegration } from "./integration-base.js";
import { parseJsonResponse } from "./parse-json.js";

const OAUTH_TOKEN = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/youtube/v3";

const REQUEST_TIMEOUT_MS = 10_000;
/** While something is watching. */
const POLL_MS = 20_000;
/** Nobody watching. Keeps a week of idling near 700 units rather than 5,760. */
const IDLE_POLL_MS = 300_000;
/** After YouTube says the quota is gone; it resets at midnight Pacific. */
const QUOTA_BACKOFF_MS = 1_800_000;

/** How many recent uploads to inspect: a stream started right after an upload must not fall off the end. */
const RECENT_UPLOADS = 5;

const OFFLINE: YouTubeStatusDTO = {
  connected: false,
  live: false,
  startedAt: null,
  detail: null,
  viewers: null,
  scheduledStartAt: null,
};

export type YouTubeMode = "key" | "oauth";

export interface YouTubeConfig {
  mode: YouTubeMode;
  apiKey: string;
  /** A channel id (UC…) or an @handle. Resolved to an uploads playlist once. */
  channel: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/** As much of a liveBroadcast as the OAuth path reads. `scheduledStartTime` is
 *  in the `snippet` this path already asks for, so reading it costs nothing. */
export interface YouTubeBroadcast {
  id?: string;
  snippet?: {
    title?: string | null;
    actualStartTime?: string | null;
    scheduledStartTime?: string | null;
  } | null;
  status?: { lifeCycleStatus?: string | null } | null;
}

/** As much of a video as the API-key path reads. Every field is in the
 *  `liveStreamingDetails` part the poll already asks for. */
export interface YouTubeVideo {
  id?: string;
  snippet?: { title?: string | null; liveBroadcastContent?: string | null } | null;
  liveStreamingDetails?: {
    actualStartTime?: string | null;
    actualEndTime?: string | null;
    scheduledStartTime?: string | null;
    /** A STRING in the JSON — YouTube serialises unsigned longs that way. */
    concurrentViewers?: string | null;
  } | null;
}

/** Is this broadcast on air? (OAuth path.) `live` only: `testing` and `liveStarting` are not streaming to an audience. */
export function broadcastIsLive(b: YouTubeBroadcast): boolean {
  return (b.status?.lifeCycleStatus ?? "").trim().toLowerCase() === "live";
}

/**
 * Is this video on air right now? (API-key path.) Either signal is enough: the
 * `liveBroadcastContent === "live"` flag, or an actual start with no end time.
 * Each lags the other by a poll or two; an ended stream fails both.
 */
export function videoIsLive(v: YouTubeVideo): boolean {
  if ((v.snippet?.liveBroadcastContent ?? "").trim().toLowerCase() === "live") return true;
  const d = v.liveStreamingDetails;
  return !!d?.actualStartTime && !d?.actualEndTime;
}

/**
 * Concurrent viewers across everything live (summed), or null when nothing said.
 * Null and zero are different: YouTube omits the count when hidden, and "0 watching" would be a lie.
 */
export function concurrentViewers(list: readonly YouTubeVideo[]): number | null {
  let total: number | null = null;
  for (const v of list) {
    const raw = v.liveStreamingDetails?.concurrentViewers;
    if (raw == null) continue;
    // An empty value is skipped: Number("") is 0.
    const n = typeof raw === "string" && raw.trim() === "" ? NaN : Number(raw);
    if (!Number.isFinite(n) || n < 0) continue;
    total = (total ?? 0) + Math.floor(n);
  }
  return total;
}

/**
 * The scheduled start nearest to `now` among broadcasts not yet started, or null.
 * Upcoming only: a finished stream keeps its `scheduledStartTime`. Nearest in
 * either direction, so "begins in ten minutes" and "should have begun" both read.
 */
export function nextScheduledStart(list: readonly YouTubeVideo[], now: number): string | null {
  let best: number | null = null;
  for (const v of list) {
    const d = v.liveStreamingDetails;
    if (!d?.scheduledStartTime || d.actualStartTime || d.actualEndTime) continue;
    const t = Date.parse(d.scheduledStartTime);
    if (!Number.isFinite(t)) continue;
    if (best == null || Math.abs(t - now) < Math.abs(best - now)) best = t;
  }
  return best == null ? null : new Date(best).toISOString();
}

/** The earliest actual start among the live broadcasts, or null. */
export function earliestStart(list: readonly YouTubeBroadcast[]): string | null {
  const times = list
    .map((b) => b.snippet?.actualStartTime)
    .filter((x): x is string => typeof x === "string" && !!x)
    .map((x) => Date.parse(x))
    .filter(Number.isFinite);
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
}

/** The uploads playlist for a channel id (`UCxxxx` is `UUxxxx`); a fallback only, `channels.list` is asked first. */
export function uploadsPlaylistFrom(channelId: string): string | null {
  return /^UC[\w-]{20,}$/.test(channelId) ? `UU${channelId.slice(2)}` : null;
}

/** ": reason — message" from a Google error envelope, or "" when the body is not one. */
export function googleReason(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; errors?: { reason?: string }[] } };
    const reason = parsed.error?.errors?.[0]?.reason;
    const message = parsed.error?.message;
    if (!reason && !message) return "";
    return `: ${[reason, message].filter(Boolean).join(" — ")}`;
  } catch {
    return "";
  }
}

/** YouTube says the daily quota is spent. Its own type so the poll that hit it
 *  waits it out, and a Test click that hits it changes nothing for the poll. */
class QuotaSpentError extends Error {
  constructor() {
    super("YouTube's daily API quota is spent — it resets at midnight Pacific");
    this.name = "QuotaSpentError";
  }
}

/** Does this error mean the daily quota is spent? */
export function isQuotaError(status: number, body: string): boolean {
  return status === 403 && /quota/i.test(body);
}

/** Everything one look at YouTube learns — the DTO minus `connected`, which is
 *  whether the look itself succeeded. */
type Seen = Omit<YouTubeStatusDTO, "connected" | "rev">;

/** Reachable, and there is nothing to report. */
const NOTHING_SEEN: Seen = { live: false, startedAt: null, detail: null, viewers: null, scheduledStartAt: null };

const EMPTY: YouTubeConfig = {
  mode: "key",
  apiKey: "",
  channel: "",
  clientId: "",
  clientSecret: "",
  refreshToken: "",
};

class YouTubeService extends StatusIntegration<YouTubeStatusDTO> {
  private cfg: YouTubeConfig = EMPTY;

  private accessToken: string | null = null;
  private accessExpiresAt = 0;
  /** Resolved once per channel and kept: it does not change, and asking again
   *  every poll would double the quota cost of the cheap path. */
  private uploadsPlaylist: string | null = null;

  constructor() {
    super("youtube", "youtube:status", OFFLINE);
  }

  protected get configured(): boolean {
    return configComplete(this.cfg);
  }

  /** Outlasts the idle poll, so a box failing on alternate polls is one outage. */
  protected override get outageSettleMs(): number {
    return 2 * IDLE_POLL_MS;
  }

  /** Is `cfg` what this instance is configured with now, field for field? */
  private isConfig(cfg: YouTubeConfig): boolean {
    return (Object.keys(EMPTY) as (keyof YouTubeConfig)[]).every((k) => cfg[k] === this.cfg[k]);
  }

  configure(next: YouTubeConfig): void {
    const changed = !this.isConfig(next);
    if (changed) {
      // Anything cached belongs to the old credentials or the old channel.
      this.accessToken = null;
      this.accessExpiresAt = 0;
      this.uploadsPlaylist = null;
    }
    this.cfg = { ...next };
    this.reconfigure();
  }

  /** The OAuth line says what that mode cannot see (viewer count, a missed scheduled start); both are silent on a widget. */
  protected override get startNote(): string {
    return this.cfg.mode === "key"
      ? "polling live status (public channel)"
      : "polling live status (OAuth) — no viewer count on this path, and a missed scheduled start is not visible until the broadcast is live";
  }

  async test(cfg: YouTubeConfig): Promise<{ ok: boolean; message?: string }> {
    try {
      if (!configComplete(cfg)) return { ok: false, message: "Fill in the fields for the chosen mode first" };
      const { live, detail } = await this.look(cfg, true);
      return {
        ok: true,
        message: live ? `Connected — live now: ${detail ?? "untitled"}` : "Connected to YouTube — nothing live right now",
      };
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────

  /** Send the key in X-Goog-Api-Key to keep it out of URLs, proxy logs and Referer headers. */
  private async json<T>(url: string, init?: RequestInit, apiKey?: string): Promise<T> {
    const res = await fetch(url, {
      ...init,
      headers: { ...(init?.headers ?? {}), ...(apiKey ? { "X-Goog-Api-Key": apiKey } : {}) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (isQuotaError(res.status, text)) throw new QuotaSpentError();
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        const hint = apiKey ? "check the API key and channel" : "check the OAuth client, its scope and the refresh token";
        const message = `YouTube rejected the request (HTTP ${res.status}${googleReason(text)}) — ${hint}`;
        throw res.status === 401 ? new CredentialsRejectedError(message) : new Error(message);
      }
      throw new Error(`YouTube returned HTTP ${res.status}`);
    }
    return (await parseJsonResponse(res, "YouTube's answer")) as T;
  }

  private async exchangeRefresh(clientId: string, clientSecret: string, refreshToken: string): Promise<string> {
    const res = await fetch(OAUTH_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      error_description?: string;
      error?: string;
    };
    if (!res.ok || !body.access_token) {
      throw new Error(body.error_description || body.error || `Google returned HTTP ${res.status}`);
    }
    return body.access_token;
  }

  private async ensureAccessToken(cfg: YouTubeConfig): Promise<string> {
    if (this.accessToken && Date.now() < this.accessExpiresAt - 60_000) return this.accessToken;
    const token = await this.exchangeRefresh(cfg.clientId, cfg.clientSecret, cfg.refreshToken);
    // Cached only for the configuration that asked: a reconfigure or an unsaved Test must not leave a token the poll then uses.
    if (this.isConfig(cfg)) {
      this.accessToken = token;
      // Google's tokens last an hour; assume the short end rather than parse a field.
      this.accessExpiresAt = Date.now() + 55 * 60_000;
    }
    return token;
  }

  // ── The two ways to look ──────────────────────────────────────────────────

  /** The channel's uploads playlist: one unit, cached for the process (`channels.list` takes an id or an @handle). `fresh` asks without reading the cache. */
  private async resolveUploads(cfg: YouTubeConfig, fresh: boolean): Promise<string> {
    if (!fresh && this.uploadsPlaylist) return this.uploadsPlaylist;
    const channel = cfg.channel.trim();
    const by = channel.startsWith("@")
      ? `forHandle=${encodeURIComponent(channel)}`
      : `id=${encodeURIComponent(channel)}`;
    const body = await this.json<{
      items?: { contentDetails?: { relatedPlaylists?: { uploads?: string } } }[];
    }>(`${API}/channels?part=contentDetails&${by}`, undefined, cfg.apiKey);
    const uploads = body.items?.[0]?.contentDetails?.relatedPlaylists?.uploads ?? uploadsPlaylistFrom(channel);
    if (!uploads) throw new Error(`YouTube has no channel matching "${channel}"`);
    // The same rule as the token: another channel's playlist is not this one's.
    if (this.isConfig(cfg)) this.uploadsPlaylist = uploads;
    return uploads;
  }

  /** Public path: recent uploads, then their live details. Two units. */
  private async lookPublic(cfg: YouTubeConfig, fresh: boolean): Promise<Seen> {
    const uploads = await this.resolveUploads(cfg, fresh);

    const playlist = await this.json<{ items?: { contentDetails?: { videoId?: string } }[] }>(
      `${API}/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(uploads)}&maxResults=${RECENT_UPLOADS}`,
      undefined,
      cfg.apiKey,
    );
    const ids = (playlist.items ?? []).map((i) => i.contentDetails?.videoId).filter((x): x is string => !!x);
    if (!ids.length) return { ...NOTHING_SEEN };

    const videos = await this.json<{ items?: YouTubeVideo[] }>(
      `${API}/videos?part=snippet%2CliveStreamingDetails&id=${ids.map(encodeURIComponent).join("%2C")}`,
      undefined,
      cfg.apiKey,
    );
    const items = videos.items ?? [];
    // Read off the same response whether or not anything is live: a scheduled start matters most when nothing is.
    const scheduledStartAt = nextScheduledStart(items, Date.now());

    const live = items.filter(videoIsLive);
    if (!live.length) return { ...NOTHING_SEEN, scheduledStartAt };

    const starts = live
      .map((v) => v.liveStreamingDetails?.actualStartTime)
      .filter((x): x is string => !!x)
      .map((x) => Date.parse(x))
      .filter(Number.isFinite);
    return {
      live: true,
      startedAt: starts.length ? new Date(Math.min(...starts)).toISOString() : null,
      detail: live.map((v) => v.snippet?.title ?? v.id ?? "").filter(Boolean).join(" + ") || null,
      viewers: concurrentViewers(live),
      scheduledStartAt,
    };
  }

  /** OAuth sees no viewer count or missed scheduled start. Checking for that start would cost another call each poll. */
  private async lookOwn(cfg: YouTubeConfig): Promise<Seen> {
    const token = await this.ensureAccessToken(cfg);
    const body = await this.json<{ items?: YouTubeBroadcast[] }>(
      // liveBroadcasts takes exactly one filter.
      `${API}/liveBroadcasts?part=snippet%2Cstatus&broadcastStatus=active&maxResults=5`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const live = (body.items ?? []).filter(broadcastIsLive);
    const scheduled = live
      .map((b) => b.snippet?.scheduledStartTime)
      .filter((x): x is string => !!x)
      .map((x) => Date.parse(x))
      .filter(Number.isFinite);
    return {
      live: live.length > 0,
      startedAt: earliestStart(live),
      detail: live.map((b) => b.snippet?.title ?? b.id ?? "").filter(Boolean).join(" + ") || null,
      viewers: null,
      scheduledStartAt: scheduled.length ? new Date(Math.min(...scheduled)).toISOString() : null,
    };
  }

  /** Whichever way this connection is set up to ask. A Test asks `fresh`: past the poll's channel cache, without clearing it. */
  private async look(cfg: YouTubeConfig, fresh = false): Promise<Seen> {
    return cfg.mode === "oauth" ? this.lookOwn(cfg) : this.lookPublic(cfg, fresh);
  }

  // ── Poll ──────────────────────────────────────────────────────────────────

  protected async connect(): Promise<void> {
    if (!this.running || !this.configured) return;
    const run = this.run;
    try {
      const seen = await this.look(this.cfg);
      // The run, not `running`: a reconfigure restarts inside this await.
      if (!this.current(run)) return;

      this.reachable("Connected to YouTube");
      this.emitIfChanged({ connected: true, ...seen });
      this.scheduleIn(this.inDemand ? POLL_MS : IDLE_POLL_MS, run);
    } catch (err) {
      // Only a refused token is dropped, so a timeout or a 5xx does not cost a refresh exchange per retry; a replaced run's failure keeps the new run's.
      if (this.current(run) && err instanceof CredentialsRejectedError) {
        this.accessToken = null;
        this.accessExpiresAt = 0;
      }
      const msg = errorMessage(err);
      // Quota is not a connection problem: wait it out rather than re-asking every 3 seconds.
      this.failAttempt(run, `${msg} — backing off quietly`, msg, err instanceof QuotaSpentError ? QUOTA_BACKOFF_MS : undefined);
    }
  }

  override stop(): void {
    super.stop();
    this.accessToken = null;
    this.accessExpiresAt = 0;
  }
}

/** Does this config have what its mode needs? Exported so the settings card and the service agree on "set up". */
export function configComplete(cfg: YouTubeConfig): boolean {
  return cfg.mode === "oauth"
    ? !!cfg.clientId && !!cfg.clientSecret && !!cfg.refreshToken
    : !!cfg.apiKey && !!cfg.channel;
}

export const youtubeService = new YouTubeService();
