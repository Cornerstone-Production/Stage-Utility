// Fetch the published /api/v1/openapi.yaml before changing protocol fields.
// SSE starts live and has no keepalive. A parallel WebSocket takes over on its first delivered entry.
// If the WebSocket dies, reopen SSE. Deduplicate entries by ProdCom id.

import * as crypto from "node:crypto";
import * as http from "http";

import type { ProdcomChannelDTO, TranscriptLineDTO } from "../types/stage.js";
import { broadcast, channelInDemand } from "./broadcaster.js";
import { errorMessage } from "./errors.js";
import { scrub, scrubCause } from "./scrub.js";
import { ConnectionLifecycle, type ConnState } from "./integration-base.js";
import { DEFAULT_SETTLE_MS, OutageLog } from "./repeat-log.js";
import { armTimeout, cleared, clearedInterval, trailing } from "./timers.js";
import { createSseReader, keepSocketAlive, parseSseBlock, SSE_MAX_BUFFER, type SseEvent } from "./sse-reader.js";

const RECONNECT_MS = 4000;
/** Cap for one raw frame under `PRODCOM_DEBUG=1`; scrub()'s default 200 would cut a frame short. */
const RAW_FRAME_LOG_MAX = 10_000;
/** Half-open TCP can go quiet without emitting an error. WebSocket has its own heartbeat. */
const SOCKET_KEEPALIVE_MS = 30_000;

/** Backstop only because the SSE endpoint sends no keepalive. */
const STREAM_IDLE_MS = 15 * 60_000;

/** Allow three missed 30-second pings before treating the WebSocket as dead. */
const WS_HEARTBEAT_TIMEOUT_MS = 90_000;

/** Tie these retries to SSE reconnects so a healthy fallback stays undisturbed. */
const WS_RETRY_EVERY = 3;

/** Known-silent boxes get fewer reconnect-driven re-tests because each costs a REST read and a socket. */
const WS_SILENT_RETRY_EVERY = 20;

/** A healthy SSE fallback never increments the reconnect counter, so retry on a clock too. */
const WS_RETRY_INTERVAL_MS = 5 * 60_000;

/** Space out timed re-tests on known-silent boxes because each costs a REST read and a socket. */
const WS_SILENT_RETRY_INTERVAL_MS = 30 * 60_000;

/** Heartbeats prove the peer is alive. Check REST for missed entries when delivery is still unproven. */
const WS_SILENCE_CHECK_MS = 60_000;

const WS_SILENCE_CHECK_PAGE_SIZE = 100;

const SILENT_SOCKET_CARD_MESSAGE = "Fallback stream — the websocket carried no transcript";

const RETESTING_CARD_MESSAGE = "Re-testing the websocket that carried no transcript";

/** Use a stable outage kind for deduplication. */
const SILENT_SOCKET_REASON = "opened but delivered no transcript";

function everyMs(ms: number): string {
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`;
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
}

/** A stalled peer can hit the inactivity timeout before the overall deadline. */
const PROBE_TIMEOUT_MS = 4000;

/** A trickling peer can reset inactivity indefinitely, so cap the probe by wall time. */
const PROBE_DEADLINE_MS = 6000;

const PROBE_BODY_BYTES = 200;

/** Lets tests distinguish the diagnostic probe from the live client. */
export const PROBE_USER_AGENT = "stage-utility-upgrade-probe";

const MAX_LINES = 100;

/** Live captions, not history: finals older than this leave the buffer and are skipped on backfill. */
const LINE_MAX_AGE_MS = 4 * 60 * 60_000;

/** The box clamps transcript pages at 200. */
const BACKFILL_PAGE_SIZE = 200;

/** Hard stop on backfill paging: a box with a wrong clock makes `since` match everything. Hitting it is logged. */
const BACKFILL_MAX_PAGES = 20;

/** Throttle for re-fetching channels when a line arrives on an id with no colour. */
const CHANNEL_REFRESH_MIN_MS = 60_000;

// Partials coalesce into one full-buffer broadcast per window; finals push immediately.
const TRANSCRIPT_THROTTLE_MS = 250;

/** An un-updated partial is dropped after this: a renamed channel sends its final under a new key, stranding the old partial. */
const PARTIAL_TTL_MS = 30_000;

/** Stale-partial sweep interval; runs only while `partials` is non-empty. */
const PARTIAL_SWEEP_MS = 5_000;

/** A still-updating partial open this long gets a log line; measured from firstSeenAt, not seenAt. */
const PARTIAL_LOG_AFTER_MS = 60_000;
/** How often the still-open log repeats for a partial that keeps surviving. */
const PARTIAL_LOG_REPEAT_MS = 5 * 60_000;

/**
 * Keys an entry may sit under in a WebSocket frame. The spec does not pin the event envelope, so
 * the entry is found by its required fields (`text`, `channelId`), never by envelope name.
 */
const WS_ENTRY_CONTAINERS = ["data", "entry", "transcript", "payload"] as const;

/** `source` on a TranscriptEntry: what produced the line. Only `audio` is
 *  somebody speaking; see shouldCaption(). */
type EntrySource = "audio" | "typed" | "automation";

/** The `source` of an entry that is not speech, or null. A missing `source` counts as speech so older builds keep captions. */
function nonAudioSource(entry: Record<string, unknown>): EntrySource | null {
  const source = str(entry, "source");
  return source === null || source === "audio" ? null : (source as EntrySource);
}

/** Is this entry somebody speaking? The same rule, read the other way round. */
function isSpokenAudio(entry: Record<string, unknown>): boolean {
  return nonAudioSource(entry) === null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function str(o: Record<string, unknown>, k: string): string | null {
  const v = o[k];
  return typeof v === "string" && v.trim() ? v : null;
}
function bool(o: Record<string, unknown>, k: string): boolean | null {
  const v = o[k];
  return typeof v === "boolean" ? v : null;
}

/** ISO 8601 to whole seconds, the only form `?since=` accepts: ProdCom 2.3.2 silently ignores the millisecond form. */
function sinceParam(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Normalize a raw color value to a CSS color string, or null. Accepts hex with
 *  or without a leading "#" (3/4/6/8 digits) and passes through named colors. */
function normalizeColor(raw: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^#?[0-9a-f]{3,8}$/i.test(s)) return s.startsWith("#") ? s : `#${s}`;
  return /^[a-z]+$/i.test(s) ? s : null; // CSS named color, else ignore
}

// Keep raw text in the buffer and redact in getBuffer(). Keyword text stays on the server, with only counts logged.

// Match case-insensitive substrings per the Keyword schema, using one asterisk per matched character.
// Use a regex against the original text because lowercasing can shift offsets at U+0130.
function keywordPattern(text: string): RegExp | null {
  const trimmed = text.trim();
  // An empty keyword would match at every position and asterisk the whole line.
  if (!trimmed) return null;
  return new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
}

