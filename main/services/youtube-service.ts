// youtube-service.ts — are we live on YouTube, and since when.
//
// TWO WAYS TO ASK, because the honest answer to "how do I set this up" depends
// on whether the stream is public.
//
//   API KEY (the default). Reads the channel's uploads playlist and then the
//   videos on it, the way any viewer's client could. Setup is a key and a
//   channel. It sees PUBLIC broadcasts only, which for a church streaming a
//   service to the world is every broadcast that matters — and it answers the
//   question that actually matters when Resi is restreaming here: is it
//   reaching viewers. It checks from outside rather than asking our own
//   account, which is the stronger signal.
//
//   OAUTH. `liveBroadcasts.list?mine=true` is authoritative and sees private
//   and unlisted broadcasts too. It costs a Google Cloud OAuth client, a
//   consent round-trip and a refresh token to look after. Worth it only if the
//   streams are not public.
//
// An API key cannot answer `mine=true` — that is a question about the
// authenticated channel — which is why the second mode exists at all rather
// than being a lighter spelling of the first.
//
// QUOTA IS A REAL CONSTRAINT either way. A project gets 10,000 units a day
// across every endpoint but two. OAuth costs 1 unit a poll; the key path costs
// 2 (playlist, then videos) after a one-off channel lookup that is cached for
// the life of the process.
//
// What is NOT affordable is the obvious-looking `search.list?eventType=live`,
// and the reason is a rate limit rather than a price: search has its OWN daily
// bucket of 100 CALLS, each costing 1 unit, separate from the 10,000. So the
// call is nearly free and still unusable — 100 a day is one every fifteen
// minutes, against a poll that runs every twenty seconds. It is not used here
// for that reason, and an optimiser reading "100 units" would reach for exactly
// the wrong fix.
//
// The two readings YouTube gives away are surfaced for the same reason: both
// `concurrentViewers` and `scheduledStartTime` arrive inside a response the
// poll already makes, so neither is a request and neither is a unit. Nothing
// here fetches a number it was not already being sent.
//
// Cadence rides the same service-window clamp every other integration uses:
// quick while it matters, slow the rest of the week. A 403 that mentions quota
// backs off to half an hour rather than hammering a door that will not open
// again until midnight Pacific.

import { errorMessage } from "./errors.js";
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
/** After YouTube says the quota is gone. It resets at midnight Pacific; there is
 *  nothing to be gained by asking sooner than this. */
const QUOTA_BACKOFF_MS = 1_800_000;

/** How many recent uploads to inspect. A live broadcast is by definition the
 *  newest thing on the channel, but a stream started right after an upload — or
 *  two streams in a morning — should not fall off the end. */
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

/**
 * Is this broadcast on air? (OAuth path.)
 *
 * `live` only. The lifecycle also has `testing` and `liveStarting`, and neither
 * is streaming to an audience — a "we are live" indicator that lights during a
 * test broadcast would be lying at exactly the moment somebody trusts it.
 */
export function broadcastIsLive(b: YouTubeBroadcast): boolean {
  return (b.status?.lifeCycleStatus ?? "").trim().toLowerCase() === "live";
}

/**
 * Is this video on air right now? (API-key path.)
 *
 * Two signals, and either is enough:
 *
 *   - `snippet.liveBroadcastContent === "live"`, YouTube's own flag.
 *   - a real start time with NO end time. A finished stream keeps its
 *     actualStartTime and gains an actualEndTime, and an ordinary upload has
 *     neither, so the pair distinguishes all three without the flag.
 *
 * The flag has been observed to lag the stream by a poll or two, and the
 * timestamps have been observed to lag the flag. Requiring both would mean
 * missing the first minute of a service; accepting either costs nothing,
 * because an ended stream fails both.
 */
export function videoIsLive(v: YouTubeVideo): boolean {
  if ((v.snippet?.liveBroadcastContent ?? "").trim().toLowerCase() === "live") return true;
  const d = v.liveStreamingDetails;
  return !!d?.actualStartTime && !d?.actualEndTime;
}

/**
 * Concurrent viewers across everything live, or null when nothing said.
 *
 * SUMMED, because the question is how many people are watching us, and two
 * simultaneous live videos on one channel is a thing that happens.
 *
 * Null and zero are different answers and are kept apart. YouTube omits
 * `concurrentViewers` when the owner has hidden the count and on a broadcast
 * too new to have one, and a widget reading "0 watching" over a stream with an
 * audience is worse than one reading nothing at all. Zero is only reported when
 * YouTube actually said zero.
 */
export function concurrentViewers(list: readonly YouTubeVideo[]): number | null {
  let total: number | null = null;
  for (const v of list) {
    const raw = v.liveStreamingDetails?.concurrentViewers;
    if (raw == null) continue;
    // A string in the JSON, but a number would parse too and Number("") is 0 —
    // which is exactly the wrong answer, so an empty value is skipped.
    const n = typeof raw === "string" && raw.trim() === "" ? NaN : Number(raw);
    if (!Number.isFinite(n) || n < 0) continue;
    total = (total ?? 0) + Math.floor(n);
  }
  return total;
}