/** Merge spans over the original text so keyword order cannot change the result. */
export function redactText(text: string, patterns: readonly RegExp[]): { text: string; redactions: number } {
  if (!text || patterns.length === 0) return { text, redactions: 0 };

  const spans: { start: number; end: number }[] = [];
  for (const pattern of patterns) {
    for (const m of text.matchAll(pattern)) {
      if (m[0].length === 0) continue;
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  if (spans.length === 0) return { text, redactions: 0 };

  spans.sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    // Use <= so touching spans count as one.
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }

  let out = "";
  let cursor = 0;
  for (const span of merged) {
    out += text.slice(cursor, span.start) + "*".repeat(span.end - span.start);
    cursor = span.end;
  }
  return { text: out + text.slice(cursor), redactions: merged.length };
}

/** Only isSensitive === true marks a keyword for redaction. */
export function sensitivePatterns(rows: unknown[]): RegExp[] {
  const out: RegExp[] = [];
  for (const row of rows) {
    const rec = asRecord(row);
    if (!rec || bool(rec, "isSensitive") !== true) continue;
    const text = str(rec, "text");
    const pattern = text && keywordPattern(text);
    if (pattern) out.push(pattern);
  }
  return out;
}

type PartialEntry = {
  line: TranscriptLineDTO;
  /** Local receive time of the last change, used for expiry. */
  seenAt: number;
  /** Local receive time of the first partial, even if its text changes. */
  firstSeenAt: number;
  resendsUnchanged: number;
  textChanges: number;
  lastLoggedAt: number | null;
};

type FinalEntry = {
  line: TranscriptLineDTO;
  receivedAt: number;
};

export type BackfillResult = {
  added: number;
  skipped: number;
  pages: number;
  /** Set when a page failed; `added` still reports what landed before it. */
  error?: string;
};

type ChannelMeta = { name: string | null; color: string | null };

type PageRow = { id: string; spoken: boolean };

export class ProdComService extends ConnectionLifecycle {
  /** Wall clock, overridable so a test can age a partial without waiting 30s. */
  protected now(): number {
    return Date.now();
  }

  private host: string | null = null;
  private port: number | null = null;
  private apiKey: string | null = null;

  /** Open SSE until the WebSocket proves delivery, and reopen it on demotion. */
  private req: http.ClientRequest | null = null;
  /** True only after the SSE 200 response. A pending request can still exist. */
  private sseUp = false;
  private ws: WebSocket | null = null;
  /** Handshake completed, even during probation. */
  private wsOpen = false;
  private sseIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private wsHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private wsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Disarmed when transcript delivery is proven. */
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Newest-page ids at the start of this socket's silence window. */
  private wsBaselineIds: Set<string> | null = null;
  /** Ids this socket has already accounted for. */
  private wsDeliveredIds = new Set<string>();
  /** Id-less delivery makes an unmatched REST row inconclusive. */
  private wsDeliversWithoutIds = false;
  /** First delivery proves the WebSocket and promotes it. */
  private wsDelivered = false;
  /** Delivery since the current post-promotion check began. */
  private wsDeliveredThisWindow = false;

  /** Omit the subscribe frame if its filter may suppress delivery. */
  private wsSubscribeFilterSuspect = false;

  /** The box opened a socket but delivered no transcript in either subscription mode. */
  private wsSilentBox = false;
  /** Tracks the last attempt's reason, which can change while the box remains known silent. */
  private wsLastGiveUpWasSilence = false;

  /** Whether the next connection pass should try a WebSocket. */
  private useWebSocket = true;
  private sseReconnects = 0;
  private wsProbeInFlight = false;
  /** Held so teardown can destroy an in-flight probe. */
  private wsProbeRequest: http.ClientRequest | null = null;
  /** Distinguishes a probe's socket from a newer connection attempt. */
  private wsAttempts = 0;
  /** Invalidates in-flight work on teardown. */
  private connectionEpoch = 0;
  /** True once the WebSocket has replaced the SSE fallback. */
  private onWebSocket = false;

  /** Deduplicate WebSocket outages independently of SSE. */
  private readonly wsOutages = new OutageLog(this.wsOutageSettleMs);

  /** id → {name, colour} from GET /api/v1/channels. */
  private channels = new Map<string, ChannelMeta>();
  private channelsFetchedAt = 0;
  private channelRefreshInFlight = false;
  /** Serialised last "prodcom:channels" broadcast; an identical refresh pushes nothing. */
  private lastChannelsBroadcast: string | null = null;

  /** Compiled `isSensitive` keywords, global or per channel. Only redactLine() reads them; never serialised, broadcast or logged. */
  private globalSensitive: RegExp[] = [];
  private channelSensitive = new Map<string, RegExp[]>();
  /** Counts of the last load, so the log fires on a change. */
  private lastKeywordSummary: string | null = null;
  /** One "redaction is running" line per connection. */
  private redactionLogged = false;

  /** Hide sensitive keywords on the way out (on by default, like ProdCom's own UI). Server-side: a client toggle would mean the raw text already left. */
  private redactSensitive = true;

  /** Per-connection "log this once" flags, cleared in teardown(). */
  private wsEnvelopeLogged = false;
  private wsUnknownFrameLogged = false;
  /** One line per connection when a line seen on both transports is suppressed as a duplicate. */
  private duplicateFinalLogged = false;
  private skippedSources = new Map<string, number>();

  private seq = 0;
  private readonly transcriptThrottle = trailing(TRANSCRIPT_THROTTLE_MS, () => this.flushTranscript());

  /** Finalised lines (rolling) + the current partial per channel. Staleness uses OUR receive time (`seenAt`), never the peer's clock. */
  private finals: FinalEntry[] = [];
  private partials = new Map<string, PartialEntry>();
  /** Ids on screen at the last Clear: backfill skips up to the newest one. Ids, not a time, so ProdCom's own order decides. Kept across reconnects, cleared by configure(), not persisted. */
  private clearedIds = new Set<string>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Channel keys already logged as "final with no matching partial": once per key per connection. */
  private orphanFinalLogged = new Set<string>();

  /** Test seam: whether the stale-partial sweep is currently armed. */
  protected get partialSweepActive(): boolean {
    return this.sweepTimer !== null;
  }

  /** Test seam: the WebSocket has been promoted (delivery proven, SSE fallback closed). */
  protected get onWebSocketTransport(): boolean {
    return this.onWebSocket;
  }

  /** Test seam: a WebSocket handshake is complete, proven or not; says nothing about the SSE fallback. */
  protected get wsAttemptOpen(): boolean {
    return this.wsOpen;
  }

  /** Test seam: the SSE fallback is actually streaming. */
  protected get sseStreamUp(): boolean {
    return this.sseUp;
  }

  /** Test seam: the silence check's entry-id baseline. */
  protected get wsBaseline(): ReadonlySet<string> | null {
    return this.wsBaselineIds;
  }

  /** Test seam: delivered ids still excusing rows REST has not shown yet. */
  protected get wsDeliveredIdCount(): number {
    return this.wsDeliveredIds.size;
  }

  // Test seams for the real-time constants: faking setTimeout breaks undici's WebSocket, so tests override these.
  protected get heartbeatTimeoutMs(): number {
    return WS_HEARTBEAT_TIMEOUT_MS;
  }
  protected get streamIdleMs(): number {
    return STREAM_IDLE_MS;
  }
  protected get reconnectMs(): number {
    return RECONNECT_MS;
  }
  protected get wsRetryIntervalMs(): number {
    return WS_RETRY_INTERVAL_MS;
  }
  protected get wsSilentRetryIntervalMs(): number {
    return WS_SILENT_RETRY_INTERVAL_MS;
  }
  protected get wsSilenceCheckMs(): number {
    return WS_SILENCE_CHECK_MS;
  }
  /** OutageLog's settle window; a seam because a silent box's half-hour re-test is past any default window. */
  protected get wsOutageSettleMs(): number {
    return DEFAULT_SETTLE_MS;
  }
  protected get probeDeadlineMs(): number {
    return PROBE_DEADLINE_MS;
  }

  /** Test seam: whether the fallback's WebSocket retry is currently armed. */
  protected get wsRetryArmed(): boolean {
    return this.wsRetryTimer !== null;
  }

  /** Test seam: the box accepts a socket and carries nothing on it. */
  protected get boxKnownSilent(): boolean {
    return this.wsSilentBox;
  }

  /** Test seam: the SSE stream's REST prime (channels, keywords, backfill). */
  protected priming: Promise<void> = Promise.resolve();
  /** Test seam: the WebSocket's own baseline read; separate from `priming` so neither onopen overwrites the other's promise. */
  protected wsBaselinePriming: Promise<void> = Promise.resolve();

  constructor() {
    super("prodcom", "prodcom:transcript");
  }

  protected get configured(): boolean {
    return !!this.host && !!this.port;
  }

  configure(host: string, port: number, apiKey: string | null): void {
    this.host = host?.trim() || null;
    this.port = port > 0 ? Math.floor(port) : null;
    this.apiKey = apiKey?.trim() || null;
    this.useWebSocket = true;
    this.sseReconnects = 0;
    // Nothing learned about the old box or key (outage run, WebSocket verdicts) holds for a new one.
    this.wsOutages.forget();
    this.wsSubscribeFilterSuspect = false;
    this.wsSilentBox = false;
    this.wsLastGiveUpWasSilence = false;
    // Ids from the old box mean nothing on a new one.
    this.clearedIds.clear();
    this.resetReport();
    this.restart();
  }

  override start(): void {
    if (this.running || !this.configured) return;
    console.log(`[prodcom] connecting ${scrub(this.host)}:${scrub(this.port)}`);
    super.start();
  }

  protected override teardown(): void {
    this.connectionEpoch += 1;
    this.clearSseIdleWatchdog();
    this.clearWebSocketRetry();
    this.dropFallbackStream();
    // Its result is discarded by the epoch check, but the socket would keep reading.
    this.wsProbeRequest?.destroy();
    this.wsProbeRequest = null;
    this.closeSocket();
    this.onWebSocket = false;
    this.wsEnvelopeLogged = false;
    this.wsUnknownFrameLogged = false;
    this.duplicateFinalLogged = false;
    // Per-connection, unlike wsSubscribeFilterSuspect and wsSilentBox, which describe the box.
    this.wsBaselineIds = null;
    this.wsDeliveredIds.clear();
    this.wsDeliversWithoutIds = false;
    this.wsDelivered = false;
    this.wsDeliveredThisWindow = false;
    this.skippedSources.clear();
    // The keyword list is KEPT: if the re-read fails, the last known words must still redact.
    this.lastKeywordSummary = null;
    // A fresh connection announces its channel list at least once.
    this.lastChannelsBroadcast = null;
    this.redactionLogged = false;
    // Partials are dropped (an orphan would sit under every real line); finals are kept so a reconnect does not blank a display.
    this.partials.clear();
    this.syncPartialSweep();
    this.orphanFinalLogged.clear();
  }

  private closeSocket(): void {
    // Before the early return: ws.onclose nulls `this.ws` itself, and its check must not outlive it.
    this.clearSilenceCheck();
    this.clearWsHeartbeatWatchdog();
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    this.wsOpen = false;
    // Clear handlers first so close() cannot schedule a reconnect.
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    ws.close();
  }

  private armSseIdleWatchdog(): void {
    this.clearSseIdleWatchdog();
    this.sseIdleTimer = armTimeout(() => {
      console.warn(`[prodcom] no transcript data for ${scrub(this.streamIdleMs / 1000)}s — treating the stream as dead`);
      this.report("error", "Transcript stream went silent — reconnecting");
      this.dropFallbackStream();
      this.scheduleReconnect();
    }, this.streamIdleMs);
    this.sseIdleTimer.unref?.();
  }

  private clearSseIdleWatchdog(): void {
    this.sseIdleTimer = cleared(this.sseIdleTimer);
  }

  /** The heartbeat timer decides whether to demote or give up because closeSocket clears onclose. */
  private armWsHeartbeatWatchdog(): void {
    this.clearWsHeartbeatWatchdog();
    this.wsHeartbeatTimer = armTimeout(() => {
      console.warn(
        `[prodcom] no websocket frame for ${scrub(Math.round(this.heartbeatTimeoutMs / 1000))}s — ` +
          `heartbeat missed, treating the connection as dead`,
      );
      const wasPromoted = this.onWebSocket;
      this.closeSocket();
      if (wasPromoted) {
        this.demoteFromPromoted("the websocket stopped answering (heartbeat missed)");
      } else {
        this.giveUpOnUnprovenWebSocket("the websocket stopped answering (heartbeat missed)");
      }
    }, this.heartbeatTimeoutMs);
    this.wsHeartbeatTimer.unref?.();
  }

  private clearWsHeartbeatWatchdog(): void {
    this.wsHeartbeatTimer = cleared(this.wsHeartbeatTimer);
  }

  /** Null req before destroy so connectSse's identity guards ignore events from this deliberate drop. */
  private dropFallbackStream(): void {
    this.clearSseIdleWatchdog();
    this.sseUp = false;
    const req = this.req;
    this.req = null;
    req?.destroy();
  }

  /** noteWebSocketDown logs a refusal once, while runSilenceCheck logs each accepted but silent retry. */
  private armWebSocketRetry(): void {
    this.clearWebSocketRetry();
    if (this.useWebSocket) return; // already on it, or already about to try
    const interval = this.wsSilentBox ? this.wsSilentRetryIntervalMs : this.wsRetryIntervalMs;
    this.wsRetryTimer = armTimeout(() => {
      this.wsRetryTimer = null;
      if (!this.running || this.onWebSocket || this.ws || !this.host || !this.port) return;
      this.connectWebSocket(this.host, this.port);
    }, interval);
    this.wsRetryTimer.unref?.();
  }

  private clearWebSocketRetry(): void {
    this.wsRetryTimer = cleared(this.wsRetryTimer);
  }

  // ── The socket that opens and says nothing ────────────────────────────────

  private armSilenceCheck(): void {
    this.clearSilenceCheck();
    this.silenceTimer = armTimeout(() => {
      this.silenceTimer = null;
      this.settle(this.runSilenceCheck(), "silence check");
    }, this.wsSilenceCheckMs);
    this.silenceTimer.unref?.();
  }

  private clearSilenceCheck(): void {
    this.silenceTimer = cleared(this.silenceTimer);
  }

  /** Compare socket identity because an ordinary drop does not advance connectionEpoch. */
  private silenceCheckStillOpen(ws: WebSocket | null): boolean {
    return this.running && this.wsOpen && ws !== null && this.ws === ws;
  }

  /** Protected for prodcom-backoff.test.ts. */
  protected noteWebSocketDelivered(): void {
    this.wsDeliveredThisWindow = true;
    if (this.wsDelivered) return;
    this.wsDelivered = true;
    this.wsLastGiveUpWasSilence = false;
    this.clearSilenceCheck();
    if (this.wsSilentBox) {
      this.wsSilentBox = false;
      console.log(
        `[prodcom] the websocket is carrying the transcript again ` +
          `(${scrub(this.wsSubscribeFilterSuspect ? "no subscribe frame sent" : "subscribed to the transcript stream")}) — ` +
          `captions stay on it`,
      );
    } else if (this.wsSubscribeFilterSuspect) {
      console.log(
        `[prodcom] the websocket delivers the transcript with no subscribe frame sent — ` +
          `ProdCom's subscribe filter is what was swallowing it`,
      );
    }
    if (!this.onWebSocket) this.promoteWebSocket();
  }

  private promoteWebSocket(): void {
    this.onWebSocket = true;
    // Start a fresh silence baseline when the socket takes over.
    this.wsBaselineIds = null;
    this.dropFallbackStream();
    console.log(
      `[prodcom] the websocket delivered a transcript entry — captions move to it and the SSE fallback closes`,
    );
    this.report("connected", `Streaming from ${this.host}:${this.port}`);
    this.armSilenceCheck();
    // Backfill to catch any final still in flight when SSE closed.
    if (this.host && this.port) this.priming = this.backfillNow(this.host, this.port);
  }

  private async fetchTranscriptSlice(
    host: string,
    port: number,
    offset: number,
    limit: number,
  ): Promise<{ ok: true; rows: PageRow[]; total: number } | { ok: false; error: string }> {
    let body: string;
    try {
      body = await this.getJson(host, port, `/api/v1/transcript?limit=${limit}&offset=${offset}`);
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
    const parsed = asRecord(safeJson(body));
    const data = parsed?.["data"];
    if (!Array.isArray(data)) return { ok: false, error: "response had no data array" };
    const total = asRecord(parsed?.["meta"])?.["totalCount"];
    if (typeof total !== "number" || !Number.isFinite(total) || total < 0) {
      return { ok: false, error: "the transcript row count was missing from ProdCom's response" };
    }
    const rows: PageRow[] = [];
    for (const row of data) {
      const entry = asRecord(row);
      const id = entry && str(entry, "id");
      if (entry && id) rows.push({ id, spoken: isSpokenAudio(entry) });
    }
    return { ok: true, rows, total: Math.floor(total) };
  }

  /** ProdCom pages oldest first. Read the newest page and compare ids because rolling retention can replace rows without changing the count, and peer timestamps can skew. */
  private async readNewestPage(
    host: string,
    port: number,
  ): Promise<{ ok: true; rows: PageRow[] } | { ok: false; error: string }> {
    // Recheck the connection epoch before the second read.
    const epoch = this.connectionEpoch;
    const first = await this.fetchTranscriptSlice(host, port, 0, 1);
    if (epoch !== this.connectionEpoch) return { ok: false, error: "the connection was replaced" };
    if (!first.ok) return first;
    if (first.total <= 1) return { ok: true, rows: first.rows };
    const offset = Math.max(0, first.total - WS_SILENCE_CHECK_PAGE_SIZE);
    return this.fetchTranscriptSlice(host, port, offset, WS_SILENCE_CHECK_PAGE_SIZE);
  }

  /** Spoken rows this socket has not accounted for: not in `baseline`, not in wsDeliveredIds. */
  private missedSpokenRows(rows: PageRow[], baseline: ReadonlySet<string>): PageRow[] {
    return rows.filter((r) => r.spoken && !baseline.has(r.id) && !this.wsDeliveredIds.has(r.id));
  }

  /**
   * Shared tail of both silence-check modes. A REST failure is logged through OutageLog and re-armed:
   * "no lines" and "could not ask" must never be confused, or a working transport gets torn down.
   * A null `baseline` makes this page the baseline and judges nothing this round.
   * Returns null when the caller is done (the failure branch already re-armed).
   */
  private resolveMissedAgainstBaseline(
    page: { ok: true; rows: PageRow[] } | { ok: false; error: string },
    baseline: ReadonlySet<string> | null,
    quiet: string,
    promoted: boolean,
  ): PageRow[] | null {
    if (!page.ok) {
      const out = this.wsOutages.fail("silence-check", page.error, this.now());
      if (out.log) {
        console.warn(
          `[prodcom] could not check whether the ${scrub(promoted ? "promoted " : "")}websocket is missing transcript ` +
            `lines (${scrubCause(page.error)}) — leaving it alone and asking again in ${scrub(quiet)}${scrub(out.note)}`,
        );
      }
      this.armSilenceCheck();
      return null;
    }
    const askable = this.wsOutages.ok("silence-check", this.now());
    if (askable.log) console.log(`[prodcom] the silent-socket check can reach ProdCom again${scrub(askable.note)}`);

    const missed = baseline === null ? [] : this.missedSpokenRows(page.rows, baseline);
    // Move past this page so no row is judged twice.
    this.adoptBaseline(page.rows);
    if (baseline === null) {
      console.debug(`[prodcom] the ${scrub(promoted ? "promoted " : "")}websocket's silence check read its baseline — judging from the next window`);
    }
    return missed;
  }

  /** Make `rows` the baseline and drop their delivered ids, so a promoted socket does not keep one id per utterance forever. */
  private adoptBaseline(rows: PageRow[]): void {
    this.wsBaselineIds = new Set(rows.map((r) => r.id));
    for (const r of rows) this.wsDeliveredIds.delete(r.id);
  }

  /** The silence check; its log lines answer "why is the captions strip empty". */
  private async runSilenceCheck(): Promise<void> {
    const host = this.host;
    const port = this.port;
    // Captured before any await to tell it from a replacement.
    const ws = this.ws;
    if (!this.silenceCheckStillOpen(ws) || !host || !port) return;
    // everyMs, not Math.round(ms / 1000): the test seam is in milliseconds and would print "0s".
    const quiet = everyMs(this.wsSilenceCheckMs);

    if (this.onWebSocket) {
      await this.runPromotedSilenceCheck(host, port, ws, quiet);
      return;
    }

    // Probation: a known-silent box must deliver within one interval or fall back. No REST call.
    if (this.wsSilentBox) {
      console.warn(
        `[prodcom] the websocket has carried no transcript in ${scrub(quiet)} and this box has failed ` +
          `that test before — captions stay on the SSE fallback, and the next re-test will connect ` +
          `${scrub(this.alternateSubscribeMode())}`,
      );
      this.giveUpOnUnprovenWebSocket(SILENT_SOCKET_REASON);
      return;
    }

    // Null when the open-time read failed (see resolveMissedAgainstBaseline).
    const baseline = this.wsBaselineIds;

    // Captured before the await: stop() or configure() meanwhile makes this answer stale.
    const epoch = this.connectionEpoch;
    const page = await this.readNewestPage(host, port);
    if (epoch !== this.connectionEpoch || !this.silenceCheckStillOpen(ws)) return;
    // Promoted while REST was out: the unproven give-up here would close the only transport left (prodcom-promotion-race.test.ts).
    if (this.wsDelivered) return;

    // resolveMissedAgainstBaseline() separates "no lines" from "could not ask", logging through OutageLog.
    const missed = this.resolveMissedAgainstBaseline(page, baseline, quiet, false);
    if (missed === null) return;

    if (missed.length === 0) {
      // debug, not log: a quiet room is not an event.
      if (baseline !== null) {
        console.debug(`[prodcom] websocket quiet for ${scrub(quiet)}, and ProdCom has no spoken lines since it opened`);
      }
      this.armSilenceCheck();
      return;
    }

    if (!this.wsSubscribeFilterSuspect) {
      // Hypothesis: the `subscribe` frame is a broken filter. One reconnect without it to find out.
      this.wsSubscribeFilterSuspect = true;
      console.warn(
        `[prodcom] websocket delivered no transcript in ${scrub(quiet)} while ProdCom has at least ` +
          `${scrub(missed.length)} spoken line(s) since it opened — reopening it without the subscribe frame`,
      );
      this.reopenWebSocketUnsubscribed(host, port);
      return;
    }

    this.wsSilentBox = true;
    console.warn(
      `[prodcom] websocket delivered no transcript with or without the subscribe frame, while ProdCom has ` +
        `at least ${scrub(missed.length)} spoken line(s) since it opened — captions stay on the SSE fallback, ` +
        `the websocket is re-tested every ${scrub(everyMs(this.wsSilentRetryIntervalMs))} instead of every ` +
        `${scrub(everyMs(this.wsRetryIntervalMs))}, and every ${scrub(WS_SILENT_RETRY_EVERY)} reconnect(s) ` +
        `instead of every ${scrub(WS_RETRY_EVERY)}, starting ${scrub(this.alternateSubscribeMode())}`,
    );
    this.giveUpOnUnprovenWebSocket(SILENT_SOCKET_REASON);
  }

  /**
   * Post-promotion silence check: "is it STILL delivering" (ProdCom 2.3.2 answers heartbeats forever
   * on a socket that stopped carrying the transcript). A window with deliveries needs no REST read
   * once there is a baseline and ids, since wsDeliveredIds excuses them.
   */
  private async runPromotedSilenceCheck(
    host: string,
    port: number,
    ws: WebSocket | null,
    quiet: string,
  ): Promise<void> {
    const deliveredThisWindow = this.wsDeliveredThisWindow;
    this.wsDeliveredThisWindow = false;

    if (deliveredThisWindow) {
      if (this.wsBaselineIds !== null && !this.wsDeliversWithoutIds) {
        this.armSilenceCheck();
        return;
      }
      const epoch = this.connectionEpoch;
      const page = await this.readNewestPage(host, port);
      if (epoch !== this.connectionEpoch || !this.silenceCheckStillOpen(ws)) return;
      if (page.ok) this.adoptBaseline(page.rows);
      this.armSilenceCheck();
      return;
    }

    // Null when every read so far failed (see resolveMissedAgainstBaseline).
    const baseline = this.wsBaselineIds;

    const epoch = this.connectionEpoch;
    const page = await this.readNewestPage(host, port);
    if (epoch !== this.connectionEpoch || !this.silenceCheckStillOpen(ws)) return;
    if (this.wsDeliveredThisWindow) {
      // A frame landed while REST was out: leave the verdict to the next window.
      this.armSilenceCheck();
      return;
    }

    // Same tolerance as probation: "no lines" and "could not ask" must not be confused.
    const missed = this.resolveMissedAgainstBaseline(page, baseline, quiet, true);
    if (missed === null) return;

    if (missed.length === 0) {
      // Quiet room, not a silent socket.
      if (baseline !== null) {
        console.debug(`[prodcom] promoted websocket quiet for ${scrub(quiet)}, and ProdCom has no spoken lines since`);
      }
      this.armSilenceCheck();
      return;
    }

    // Proven once, silent since: demote; the SSE reconnect's REST prime covers the gap.
    this.wsSilentBox = true;
    this.wsLastGiveUpWasSilence = true;
    console.warn(
      `[prodcom] the promoted websocket delivered no transcript in ${scrub(quiet)} while ProdCom has at least ` +
        `${scrub(missed.length)} spoken line(s) it never carried — falling back to the SSE stream, which backfills ` +
        `the gap, and re-testing the websocket every ${scrub(everyMs(this.wsSilentRetryIntervalMs))} instead of every ` +
        `${scrub(everyMs(this.wsRetryIntervalMs))} from here`,
    );
    this.closeSocket();
    this.demoteFromPromoted("stopped delivering while promoted — ProdCom shows spoken lines it never carried");
  }

  /** Flip the subscribe mode the NEXT socket uses and name it; alternating means a fixed box is never stuck on the wrong shape. Called once per re-test from both fallback paths. */
  private alternateSubscribeMode(): string {
    this.wsSubscribeFilterSuspect = !this.wsSubscribeFilterSuspect;
    return this.wsSubscribeFilterSuspect ? "without the subscribe frame" : "with the subscribe frame";
  }

  /** Keep the epoch because this connection's other work can still finish. */
  private reopenWebSocketUnsubscribed(host: string, port: number): void {
    this.closeSocket();
    this.wsEnvelopeLogged = false;
    this.wsUnknownFrameLogged = false;
    this.connectWebSocket(host, port);
  }

  /** Protected for tests. */
  protected pruneStalePartials(): boolean {
    const cutoff = this.now() - PARTIAL_TTL_MS;
    let dropped = false;
    for (const [ch, entry] of this.partials) {
      if (entry.seenAt > cutoff) continue;
      this.partials.delete(ch);
      dropped = true;
      console.log(`[prodcom] dropped a stale partial on channel ${scrub(ch)} — no final arrived`);
    }
    this.syncPartialSweep();
    return dropped;
  }

  /** A final's own `at` when parseable, else our receive time. */
  private finalTimestamp(entry: FinalEntry): number {
    const parsed = Date.parse(entry.line.at);
    return Number.isNaN(parsed) ? entry.receivedAt : parsed;
  }

  /** Drop finalised lines older than LINE_MAX_AGE_MS. Returns whether any went. */
  private pruneStaleFinals(): boolean {
    const cutoff = this.now() - LINE_MAX_AGE_MS;
    const before = this.finals.length;
    this.finals = this.finals.filter((e) => this.finalTimestamp(e) >= cutoff);
    const dropped = before - this.finals.length;
    if (dropped > 0) console.log(`[prodcom] dropped ${scrub(dropped)} line(s) older than 4h`);
    this.syncPartialSweep();
    return dropped > 0;
  }

  /** Sweep while a partial or final is buffered and disarm when both are empty. */
  private syncPartialSweep(): void {
    if (this.partials.size > 0 || this.finals.length > 0) {
      if (this.sweepTimer) return;
      this.sweepTimer = setInterval(() => {
        const droppedPartials = this.pruneStalePartials();
        const droppedFinals = this.pruneStaleFinals();
        this.logLongLivedPartials();
        if (droppedPartials || droppedFinals) this.flushTranscript();
      }, PARTIAL_SWEEP_MS);
      this.sweepTimer.unref?.();
    } else {
      this.sweepTimer = clearedInterval(this.sweepTimer);
    }
  }

  /** Distinguish a live monologue from a stuck partial after the fact. */
  private logLongLivedPartials(): void {
    const now = this.now();
    for (const [ch, entry] of this.partials) {
      const age = now - entry.firstSeenAt;
      if (age < PARTIAL_LOG_AFTER_MS) continue;
      if (entry.lastLoggedAt != null && now - entry.lastLoggedAt < PARTIAL_LOG_REPEAT_MS) continue;
      entry.lastLoggedAt = now;
      const lastUpdateAgo = Math.round((now - entry.seenAt) / 1000);
      console.log(
        `[prodcom] partial on channel ${scrub(ch)} in progress for ${scrub(Math.round(age / 1000))}s — ` +
          `${scrub(entry.resendsUnchanged)} unchanged re-sends, ${scrub(entry.textChanges)} text changes, ` +
          `last update ${scrub(lastUpdateAgo)}s ago, ${scrub(entry.line.text.length)} chars`,
      );
    }
  }

  /**
   * Empty finals and partials and broadcast unconditionally. Each partial is logged before it goes
   * (the stuck-line cure is this button). clearedIds is added to, not replaced, so a second clear keeps the first.
   */
  clearTranscript(): void {
    const now = this.now();
    for (const [ch, entry] of this.partials) {
      const age = Math.round((now - entry.firstSeenAt) / 1000);
      console.log(
        `[prodcom] transcript cleared by operator: ${scrub(this.finals.length)} finals, ${scrub(this.partials.size)} partials; ` +
          `partial ch=${scrub(ch)} age=${scrub(age)}s unchanged-resends=${scrub(entry.resendsUnchanged)} text-changes=${scrub(entry.textChanges)}`,
      );
    }
    for (const e of this.finals) this.clearedIds.add(e.line.id);
    this.finals = [];
    this.partials.clear();
    this.syncPartialSweep();
    this.pushTranscript();
    console.log("[prodcom] transcript cleared");
  }

  /** Every outward path, including GET /api/prodcom/transcript, uses this buffer so redaction always applies. */
  getBuffer(): TranscriptLineDTO[] {
    return this.getRawBuffer().map((line) => this.redactLine(line));
  }

  /** Raw buffer for the token-gated diagnostic route only. */
  getRawBuffer(): TranscriptLineDTO[] {
    this.pruneStalePartials();
    this.pruneStaleFinals();
    return [...this.finals.map((e) => e.line), ...[...this.partials.values()].map((e) => e.line)];
  }

  /** Sort so the list order is independent of ProdCom's response. */
  getChannels(): ProdcomChannelDTO[] {
    return [...this.channels.entries()]
      .map(([id, meta]) => ({ id, name: meta.name, color: meta.color }))
      .sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id));
  }

  /** Hide sensitive keywords, or don't, per the operator's setting. */
  private redactLine(line: TranscriptLineDTO): TranscriptLineDTO {
    if (!this.redactSensitive) return line;
    const scoped = line.channel ? this.channelSensitive.get(line.channel) : undefined;
    const patterns = scoped?.length ? [...this.globalSensitive, ...scoped] : this.globalSensitive;
    if (patterns.length === 0) return line;
    const { text, redactions } = redactText(line.text, patterns);
    if (redactions === 0) return line;
    this.noteRedaction(line.channel);
    return { ...line, text, redactions };
  }

  /** Log redaction once per connection without words or counts. */
  private noteRedaction(channel: string | null): void {
    if (this.redactionLogged) return;
    this.redactionLogged = true;
    console.log(
      `[prodcom] hiding text that matches a keyword marked sensitive in ProdCom ` +
        `(first seen on channel ${scrub(channel ?? "none")}) — ` +
        `the unredacted lines are at /api/prodcom/transcript/raw`,
    );
  }

  /** Update redaction separately from configure() because it changes what leaves the server. */
  setRedactSensitive(on: boolean): void {
    if (this.redactSensitive === on) return;
    this.redactSensitive = on;
    if (on) console.log("[prodcom] sensitive keywords will be hidden on displays");
    else console.log("[prodcom] sensitive-keyword redaction turned OFF — displays show the transcript in full");
    this.pushTranscript();
  }

  /** "Test connection": hits `/api/v1/status`, which answers at once and names the version and channel count. */
  async test(host: string, port: number, apiKey: string | null): Promise<{ ok: boolean; message?: string }> {
    return new Promise((resolve) => {
      const req = http.get(
        {
          host,
          port,
          path: "/api/v1/status",
          headers: { ...this.authHeaders(apiKey), Accept: "application/json" },
          timeout: 4000,
        },
        (res) => {
          const code = res.statusCode ?? 0;
          if (code < 200 || code >= 300) {
            res.destroy();
            resolve({ ok: false, message: `ProdCom returned HTTP ${code}` });
            return;
          }
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => (body += c));
          res.on("end", () => {
            const data = asRecord(asRecord(safeJson(body))?.["data"]);
            const version = data ? str(data, "version") : null;
            const count = data && typeof data["channelCount"] === "number" ? data["channelCount"] : null;
            const detail = [version && `ProdCom ${version}`, count != null && `${count} channels`]
              .filter(Boolean)
              .join(", ");
            resolve({
              ok: true,
              message: detail ? `${detail} at ${host}:${port}` : `Connected to ProdCom at ${host}:${port}`,
            });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", (e) => resolve({ ok: false, message: e.message }));
    });
  }

  /** bearerAuth is the only declared scheme. Callers set their own Accept header. */
  private authHeaders(apiKey: string | null): Record<string, string> {
    return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  }

  /** Retry in 4 s instead of the base 3 s so a lost connection can return before the next sentence is missed. */
  protected override get reconnectBaseMs(): number {
    return this.reconnectMs;
  }

  /** Only connect() cold-starts either transport. Clear the timed WebSocket retry so it cannot interrupt an in-flight attempt. */
  protected async connect(): Promise<void> {
    this.clearWebSocketRetry();
    if (!this.running || !this.host || !this.port) return;
    if (!this.req && !this.onWebSocket) this.connectSse(this.host, this.port);
    if (this.useWebSocket && !this.ws) this.connectWebSocket(this.host, this.port);
  }

  // ── WebSocket transport ───────────────────────────────────────────────────

  /** Send credentials in a header to keep them out of ProdCom's request log. prodcom-websocket.test.ts verifies the header. */
  private connectWebSocket(host: string, port: number): void {
    // Close before replacing the socket so the old one cannot leak.
    this.closeSocket();
    this.wsAttempts += 1;
    const url = `ws://${host}:${port}/api/v1/ws`;
    let ws: WebSocket;
    try {
      ws = new (WebSocket as unknown as new (u: string, o?: { headers?: Record<string, string> }) => WebSocket)(url, {
        headers: this.authHeaders(this.apiKey),
      });
    } catch (e) {
      this.giveUpOnUnprovenWebSocket(errorMessage(e));
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.wsOpen = true;
      this.sseReconnects = 0;
      // Null until primeWsBaseline reads it, so a replaced socket's baseline never judges this one.
      this.wsBaselineIds = null;
      // Per-socket state.
      this.wsDeliveredIds.clear();
      this.wsDeliversWithoutIds = false;
      this.wsDelivered = false;
      this.wsDeliveredThisWindow = false;
      this.noteWebSocketHealthy();
      // Override the card only while SSE is up.
      if (this.sseUp) {
        this.report("connected", this.wsSilentBox ? RETESTING_CARD_MESSAGE : `Streaming from ${host}:${port}`);
      }
      // Omit the frame when its subscription filter is suspect.
      if (!this.wsSubscribeFilterSuspect) {
        ws.send(JSON.stringify({ type: "subscribe", events: ["transcript"] }));
      }
      this.armWsHeartbeatWatchdog();
      this.armSilenceCheck();
      // Skip the baseline for a known-silent box because the promoted check reads it again.
      if (!this.wsSilentBox) this.wsBaselinePriming = this.primeWsBaseline(host, port, ws);
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      // Any frame, heartbeat included, proves the peer is alive and ends a WebSocket outage.
      this.armWsHeartbeatWatchdog();
      this.noteWebSocketHealthy();
      this.handleWsFrame(typeof ev.data === "string" ? ev.data : String(ev.data));
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      // 'close' always follows and owns the reconnect.
    };

    ws.onclose = (ev: CloseEvent) => {
      if (this.ws !== ws) return;
      const wasOpen = this.wsOpen;
      this.ws = null;
      this.wsOpen = false;
      // The socket nulled itself, so clear the timers here in place of closeSocket().
      this.clearWsHeartbeatWatchdog();
      this.clearSilenceCheck();
      if (this.onWebSocket) {
        this.demoteFromPromoted(`the websocket dropped (${ev.reason || `code ${ev.code}`})`);
        return;
      }
      if (wasOpen) {
        this.giveUpOnUnprovenWebSocket(
          `the websocket closed before delivering a transcript entry (${ev.reason || `code ${ev.code}`})`,
        );
        return;
      }
      // Node hides the HTTP status when the upgrade fails, so probe the same URL over HTTP.
      this.settle(this.probeThenGiveUp(host, port, ev.reason || `closed before open (code ${ev.code})`), "refused-upgrade probe");
    };
  }

  /** The epoch catches configure or stop during the probe. The attempt protects the retry state of a newer socket opened by an SSE reconnect. */
  private async probeThenGiveUp(host: string, port: number, bare: string): Promise<void> {
    const epoch = this.connectionEpoch;
    const attempt = this.wsAttempts;
    const probe = await this.probeUpgrade(host, port, bare);
    if (epoch !== this.connectionEpoch) return;
    if (attempt !== this.wsAttempts) {
      console.debug(
        `[prodcom] dropped a refused-upgrade probe (${scrub(probe?.reason ?? bare)}) that answered after a newer websocket attempt started`,
      );
      return;
    }
    this.giveUpOnUnprovenWebSocket(probe?.reason ?? bare, probe?.detail ?? null);
  }

  // Use a wall-clock deadline because a trickling peer can keep resetting inactivity.
  // Cap the refusal body as it is read.
  // Hold the request so teardown can destroy it.
  private probeUpgrade(
    host: string,
    port: number,
    bare: string,
  ): Promise<{ reason: string; detail: string | null } | null> {
    if (this.wsProbeInFlight) return Promise.resolve(null);
    this.wsProbeInFlight = true;
    return new Promise<{ reason: string; detail: string | null } | null>((resolve) => {
      let settled = false;
      let req: http.ClientRequest | null = null;
      const deadline = armTimeout(() => done(null), this.probeDeadlineMs);
      deadline.unref?.();
      const done = (result: { reason: string; detail: string | null } | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        this.wsProbeInFlight = false;
        this.wsProbeRequest = null;
        // Destroy on every exit so the probe cannot keep its socket open.
        req?.destroy();
        resolve(result);
      };

      try {
        req = http.request({
          host,
          port,
          path: "/api/v1/ws",
          method: "GET",
          timeout: PROBE_TIMEOUT_MS,
          headers: {
            ...this.authHeaders(this.apiKey),
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Version": "13",
            // Use a real WebSocket key so handshake validation can reach the actual refusal.
            "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
            "User-Agent": PROBE_USER_AGENT,
          },
        });
      } catch (e) {
        // http.request can reject invalid header values synchronously.
        done({ reason: `probe failed: ${errorMessage(e)}`, detail: null });
        return;
      }
      this.wsProbeRequest = req;

      // An accepted upgrade arrives via the upgrade event.
      req.on("upgrade", (_res, socket) => {
        socket.destroy();
        done({ reason: `upgrade accepted by a probe but the WebSocket ${bare}`, detail: null });
      });

      req.on("response", (res) => {
        const code = res.statusCode ?? 0;
        const phrase = http.STATUS_CODES[code];
        let body = "";
        const finish = () => {
          res.destroy();
          done({
            reason: `upgrade refused with HTTP ${code}${phrase ? ` (${phrase})` : ""}`,
            detail: body.slice(0, PROBE_BODY_BYTES).replace(/\s+/g, " ").trim() || null,
          });
        };
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (body.length >= PROBE_BODY_BYTES) return;
          body += chunk;
          if (body.length >= PROBE_BODY_BYTES) finish();
        });
        res.on("end", finish);
        res.on("error", finish);
      });

      req.on("timeout", () => req?.destroy(new Error("timed out")));
      req.on("error", (e) => done({ reason: `probe failed: ${errorMessage(e)}`, detail: null }));
      req.end();
    });
  }

  /** Giving up an unproven socket leaves the SSE fallback untouched and only changes retry cadence and the card message. */
  private giveUpOnUnprovenWebSocket(reason: string, detail: string | null = null): void {
    this.closeSocket();
    this.useWebSocket = false;
    this.noteWebSocketDown(reason, detail, true);
    // Record the reason before early returns so the next SSE connection can report it.
    this.wsLastGiveUpWasSilence = reason === SILENT_SOCKET_REASON;
    if (!this.running || !this.host || !this.port) return;
    // Use this attempt's reason because a newer upgrade refusal supersedes earlier silence.
    if (this.sseUp) {
      this.report(
        "connected",
        this.wsLastGiveUpWasSilence ? SILENT_SOCKET_CARD_MESSAGE : `Streaming from ${this.host}:${this.port}`,
      );
    }
    this.armWebSocketRetry();
  }

  /** The caller already closed the socket, including when onclose ran itself. */
  private demoteFromPromoted(reason: string): void {
    this.onWebSocket = false;
    this.report("disconnected", null);
    this.demoteToSse(reason);
  }

  private demoteToSse(reason: string): void {
    this.useWebSocket = false;
    this.noteWebSocketDown(reason, null, false);
    if (!this.running || !this.host || !this.port) return;
    this.connectSse(this.host, this.port);
  }

  /** Deduplicate by outage kind. Attempt-specific detail is only for the log line. */
  protected noteWebSocketDown(reason: string, detail: string | null = null, stillOnFallback = false): void {
    const out = this.wsOutages.fail("websocket", reason, this.now());
    if (out.log) {
      console.warn(
        `[prodcom] websocket unavailable (${scrub(reason)}) — ` +
          (stillOnFallback
            ? this.sseUp
              ? `captions stay on the transcript SSE fallback${scrub(out.note)}`
              : `captions have no live transport until SSE reconnects${scrub(out.note)}`
            : `falling back to the transcript SSE stream${scrub(out.note)}`) +
          (detail ? ` — the box said: ${scrub(detail)}` : ""),
      );
    }
  }

  protected noteWebSocketHealthy(): void {
    // Only a promoted socket resets the SSE ramp because an unproven heartbeat just proves the peer answered.
    if (this.onWebSocket) this.resetBackoff();
    // Known-silent re-tests are 30 minutes apart and cannot prove recovery within the settle window.
    if (this.wsSilentBox) return;
    const back = this.wsOutages.ok("websocket", this.now());
    if (back.log) console.log(`[prodcom] websocket is back${scrub(back.note)}`);
  }

  private handleWsFrame(raw: string): void {
    if (process.env.PRODCOM_DEBUG) console.log(`[prodcom] RAW ws ${scrub(raw, RAW_FRAME_LOG_MAX)}`);

    const frame = asRecord(safeJson(raw));
    if (!frame) {
      this.logUnknownWsFrame(raw.slice(0, 80));
      return;
    }
    const type = str(frame, "type");

    if (type === "ping" || type === "heartbeat") {
      this.ws?.send(JSON.stringify({ type: type === "ping" ? "pong" : "heartbeat" }));
      return;
    }
    if (type === "pong") return;
    if (type === "welcome") {
      const streams = Array.isArray(frame["streams"]) ? (frame["streams"] as unknown[]).filter((s) => typeof s === "string") : [];
      console.log(`[prodcom] websocket open — streams offered: ${scrub(streams.length ? streams.join(", ") : "none listed")}`);
      return;
    }
    if (type === "error") {
      const message = str(frame, "message") ?? "no detail";
      console.warn(`[prodcom] websocket reported an error: ${scrub(message)}`);
      return;
    }

    const found = findTranscriptEntry(frame);
    if (!found) {
      this.logUnknownWsFrame(`type=${type ?? "none"} keys=${Object.keys(frame).join(",")}`);
      return;
    }
    if (!this.wsEnvelopeLogged) {
      this.wsEnvelopeLogged = true;
      console.log(
        `[prodcom] websocket transcript frames carry the entry ` +
          `${found.at === null ? "at the top level" : `under "${scrub(found.at)}"`}` +
          `${type ? ` (type=${scrub(type)})` : ""}`,
      );
    }
    // Even a non-speech entry proves delivery. Record its id here so REST does not count it as missed.
    const id = str(found.entry, "id");
    if (id) this.wsDeliveredIds.add(id);
    else this.wsDeliversWithoutIds = true;
    this.noteWebSocketDelivered();
    this.acceptEntry(found.entry);
  }

  /** One line per connection, so an unrecognised shape sent many times a second cannot fill the log. */
  private logUnknownWsFrame(detail: string): void {
    if (this.wsUnknownFrameLogged) return;
    this.wsUnknownFrameLogged = true;
    console.warn(`[prodcom] websocket frame is not a transcript entry, ignoring it (${scrub(detail)})`);
  }

  // ── SSE fallback transport ────────────────────────────────────────────────

  private connectSse(host: string, port: number): void {
    this.clearSseIdleWatchdog();
    const req = http.get(
      {
        host,
        port,
        path: "/api/v1/transcript/stream",
        headers: { ...this.authHeaders(this.apiKey), Accept: "text/event-stream" },
      },
      (res) => {
        if (this.req !== req) return;
        const code = res.statusCode ?? 0;
        if (code < 200 || code >= 300) {
          this.sseStreamLost("error", `ProdCom HTTP ${code}`);
          res.destroy();
          return;
        }
        this.resetBackoff();
        this.sseUp = true;
        // Use the latest attempt's reason because a newer upgrade refusal supersedes earlier silence.
        this.report(
          "connected",
          this.wsLastGiveUpWasSilence ? SILENT_SOCKET_CARD_MESSAGE : `Streaming from ${host}:${port}`,
        );
        this.priming = this.primeFromRest(host, port);
        res.setEncoding("utf8");
        this.armSseIdleWatchdog();
        this.armWebSocketRetry();

        const reader = createSseReader({
          onOverflow: () =>
            console.warn(`[prodcom] transcript buffer exceeded ${scrub(SSE_MAX_BUFFER)} bytes — resyncing`),
        });
        res.on("data", (chunk: string) => {
          if (this.req !== req) return;
          this.armSseIdleWatchdog();
          for (const event of reader.push(chunk)) this.handleSseEvent(event);
        });
        res.on("end", () => {
          if (this.req !== req) return;
          this.sseStreamLost("disconnected", null);
        });
        res.on("error", (e) => {
          if (this.req !== req) return;
          this.sseStreamLost("error", `Transcript stream broke — ${e.message}`);
        });
      },
    );
    this.req = req;
    keepSocketAlive(req, SOCKET_KEEPALIVE_MS);
    req.on("error", (e) => {
      if (this.req !== req) return;
      this.sseStreamLost("error", `Can't reach ${host}:${port} — ${e.message}`);
    });
  }

  /** Handle all four exits here so request errors also clear sseUp. */
  private sseStreamLost(state: ConnState, message: string | null): void {
    this.req = null;
    this.sseUp = false;
    this.clearSseIdleWatchdog();
    this.report(state, message);
    this.countSseReconnect();
    this.scheduleReconnect();
  }

  /** Retry the WebSocket every Nth SSE reconnect; widened for a known-silent box in step with armWebSocketRetry(). */
  private countSseReconnect(): void {
    this.sseReconnects++;
    const every = this.wsSilentBox ? WS_SILENT_RETRY_EVERY : WS_RETRY_EVERY;
    if (this.sseReconnects % every === 0) {
      // debug stays out of /log: noteWebSocketDown already reports the outage.
      console.debug(`[prodcom] retrying the websocket after ${scrub(this.sseReconnects)} SSE reconnect(s)`);
      this.useWebSocket = true;
    }
  }

  protected handleEvent(raw: string): void {
    const event = parseSseBlock(raw);
    if (event) this.handleSseEvent(event);
  }

  private handleSseEvent({ data: payload }: SseEvent): void {
    if (!payload || payload === "[DONE]") return;
    if (process.env.PRODCOM_DEBUG) console.log(`[prodcom] RAW sse ${scrub(payload, RAW_FRAME_LOG_MAX)}`);
    const entry = asRecord(safeJson(payload));
    if (!entry) {
      console.warn(`[prodcom] transcript stream sent a frame that is not JSON, ignoring it (${scrub(payload.length)} bytes)`);
      return;
    }
    this.acceptEntry(entry);
  }

  // ── Entry handling, shared by both transports ─────────────────────────────

  private acceptEntry(entry: Record<string, unknown>): void {
    const line = this.normalizeLine(entry);
    if (!line) return;
    if (!this.shouldCaption(entry)) return;
    this.ingest(line);
  }

  /** Only audio is speech. Treat missing source as audio for older builds. */
  private shouldCaption(entry: Record<string, unknown>): boolean {
    const source = nonAudioSource(entry);
    if (source === null) return true;
    const seen = (this.skippedSources.get(source) ?? 0) + 1;
    this.skippedSources.set(source, seen);
    if (seen === 1) {
      console.log(`[prodcom] not captioning "${scrub(source)}" entries — they are not spoken audio`);
    }
    return false;
  }

  private normalizeLine(entry: Record<string, unknown>): TranscriptLineDTO | null {
    const text = str(entry, "text");
    if (text == null) return null;
    const channel = str(entry, "channelId");

    // Use /channels for colour and name because an entry's channelName can go stale on rename.
    const meta = channel ? this.channels.get(channel) : undefined;
    const channelName = meta?.name ?? str(entry, "channelName");
    const color = meta?.color ?? null;
    if (channel && !meta) this.refreshChannelsSoon();

    const inProgress = bool(entry, "inProgress");
    const isFinal = inProgress == null ? true : !inProgress;
    const id = str(entry, "id") ?? `t${++this.seq}`;
    const at = str(entry, "completeDate") ?? str(entry, "date") ?? new Date().toISOString();
    return { id, channel, channelName, color, text, isFinal, at };
  }

  private ingest(line: TranscriptLineDTO): void {
    const ch = line.channel ?? "_";
    if (line.isFinal) {
      const hadPartial = this.partials.has(ch);
      // A final on a renamed channel may leave the prior channel's partial buffered.
      if (!hadPartial && this.partials.size > 0 && !this.orphanFinalLogged.has(ch)) {
        this.orphanFinalLogged.add(ch);
        console.log(
          `[prodcom] final on channel ${scrub(ch)} with no partial in flight; ` +
            `${scrub(this.partials.size)} partial(s) live on other channels`,
        );
      }
      this.partials.delete(ch);
      this.syncPartialSweep();
      const changed = this.addFinal(line);
      // After WebSocket promotion, suppress an unchanged final that SSE already delivered.
      if (changed || !this.onWebSocket) {
        this.flushTranscript(); // finals land immediately
      } else {
        this.noteDuplicateFinalSuppressed();
      }
    } else {
      // A late partial must not resurface a line already finalized by the other transport.
      if (this.finals.some((e) => e.line.id === line.id)) return;

      // An identical resend does not extend a partial's expiry.
      const existing = this.partials.get(ch);
      // A shorter same-id partial after promotion can be a straggler from the other transport.
      if (this.onWebSocket && existing && existing.line.id === line.id && line.text.length < existing.line.text.length) {
        return;
      }
      const unchanged = !!existing && existing.line.id === line.id && existing.line.text === line.text;
      const now = this.now();
      this.partials.set(ch, {
        line,
        seenAt: unchanged ? existing!.seenAt : now,
        firstSeenAt: existing ? existing.firstSeenAt : now,
        resendsUnchanged: (existing?.resendsUnchanged ?? 0) + (unchanged ? 1 : 0),
        textChanges: (existing?.textChanges ?? 0) + (existing && !unchanged ? 1 : 0),
        lastLoggedAt: existing?.lastLoggedAt ?? null,
      });
      this.syncPartialSweep();
      this.scheduleTranscript(); // interim partials arrive many/sec — coalesce them
    }
  }

  /** Log unchanged-final suppression once per connection. */
  private noteDuplicateFinalSuppressed(): void {
    if (this.duplicateFinalLogged) return;
    this.duplicateFinalLogged = true;
    console.log(`[prodcom] a finished line repeated after the websocket took over — duplicate suppressed`);
  }

  private flushTranscript(): void {
    this.transcriptThrottle.cancel();
    this.pushTranscript();
  }

  /** Use channelInDemand because the prodcom.phrase-said trigger consumes this channel in-process. */
  private pushTranscript(): void {
    if (channelInDemand("prodcom:transcript")) broadcast("prodcom:transcript", this.getBuffer());
  }

  private scheduleTranscript(): void {
    this.transcriptThrottle.schedule();
  }

  /** Returns whether anything displayed changed. */
  private addFinal(line: TranscriptLineDTO): boolean {
    const entry: FinalEntry = { line, receivedAt: this.now() };
    const at = this.finals.findIndex((e) => e.line.id === line.id);
    if (at !== -1) {
      const changed = !linesEqual(this.finals[at]!.line, line);
      this.finals[at] = entry;
      this.syncPartialSweep();
      return changed;
    }
    this.finals.push(entry);
    if (this.finals.length > MAX_LINES) this.finals.splice(0, this.finals.length - MAX_LINES);
    this.syncPartialSweep();
    return true;
  }

  // ── REST priming: channel colours, then the transcript so far ─────────────

  /** Await channel colours before backfilling so the first broadcast has them, and recheck the epoch between stages. */
  private async primeFromRest(host: string, port: number): Promise<void> {
    const epoch = this.connectionEpoch;
    await this.refreshChannelMetadata(host, port);
    if (epoch !== this.connectionEpoch) return;
    await this.backfillNow(host, port);
  }

  private async backfillNow(host: string, port: number): Promise<void> {
    const result = await this.backfill(host, port);
    if (result.error) {
      console.warn(
        `[prodcom] backfill failed after ${scrub(result.pages)} page(s) (${scrubCause(result.error)}) — ` +
          `${scrub(result.added)} line(s) landed; the live stream is unaffected`,
      );
    } else if (result.added > 0 || result.pages > 1) {
      console.log(`[prodcom] backfill: ${scrub(result.added)} line(s) over ${scrub(result.pages)} page(s)`);
    }
  }

  /** WebSocket priming reads only a baseline. SSE owns channels, keywords and backfill. */
  private async primeWsBaseline(host: string, port: number, ws: WebSocket): Promise<void> {
    const page = await this.readNewestPage(host, port);
    // Check socket identity because an ordinary reconnect can replace ws without changing the epoch.
    if (this.ws !== ws) {
      console.debug("[prodcom] dropped a baseline read that arrived after this websocket attempt was replaced");
      return;
    }
    // A promoted socket reads its own baseline from promotion.
    if (this.wsDelivered) return;
    if (!page.ok) {
      console.warn(
        `[prodcom] could not read the transcript's newest page (${scrubCause(page.error)}) — ` +
          `the silence check reads it at its first window instead, so a websocket that delivers nothing ` +
          `is noticed a window later than usual`,
      );
      return;
    }
    this.wsBaselineIds = new Set(page.rows.map((r) => r.id));
  }

  /** One entry point for channel names/colours and keywords; keywords run second and need the channel list. Protected so a test can skip the throttle. */
  protected async refreshChannelMetadata(host: string, port: number): Promise<void> {
    // Epoch re-read between stages, as in primeFromRest.
    const epoch = this.connectionEpoch;
    const channels = await this.fetchChannels(host, port);
    if (epoch !== this.connectionEpoch) return;
    if (channels.error) {
      this.logChannelFailure(channels.error);
      // No channel list, no keyword read; the previously loaded keywords stay.
      this.logKeywordFailure(channels.error);
      return;
    }
    const keywords = await this.fetchKeywords(host, port, channels.embedded ?? new Map());
    if (keywords.error) this.logKeywordFailure(keywords.error);
  }

  /** With no WebSocket channel event, read REST on connect and throttle refreshes for unseen ids. */
  private async fetchChannels(
    host: string,
    port: number,
  ): Promise<{ error?: string; embedded?: Map<string, unknown[]> }> {
    const epoch = this.connectionEpoch;
    let body: string;
    try {
      body = await this.getJson(host, port, "/api/v1/channels");
    } catch (e) {
      return { error: errorMessage(e) };
    }
    if (epoch !== this.connectionEpoch) {
      console.debug("[prodcom] dropped a channel list read that arrived after this connection was replaced");
      return {};
    }
    const rows = asRecord(safeJson(body))?.["data"];
    if (!Array.isArray(rows)) return { error: "response had no data array" };

    const next = new Map<string, ChannelMeta>();
    const embedded = new Map<string, unknown[]>();
    for (const row of rows) {
      const rec = asRecord(row);
      const id = rec && str(rec, "id");
      if (!rec || !id) continue;
      next.set(id, { name: str(rec, "name"), color: normalizeColor(str(rec, "color")) });
      if (Array.isArray(rec["keywords"])) embedded.set(id, rec["keywords"]);
    }
    this.channels = next;
    this.channelsFetchedAt = this.now();
    this.broadcastChannelsIfChanged();
    return { embedded };
  }

  /** Skip the broadcast when the signature is unchanged. */
  private broadcastChannelsIfChanged(): void {
    if (!channelInDemand("prodcom:channels")) return;
    const list = this.getChannels();
    const signature = JSON.stringify(list);
    if (signature === this.lastChannelsBroadcast) return;
    this.lastChannelsBroadcast = signature;
    broadcast("prodcom:channels", list);
  }

  private logChannelFailure(error: string): void {
    console.warn(
      `[prodcom] channel list unavailable (${scrubCause(error)}) — ` +
        `captions fall back to per-channel colors chosen by the display`,
    );
  }

  /** Keep previous keyword patterns on failure so displays do not become unredacted mid-service. */
  private async fetchKeywords(
    host: string,
    port: number,
    embedded: Map<string, unknown[]>,
  ): Promise<{ error?: string }> {
    // Report the scope without the request path.
    const rowsOf = async (scope: string, path: string): Promise<unknown[]> => {
      const parsed = asRecord(safeJson(await this.getJson(host, port, path)));
      const data = parsed?.["data"];
      if (!Array.isArray(data)) throw new Error(`the ${scope} response had no data array`);
      return data;
    };

    const epoch = this.connectionEpoch;
    const ids = [...this.channels.keys()];
    let globalRows: unknown[];
    let scoped: { id: string; rows: unknown[] }[];
    try {
      [globalRows, scoped] = await Promise.all([
        rowsOf("global keyword", "/api/v1/keywords"),
        Promise.all(
          ids.map(async (id) => ({
            id,
            // Embedded data saves a request per channel when available. ProdCom 2.3.2 omits it.
            rows:
              embedded.get(id) ??
              (await rowsOf("channel keyword", `/api/v1/channels/${encodeURIComponent(id)}/keywords`)),
          })),
        ),
      ]);
    } catch (e) {
      return { error: errorMessage(e) };
    }
    if (epoch !== this.connectionEpoch) {
      console.debug("[prodcom] dropped a keyword read that arrived after this connection was replaced");
      return {};
    }

    const before = this.sensitiveSignature();
    this.globalSensitive = sensitivePatterns(globalRows);
    const next = new Map<string, RegExp[]>();
    let scopedSensitive = 0;
    for (const { id, rows } of scoped) {
      const patterns = sensitivePatterns(rows);
      if (!patterns.length) continue;
      next.set(id, patterns);
      scopedSensitive += patterns.length;
    }
    this.channelSensitive = next;

    // Flush again when the set of hidden terms changes.
    if (this.sensitiveSignature() !== before && this.getRawBuffer().length > 0) this.flushTranscript();

    // Log counts only, never keyword text.
    const summary =
      `${globalRows.length} global (${this.globalSensitive.length} sensitive), ` +
      `${scoped.reduce((n, s) => n + s.rows.length, 0)} channel-scoped across ${ids.length} channel(s) ` +
      `(${scopedSensitive} sensitive)`;
    if (summary !== this.lastKeywordSummary) {
      this.lastKeywordSummary = summary;
      console.log(
        `[prodcom] keywords loaded: ${scrub(summary)} — ` +
          (this.redactSensitive
            ? "sensitive matches are hidden on displays"
            : "redaction is OFF, so they are shown in full"),
      );
    }
    return {};
  }

  /** Which sensitive patterns are loaded, as one comparable string. */
  private sensitiveSignature(): string {
    const scoped = [...this.channelSensitive.entries()]
      .map(([id, patterns]) => `${id}:${patterns.map((p) => p.source).join("|")}`)
      .sort();
    return [this.globalSensitive.map((p) => p.source).join("|"), ...scoped].join("\n");
  }

  /** The operator-facing keyword-failure line; states whether displays are currently protected. */
  private logKeywordFailure(error: string): void {
    const held = this.globalSensitive.length + [...this.channelSensitive.values()].reduce((n, p) => n + p.length, 0);
    console.warn(
      `[prodcom] keyword list unavailable (${scrubCause(error)}) — ` +
        (held > 0
          ? `still hiding ${scrub(held)} sensitive keyword(s) from the last successful read`
          : "no sensitive keywords are loaded, so nothing is being hidden on displays"),
    );
  }

  /** A line arrived on an unknown channel id: re-read channels and keywords, throttled, so a new channel is not captioned unredacted. */
  private refreshChannelsSoon(): void {
    if (this.channelRefreshInFlight) return;
    if (this.now() - this.channelsFetchedAt < CHANNEL_REFRESH_MIN_MS) return;
    const host = this.host;
    const port = this.port;
    if (!host || !port) return;
    this.channelRefreshInFlight = true;
    // Stamp first, or a failing box is re-asked on every line.
    this.channelsFetchedAt = this.now();
    this.settle(
      this.refreshChannelMetadata(host, port).finally(() => {
        this.channelRefreshInFlight = false;
      }),
      "channel refresh",
    );
  }

  /** Pages run oldest first. Narrow with whole-second since (milliseconds are ignored) and follow hasMore. */
  private async backfill(host: string, port: number): Promise<BackfillResult> {
    const epoch = this.connectionEpoch;
    const since = sinceParam(this.now() - LINE_MAX_AGE_MS);
    const rows: unknown[] = [];
    let pages = 0;
    let error: string | undefined;

    for (let offset = 0; pages < BACKFILL_MAX_PAGES; offset += BACKFILL_PAGE_SIZE) {
      const path =
        `/api/v1/transcript?since=${encodeURIComponent(since)}` +
        `&limit=${BACKFILL_PAGE_SIZE}&offset=${offset}`;
      let body: string;
      try {
        body = await this.getJson(host, port, path);
      } catch (e) {
        error = errorMessage(e);
        break;
      }
      pages++;
      const parsed = asRecord(safeJson(body));
      const data = parsed?.["data"];
      if (!Array.isArray(data)) {
        error = "response had no data array";
        break;
      }
      rows.push(...data);
      const meta = asRecord(parsed?.["meta"]);
      if (data.length === 0 || meta?.["hasMore"] !== true) break;
      if (pages === BACKFILL_MAX_PAGES) {
        console.warn(
          `[prodcom] backfill stopped at the ${scrub(BACKFILL_MAX_PAGES)}-page cap — ` +
            `ProdCom reports more history since ${scrub(since)} than ${scrub(BACKFILL_MAX_PAGES * BACKFILL_PAGE_SIZE)} lines`,
        );
      }
    }

    if (epoch !== this.connectionEpoch) {
      console.debug(`[prodcom] dropped a backfill (${scrub(rows.length)} row(s)) that arrived after this connection was replaced`);
      return { added: 0, skipped: 0, pages, error };
    }
    const applied = this.applyBackfillRows(rows);
    return { added: applied.added, skipped: applied.skipped, pages, error };
  }

  /** One GET, resolving the body or rejecting with a reason the caller can log. */
  private getJson(host: string, port: number, path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = http.get(
        { host, port, path, headers: { ...this.authHeaders(this.apiKey), Accept: "application/json" }, timeout: 4000 },
        (res) => {
          const code = res.statusCode ?? 0;
          if (code < 200 || code >= 300) {
            res.resume();
            reject(new Error(`HTTP ${code}`));
            return;
          }
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => (body += c));
          res.on("end", () => resolve(body));
          res.on("error", (e) => reject(e));
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
    });
  }

  /** Filter by age in case the peer ignores since, and skip rows through the newest cleared id. */
  protected applyBackfillRows(rows: unknown[]): { added: number; skipped: number } {
    const cutoff = this.now() - LINE_MAX_AGE_MS;
    let added = 0;
    let skipped = 0;
    let from = 0;
    if (this.clearedIds.size > 0) {
      for (let i = rows.length - 1; i >= 0; i--) {
        const entry = asRecord(rows[i]);
        const id = entry && str(entry, "id");
        if (id && this.clearedIds.has(id)) {
          from = i + 1;
          break;
        }
      }
    }
    if (from > 0) {
      console.log(`[prodcom] backfill skipped ${scrub(from)} line(s) from before the operator cleared the transcript`);
    }
    for (const row of rows.slice(from)) {
      const entry = asRecord(row);
      if (!entry) continue;
      const line = this.normalizeLine(entry);
      if (!line?.isFinal) continue;
      if (!this.shouldCaption(entry)) continue;
      const parsed = Date.parse(line.at);
      const at = Number.isNaN(parsed) ? this.now() : parsed;
      if (at < cutoff) {
        skipped++;
        continue;
      }
      this.addFinal(line);
      added++;
    }
    if (skipped > 0) {
      console.log(`[prodcom] backfill skipped ${scrub(skipped)} line(s) older than 4h`);
    }
    if (added > 0) this.pushTranscript();
    return { added, skipped };
  }
}

/** Compare raw final text because redaction is applied at readout. */
function linesEqual(a: TranscriptLineDTO, b: TranscriptLineDTO): boolean {
  return (
    a.id === b.id &&
    a.channel === b.channel &&
    a.channelName === b.channelName &&
    a.color === b.color &&
    a.text === b.text &&
    a.isFinal === b.isFinal &&
    a.at === b.at
  );
}

/** JSON.parse that returns null instead of throwing. */
function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Require both spec fields so unrelated envelope objects cannot match. */
function findTranscriptEntry(
  frame: Record<string, unknown>,
): { entry: Record<string, unknown>; at: string | null } | null {
  const isEntry = (o: Record<string, unknown>) => typeof o["text"] === "string" && typeof o["channelId"] === "string";
  if (isEntry(frame)) return { entry: frame, at: null };
  for (const key of WS_ENTRY_CONTAINERS) {
    const nested = asRecord(frame[key]);
    if (nested && isEntry(nested)) return { entry: nested, at: key };
  }
  return null;
}

export const prodcomService = new ProdComService();