/**
 * The scheduled start nearest to `now` among the broadcasts that have not
 * started, or null.
 *
 * UPCOMING only — a video with a scheduled time but no `actualStartTime` and no
 * `actualEndTime`. A finished stream keeps its `scheduledStartTime` for ever,
 * and reading that back would report every past service as a start that never
 * happened.
 *
 * Nearest to now, in either direction, because both halves are wanted: "it
 * begins in ten minutes" and "it should have begun three minutes ago" are the
 * same field read from the two sides of one instant. Where a channel has
 * several scheduled — a morning and an evening service — the one being asked
 * about is the one closest to the present.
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

/**
 * The uploads playlist for a channel id.
 *
 * YouTube's own convention: the uploads playlist of `UCxxxx` is `UUxxxx`. Only
 * used as a fallback — `channels.list` is asked first and its answer preferred,
 * because a documented field beats a string transform that happens to hold.
 */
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
  private quotaSpent = false;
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
      this.quotaSpent = false;
      this.uploadsPlaylist = null;
    }
    this.cfg = { ...next };
    this.resetReport();
    this.restart();
  }

  override start(): void {
    if (this.running || !this.configured) return;
    // The OAuth line says what that mode CANNOT see. Both absences are silent
    // on a widget — no viewer count reads exactly like a hidden one, and a
    // broadcast that never started is simply off air — so "why is it not amber"
    // has no other answer anywhere at 9am on a Sunday. Once, at start.
    console.log(
      this.cfg.mode === "key"
        ? "[youtube] polling live status (public channel)"
        : "[youtube] polling live status (OAuth) — no viewer count on this path, and a missed scheduled start is not visible until the broadcast is live",
    );
    super.start();
  }

  async test(cfg: YouTubeConfig): Promise<{ ok: boolean; message?: string }> {
    try {
      if (!configComplete(cfg)) return { ok: false, message: "Fill in the fields for the chosen mode first" };
      const { live, detail } = await this.look(cfg, { fresh: true });
      return {
        ok: true,
        message: live ? `Connected — live now: ${detail ?? "untitled"}` : "Connected to YouTube — nothing live right now",
      };
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────

  /**
   * @param apiKey Sent as a HEADER, never in the query string.
   *
   * It used to be `&key=...` on every URL. Google accepts either, and the header
   * is the better of the two: a key in a URL is written to proxy logs, browser
   * history, Referer headers and any intermediary that records paths, none of
   * which are places a credential should end up. A header is not logged by
   * default anywhere in that chain.
   *
   * It also stops the key -- read from the secrets store, so file data -- being
   * built into an outbound URL, which CodeQL reports as js/file-access-to-http.
   */
  private async json<T>(url: string, init?: RequestInit, apiKey?: string): Promise<T> {
    const res = await fetch(url, {
      ...init,
      headers: { ...(init?.headers ?? {}), ...(apiKey ? { "X-Goog-Api-Key": apiKey } : {}) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (isQuotaError(res.status, text)) {
        this.quotaSpent = true;
        throw new Error("YouTube's daily API quota is spent — it resets at midnight Pacific");
      }
      if (res.status === 400 || res.status === 403) {
        // Google says what it disliked — "incompatibleParameters",
        // "insufficientLivePermissions" — and the operator can act on that.
        // The generic hint used to name the API key in both modes; the OAuth
        // path has no API key to check.
        const hint = apiKey ? "check the API key and channel" : "check the OAuth client, its scope and the refresh token";
        throw new Error(`YouTube rejected the request (HTTP ${res.status}${googleReason(text)}) — ${hint}`);
      }
      throw new Error(`YouTube returned HTTP ${res.status}`);
    }
    const body = (await parseJsonResponse(res, "YouTube's answer")) as T;
    this.quotaSpent = false;
    return body;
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
      // Google's error_description is genuinely useful here — "Token has been
      // expired or revoked" tells the operator exactly what to redo.
      throw new Error(body.error_description || body.error || `Google returned HTTP ${res.status}`);
    }
    return body.access_token;
  }

  private async ensureAccessToken(cfg: YouTubeConfig): Promise<string> {
    if (this.accessToken && Date.now() < this.accessExpiresAt - 60_000) return this.accessToken;
    const token = await this.exchangeRefresh(cfg.clientId, cfg.clientSecret, cfg.refreshToken);
    // Cached only for the configuration that asked. A reconfigure inside that
    // await cleared the cache for different credentials, and the Test button
    // asks with credentials that are not saved yet; neither may leave a token
    // the poll then uses.
    if (this.isConfig(cfg)) {
      this.accessToken = token;
      // Google's access tokens are an hour; assume the short end rather than
      // parsing a field we would then have to trust.
      this.accessExpiresAt = Date.now() + 55 * 60_000;
    }
    return token;
  }

  // ── The two ways to look ──────────────────────────────────────────────────

  /**
   * The channel's uploads playlist.
   *
   * `channels.list` accepts an id or an @handle, so the operator can paste
   * either. One unit, once — the answer is cached for the life of the process
   * because a channel's uploads playlist does not change.
   */
  private async resolveUploads(cfg: YouTubeConfig): Promise<string> {
    if (this.uploadsPlaylist) return this.uploadsPlaylist;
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
  private async lookPublic(cfg: YouTubeConfig): Promise<Seen> {
    const uploads = await this.resolveUploads(cfg);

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
    // Read off the SAME response whether or not anything is live — a scheduled
    // start matters most when nothing is, which is the whole point of it.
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

  /**
   * OAuth path: our own broadcasts, private ones included. One unit.
   *
   * TWO OF THE FOUR READINGS ARE NOT AVAILABLE HERE, and adding them would cost
   * a request per poll each, which is why neither is added:
   *
   *   viewers — a `liveBroadcast` carries no audience figure. The count lives on
   *     the VIDEO of the same id, so it would be a second `videos.list` every
   *     poll. At the 20-second in-demand cadence that is 180 extra units an hour
   *     against a 10,000-a-day budget, on a wall display that is on all day.
   *   a MISSED start — `broadcastStatus` takes exactly one value and this asks
   *     for `active`, so a broadcast that is scheduled and has not begun is not
   *     in the answer at all. Seeing it means a second call for `upcoming`, on
   *     every poll of the 99% of the week when nothing is live.
   *
   * `scheduledStartTime` of a broadcast that IS live is free — it is in the
   * `snippet` already asked for — so a late start is still visible here. Only
   * the alarm before anything goes out needs the API-key path.
   */
  private async lookOwn(cfg: YouTubeConfig): Promise<Seen> {
    const token = await this.ensureAccessToken(cfg);
    const body = await this.json<{ items?: YouTubeBroadcast[] }>(
      // liveBroadcasts.list takes EXACTLY ONE filter — broadcastStatus, id or
      // mine. broadcastStatus already means "the authorised channel's
      // broadcasts", so it does the job of mine=true on its own; sending both
      // is answered with HTTP 400 incompatibleParameters, which is how this
      // mode shipped broken from 1.11.0 to 1.14.0.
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

  /** Whichever way this connection is set up to ask. */
  private async look(cfg: YouTubeConfig, opts: { fresh?: boolean } = {}): Promise<Seen> {
    // The test button must not report success off a cached channel lookup made
    // with the credentials the operator is in the middle of replacing.
    if (opts.fresh) this.uploadsPlaylist = null;
    return cfg.mode === "oauth" ? this.lookOwn(cfg) : this.lookPublic(cfg);
  }

  // ── Poll ──────────────────────────────────────────────────────────────────

  protected async connect(): Promise<void> {
    if (!this.running || !this.configured) return;
    const run = this.run;
    try {
      const seen = await this.look(this.cfg);
      // The run, not `running`: a reconfigure restarts inside this await, and
      // the old channel's answer must not be published as the new one's.
      if (!this.current(run)) return;

      if (!this.last.connected) {
        this.resetBackoff();
        this.report("connected", "Connected to YouTube");
      }

      this.emitIfChanged({ connected: true, ...seen });
      this.scheduleIn(this.inDemand ? POLL_MS : IDLE_POLL_MS);
    } catch (err) {
      // A failure of the run the operator replaced is not this run's: it must
      // not drop the new token, report, blank or arm the quota wait.
      if (!this.current(run)) return;
      const msg = errorMessage(err);
      this.noteOutage(`${msg} — backing off quietly`);
      // A refused token is worth dropping so the next attempt re-exchanges.
      this.accessToken = null;
      this.report("error", msg);
      this.goOffline();
      // Quota is not a connection problem and retrying does not fix it. Wait it
      // out rather than spending the next day's units re-asking every 3 seconds.
      if (this.quotaSpent) this.scheduleIn(QUOTA_BACKOFF_MS);
      else this.scheduleReconnect();
    }
  }

  override stop(): void {
    super.stop();
    this.accessToken = null;
    this.accessExpiresAt = 0;
  }
}

/** Does this config have what its own mode needs? Exported because the settings
 *  card and the service must agree about what "set up" means — a card that says
 *  ready over a service that will not start is the worst of both. */
export function configComplete(cfg: YouTubeConfig): boolean {
  return cfg.mode === "oauth"
    ? !!cfg.clientId && !!cfg.clientSecret && !!cfg.refreshToken
    : !!cfg.apiKey && !!cfg.channel;
}

export const youtubeService = new YouTubeService();
