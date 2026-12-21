// Read live status over one SSE stream via POST /v1/status/updates?sse, verified with ProPresenter 21.3.
// Older versions use a fallback poll. triggerMacro is the sole write.

import { clamp } from "./clamp.js";
import { errorMessage, fetchFailureMessage } from "./errors.js";
import * as http from "http";

import type { ProPresenterStatusDTO, ProSection, ProTimer, PropInstancesDTO, PropInstanceMeta, PropInstanceConn } from "../types/stage.js";
import { broadcast } from "./broadcaster.js";
import { StatusIntegration } from "./integration-base.js";
import { createSseReader, keepSocketAlive } from "./sse-reader.js";
import { armTimeout, backoffMs, cleared } from "./timers.js";
import { scrubCause } from "./scrub.js";
import { RepeatLog } from "./repeat-log.js";
import { parseJson } from "./parse-json.js";

export const POLL_INTERVAL_MS = 1000;
const ERROR_BASE_MS = 5000;
// Fallback poll only. Slow to 5 seconds when nothing consumes it.
export const IDLE_INTERVAL_MS = 5000;
const REQUEST_TIMEOUT_MS = 4000;

/**
 * The endpoints one subscription carries, and the order they are asked for.
 *
 * `timer/system_time` earns its place by ticking once a second whether or not
 * anything on stage moves: it is the heartbeat the silence watchdog below counts,
 * and without it a stream of only slow-changing endpoints is indistinguishable
 * from a dead one during a sermon.
 */
const STREAM_ENDPOINTS = [
  "status/slide",
  "presentation/slide_index",
  "presentation/active",
  "playlist/active",
  "timers/current",
  "timer/system_time",
] as const;

/** Coalesce slide text and index frames so a publish between them cannot pair mismatched values. */
const PUBLISH_COALESCE_MS = 20;

/** TCP keepalive backs up the stream watchdog. */
const SOCKET_KEEPALIVE_MS = 30_000;

/** The primary liveness check relies on timer/system_time arriving at 1 Hz even while idle. */
const STREAM_IDLE_MS = 15_000;

/** A wedged publisher can answer /version and the subscription with 2xx while sending no frames. */
const SILENT_STREAMS_BEFORE_ERROR = 2;

/** A measured presentation frame was 14 KB, so the cap leaves about 70 times that much room. */
const STREAM_MAX_BUFFER = 1_000_000;

/** Back off failed playlist reads so one bad playlist cannot trigger a request on each frame. */
const PLAYLIST_RETRY_BASE_MS = 30_000;
const PLAYLIST_RETRY_MAX_MS = 10 * 60_000;
// Cache macro names briefly so reopening the rule editor does not fetch again.
const MACRO_CACHE_MS = 30_000;
/** Thumbnail width requested from ProPresenter (px). */
export const THUMBNAIL_QUALITY = 400;

const OFFLINE: ProPresenterStatusDTO = {
  connected: false,
  currentItem: null,
  nextItem: null,
  slideIndex: null,
  slideCount: null,
  slidesRemaining: null,
  currentSlideText: null,
  nextSlideText: null,
  currentNotes: null,
  nextNotes: null,
  currentSection: null,
  nextSection: null,
  nextArrangementSection: null,
  nextGroupText: null,
  playOrderGroups: [],
  playOrderGroupIndex: null,
  currentServiceItem: null,
  nextServiceItem: null,
  timers: [],
  slidePreviewKey: null,
};

// Reported to the IntegrationManager so the Integrations card badge reflects
// reachability (separate from the "propresenter:status" data channel).

function getJson(host: string, port: number, path: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host, port, path, timeout: REQUEST_TIMEOUT_MS }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 400) {
        res.resume();
        reject(new Error(`HTTP ${status}`));
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          resolve(body ? parseJson(body, "ProPresenter's answer") : null);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

/**
 * One request whose BODY does not matter — resolves ProPresenter's status code.
 *
 * Sibling of getJson rather than a second HTTP client: same `http.get`, same
 * timeout, same rejection on a transport failure. It exists because getJson
 * rejects everything >= 400 with the same `HTTP <n>` Error, and a 404 from
 * `/v1/macro/<name>/trigger` is the ONE status worth telling apart — it means
 * the macro was renamed or deleted, which is the failure that actually happens
 * months later.
 */
function getStatusCode(host: string, port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host, port, path, timeout: REQUEST_TIMEOUT_MS }, (res) => {
      res.resume(); // drain, so the socket is freed rather than held open
      resolve(res.statusCode ?? 0);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

/** What a macro trigger did, or why it did nothing. Never thrown — returned. */
export interface MacroResult {
  ok: boolean;
  detail: string;
}

/**
 * One instance's macro names, and why they are missing when they are.
 *
 * Both halves, because the union across instances CAN partially fail: a booth
 * machine that is off must not make its macros look deleted without anyone
 * being told. The caller decides what to do with `error` — the option route
 * still answers with a list, because the rule editor has to open.
 */
export interface MacroListResult {
  names: string[];
  error: string | null;
}

// Safe nested getter: pick(obj, "a", "b") → obj?.a?.b (unknown-typed).
function pick(obj: unknown, ...keys: string[]): unknown {
  let cur: unknown = obj;
  for (const k of keys) {
    if (cur && typeof cur === "object" && k in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[k];
    } else {
      return undefined;
    }
  }
  return cur;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}
function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// ProPresenter group color is rgba with 0–1 channels → "#rrggbb".
function colorToHex(color: unknown): string {
  const c = (n: unknown) => clamp(Math.round((asNumber(n) ?? 0) * 255), 0, 255);
  const r = c(pick(color, "red"));
  const g = c(pick(color, "green"));
  const b = c(pick(color, "blue"));
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

interface MatchGroup {
  name: string;
  colorHex: string;
  slides: { text: string; notes: string }[];
}

// Flatten the active presentation's groups in document order, keeping each
// slide's text + chord (notes). ProPresenter slides carry no stable uuid, but
// text(+notes) is enough to find which group (= section) the live slide is in —
// and matching by CONTENT is immune to arrangement reordering and non-sequential
// jumps, unlike the global slide_index (which lives in a different/expanded
// space: e.g. it reports index 49 for a 44-slide deck).
function libraryGroups(active: unknown): MatchGroup[] {
  const gs = pick(active, "presentation", "groups");
  if (!Array.isArray(gs)) return [];
  return gs.map((g) => ({
    name: asString(pick(g, "name")) ?? "",
    colorHex: colorToHex(pick(g, "color")),
    slides: Array.isArray(pick(g, "slides"))
      ? (pick(g, "slides") as unknown[]).map((s) => ({
          text: asString(pick(s, "text")) ?? "",
          notes: asString(pick(s, "notes")) ?? "",
        }))
      : [],
  }));
}

// Locate the group + cumulative slide index whose content matches `text`
// (preferring an exact text+notes match, then text-only). Returns null when the
// text is empty (e.g. a media slide) or nothing matches.
function locateSlide(
  groups: MatchGroup[],
  text: string | null,
  notes: string | null,
): { name: string; colorHex: string; groupPos: number; cumIndex: number } | null {
  if (!text) return null;
  for (const requireNotes of [true, false]) {
    let cum = 0;
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      for (let si = 0; si < g.slides.length; si++) {
        const s = g.slides[si];
        if (s.text === text && (!requireNotes || !notes || s.notes === notes)) {
          return { name: g.name, colorHex: g.colorHex, groupPos: gi, cumIndex: cum + si };
        }
      }
      cum += g.slides.length;
    }
  }
  return null;
}

/** One slide of the play order: its group, where that group is played, its words. */
interface PlaySlide {
  name: string;
  colorHex: string;
  occurrence: number;
  text: string;
}

// Expand the presentation into PLAY order — one entry per slide, in the order
// ProPresenter actually presents them. ProPresenter's slide_index indexes into
// THIS sequence (it can exceed the library slide count because an arrangement
// repeats groups). The arrangement's `groups` is a list of group uuids (with
// repeats) defining play order. `current_arrangement` is often left blank even
// when an arrangement is in effect, so fall back to the sole arrangement when
// there's exactly one, then to library/document order as a last resort.
function playOrderSections(active: unknown): PlaySlide[] {
  const groups = pick(active, "presentation", "groups");
  if (!Array.isArray(groups)) return [];

  const byUuid = new Map<string, unknown>();
  for (const g of groups) {
    const u = asString(pick(g, "uuid"));
    if (u) byUuid.set(u, g);
  }
  // `occurrence` numbers the places a group is PLAYED, not the groups: a chorus an
  // arrangement repeats three times is three occurrences, and two choruses in a
  // row are still two. `text` is the slide's own words ("" for a slide with none).
  const expand = (g: unknown, occurrence: number): PlaySlide[] => {
    const name = asString(pick(g, "name")) ?? "";
    const colorHex = colorToHex(pick(g, "color"));
    const slides = pick(g, "slides");
    return (Array.isArray(slides) ? slides : []).map((s) => ({
      name,
      colorHex,
      occurrence,
      text: asString(pick(s, "text")) ?? "",
    }));
  };

  const arrUuid = asString(pick(active, "presentation", "current_arrangement"));
  const arrangements = pick(active, "presentation", "arrangements");
  let arr: unknown = null;
  if (Array.isArray(arrangements)) {
    if (arrUuid) arr = arrangements.find((a) => asString(pick(a, "id", "uuid")) === arrUuid) ?? null;
    if (!arr && arrangements.length === 1) arr = arrangements[0];
  }

  const refs = pick(arr, "groups");
  if (Array.isArray(refs)) {
    const out: PlaySlide[] = [];
    let occurrence = 0;
    for (const u of refs) {
      const g = byUuid.get(asString(u) ?? "");
      if (g) out.push(...expand(g, occurrence++));
    }
    if (out.length) return out;
  }

  // No usable arrangement — present in library/document order.
  return groups.flatMap((g, i) => expand(g, i));
}

/**
 * What `POST /v1/status/updates?sse` did.
 *
 * Three cases and not a boolean, because they want three different things:
 * hold the stream, fall back to polling for good, or back off and re-dial. A
 * two-state answer is how "this ProPresenter is too old" and "the machine just
 * went away" end up sharing a code path, and one of those must not be permanent.
 */
type SubscribeOutcome =
  | { kind: "streaming" }
  | { kind: "unsupported"; status: number }
  | { kind: "failed"; error: Error };

/**
 * An SSE event name reduced to the endpoint it reports on, or null.
 *
 * Tolerates the leading slash that four of the six frames carry and the two
 * `presentation/*` ones do not, and the `vN/` the `?sse` framing prepends and
 * the chunked-JSON framing omits. See handleStreamEvent for the captured names.
 */
function streamEndpointOf(name: string | null): string | null {
  const trimmed = name?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^\/?(?:v\d+\/)?/, "") || null;
}

/** Use ProPresenter's display text verbatim. Its payload has no numeric position, no fixed text format and no reliable per-timer direction or overrun setting. Drop stopped timers. */
function proTimersFrom(timers: unknown): ProTimer[] {
  if (!Array.isArray(timers)) return [];
  return timers
    .map((t) => ({
      name: asString(pick(t, "id", "name")) ?? "Timer",
      time: asString(pick(t, "time")) ?? "",
      state: asString(pick(t, "state")) ?? "",
    }))
    .filter((t) => t.state && t.state !== "stopped");
}

class ProPresenterService extends StatusIntegration<ProPresenterStatusDTO> {
  private host: string | null = null;
  private port: number | null = null;
  private pollMs = POLL_INTERVAL_MS;
  private lastJson = "";

  // Preview target for the /api/propresenter/thumbnail proxy.
  private activeUuid: string | null = null;
  private slideIdxZero: number | null = null;

  // Macro-name cache, per instance. See listMacros.
  private macroCache: { at: number; names: string[] } | null = null;

  // Playlist item cache (items change rarely — refetch only when the playlist
  // changes, or when a recorded failure comes due). See resolveServiceItems.
  private playlistUuid: string | null = null;
  private playlistItems: { name: string; index: number }[] = [];
  private playlistRetryAt = 0;
  private playlistFailures = 0;

  private frames: {
    active: unknown;
    slide: unknown;
    slideIndex: unknown;
    playlistActive: unknown;
    timers: unknown;
  } = { active: null, slide: null, slideIndex: null, playlistActive: null, timers: null };

  /** The held response, so teardown can hang up on it. */
  private stream: http.IncomingMessage | null = null;
  private req: http.ClientRequest | null = null;
  private publishTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while publish() is inside the playlist fetch; see publishSerially. */
  private publishing = false;
  /** A frame landed while a publish was in flight — run one more when it ends. */
  private publishAgain = false;
  /** A publish that threw: once per distinct error, and once when it recovers. */
  private readonly publishFailures = new RepeatLog("[propresenter] publishing status frames:");
  /** Endpoints already reported unreadable on THIS stream. Cleared with the
   *  stream, so a re-dial that hits the same schema says so again once. */
  private unreadable = new Set<string>();
  /** Set once this instance's ProPresenter refuses the subscription; see connect(). */
  private streamFallback = false;
  /** Keep the scheduled delay for the reconnect log. */
  private nextDelayMs = 0;
  private streamIdleMs = STREAM_IDLE_MS;
  private streamHadData = false;
  private silentStreams = 0;
  /** Forgive backoff only after a sustained stream because a peer can send one snapshot and hang up each time. */
  private sustainTimer: ReturnType<typeof setTimeout> | null = null;
  private playlistRetryBaseMs = PLAYLIST_RETRY_BASE_MS;
  private playlistRetryMaxMs = PLAYLIST_RETRY_MAX_MS;

  readonly id: string;
  private onEmitCb: (() => void) | null = null;

  constructor(id = "default") {
    // The primary instance keeps the original channel so built-in views + existing
    // consumers are untouched; extra instances get a per-id channel.
    super("propresenter", id === "default" ? "propresenter:status" : `propresenter:status:${id}`, OFFLINE);
    this.id = id;
  }

  protected get configured(): boolean {
    return !!this.host && !!this.port;
  }

  /** ProPresenter waits 5s before the first retry, not the shared 3s. */
  protected override get reconnectBaseMs(): number {
    return ERROR_BASE_MS;
  }

  /** Notified after this instance's status changes — the manager uses it to
   *  rebuild + broadcast the combined `propresenter:instances` payload. */
  setEmitListener(cb: () => void): void {
    this.onEmitCb = cb;
  }

  /** Latest polled status — lets a freshly-loaded dashboard hydrate immediately
   *  (we only broadcast on change, so otherwise it'd wait for the next slide). */
  getStatus(): ProPresenterStatusDTO {
    return this.getLatest();
  }

  /** Set the address without starting a connection. Tear down only on a target change because every settings save calls this. */
  setTarget(host: string | null, port: number | null, pollMs?: number): void {
    const nextHost = host?.trim() || null;
    const nextPort = port && port > 0 ? Math.floor(port) : null;
    const moved = nextHost !== this.host || nextPort !== this.port;
    this.host = nextHost;
    this.port = nextPort;
    // The service substitutes its default below 200 ms.
    this.pollMs = pollMs && pollMs >= 200 ? Math.floor(pollMs) : POLL_INTERVAL_MS;
    if (!moved) return;
    this.stop();
  }

  override start(): void {
    if (this.running || !this.configured) return;
    super.start();
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Reset the connection report so toggling off and on reports again. */
  override stop(): void {
    this.resetReport();
    super.stop();
  }

  /** Record the scheduled delay so the reconnect log can report it. */
  protected override scheduleIn(delayMs: number): void {
    this.nextDelayMs = delayMs;
    super.scheduleIn(delayMs);
  }

  protected override teardown(): void {
    this.activeUuid = null;
    this.slideIdxZero = null;
    // Everything learned belongs to the machine being left.
    this.playlistUuid = null;
    this.playlistItems = [];
    this.playlistRetryAt = 0;
    this.playlistFailures = 0;
    this.macroCache = null;
    this.closeStream();
    this.frames = { active: null, slide: null, slideIndex: null, playlistActive: null, timers: null };
    this.streamFallback = false;
    this.silentStreams = 0;
  }

  /** Hang up on the held stream and disarm everything it armed. */
  private closeStream(): void {
    this.publishTimer = cleared(this.publishTimer);
    this.publishAgain = false;
    this.clearIdleWatchdog();
    this.clearSustainTimer();
    this.unreadable.clear();
    const { stream, req } = this;
    this.stream = null;
    this.req = null;
    // Remove listeners first so destroying the stream cannot schedule a reconnect.
    for (const event of ["data", "end", "error"] as const) stream?.removeAllListeners(event);
    stream?.destroy();
    req?.destroy();
  }

  /** Current thumbnail source for the proxy route, or null when unavailable. */
  getThumbnailTarget(): { host: string; port: number; uuid: string; index: number } | null {
    if (!this.host || !this.port || !this.activeUuid || this.slideIdxZero == null) return null;
    return { host: this.host, port: this.port, uuid: this.activeUuid, index: this.slideIdxZero };
  }

  /** One-shot connectivity check for the Integrations "Test connection" button. */
  async test(host: string, port: number): Promise<{ ok: boolean; message?: string }> {
    try {
      const version = await getJson(host, port, "/version");
      const desc = asString(pick(version, "host_description")) ?? asString(pick(version, "name"));
      return { ok: true, message: `Connected to ${desc ?? "ProPresenter"}` };
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
  }

  /** Whether this instance has somewhere to dial. `configured` on the base is
   *  protected, and the manager has to know which instances are worth asking:
   *  one that was never set up is not part of the macro union, and reporting it
   *  as unreachable would put a warning in the log of every site that does not
   *  use ProPresenter, every time somebody opens the rule editor. */
  get hasTarget(): boolean {
    return this.configured;
  }

  /** Cache macro names for 30 seconds per instance. Failures are returned in error. */
  async listMacros(): Promise<MacroListResult> {
    const { host, port } = this;
    if (!host || !port) return { names: [], error: "ProPresenter is not configured" };
    const now = Date.now();
    if (this.macroCache && now - this.macroCache.at < MACRO_CACHE_MS) {
      return { names: this.macroCache.names, error: null };
    }
    try {
      const body = await getJson(host, port, "/v1/macros");
      // Discard the answer if this instance now points to a different machine.
      if (this.host !== host || this.port !== port) {
        console.warn(
          `[propresenter] macro list from ${host}:${port} discarded — ` +
            "the instance was pointed at another machine while it was being read",
        );
        return { names: [], error: "ProPresenter was re-pointed while its macros were being read" };
      }
      const names = Array.isArray(body)
        ? body.map((m) => asString(pick(m, "id", "name"))).filter((n): n is string => !!n)
        : [];
      this.macroCache = { at: Date.now(), names };
      return { names, error: null };
    } catch (err) {
      return { names: [], error: fetchFailureMessage(err, `${host}:${port}`) };
    }
  }

  /** Trigger by GET using the stored macro name. A 404 means it was renamed or deleted. */
  async triggerMacro(macro: string, label: string): Promise<MacroResult> {
    const name = String(macro ?? "").trim();
    if (!name) return { ok: false, detail: "no macro chosen" };
    const { host, port } = this;
    if (!host || !port) return { ok: false, detail: `${label} is not configured` };
    if (!this.running) {
      return { ok: false, detail: `${label} is switched off — nothing was sent to ${host}:${port}` };
    }
    try {
      const status = await getStatusCode(host, port, `/v1/macro/${encodeURIComponent(name)}/trigger`);
      if (status === 404) {
        console.warn(`[propresenter] macro "${name}" failed: no such macro on ${label} (404)`);
        return { ok: false, detail: `no macro called "${name}" on ${label}` };
      }
      if (status >= 400) {
        console.warn(`[propresenter] macro "${name}" failed: HTTP ${status} on ${label}`);
        return { ok: false, detail: `${label} answered HTTP ${status}` };
      }
      console.log(`[propresenter] macro "${name}" triggered on ${label}`);
      return { ok: true, detail: `triggered "${name}" on ${label}` };
    } catch (err) {
      const detail = fetchFailureMessage(err, `${host}:${port}`);
      console.warn(`[propresenter] macro "${name}" failed: ${scrubCause(detail)}`);
      return { ok: false, detail };
    }
  }

  protected async connect(): Promise<void> {
    if (!this.running || !this.host || !this.port) return;
    const host = this.host;
    const port = this.port;
    const run = this.run;
    try {
      // Probe /version first so an unreachable host reads as unreachable.
      await getJson(host, port, "/version");
      // Check current(run) after each await so a stale run cannot report.
      if (!this.current(run)) return;

      if (this.streamFallback) {
        await this.pollOnce(host, port, run);
        return;
      }

      const outcome = await this.subscribe(host, port);
      if (!this.current(run)) return;
      if (outcome.kind === "unsupported") {
        console.warn(
          `[propresenter] status/updates unsupported (HTTP ${outcome.status}) — ` +
            "falling back to polling for the rest of this run",
        );
        this.streamFallback = true;
        await this.pollOnce(host, port, run);
        return;
      }
      if (outcome.kind === "failed") throw outcome.error;
    } catch (err) {
      if (!this.current(run)) return;
      const msg = errorMessage(err);
      // Once per outage — a machine off all week shouldn't spam the log every retry.
      this.noteOutage(`${host}:${port} unreachable (${msg}) — backing off, will keep retrying quietly`);
      this.goOffline();
      this.report("error", `Can't reach ${host}:${port} — ${msg}`);
      this.scheduleReconnect();
    }
  }

  /** Keep the stream open without demand because an idle stream costs one 40-byte frame per second. */
  private subscribe(host: string, port: number): Promise<SubscribeOutcome> {
    return new Promise((resolve) => {
      const body = JSON.stringify(STREAM_ENDPOINTS);
      let settled = false;
      const settle = (outcome: SubscribeOutcome): void => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };

      let headerTimer: ReturnType<typeof setTimeout> | null = null;
      const clearHeaderTimer = (): void => {
        headerTimer = cleared(headerTimer);
      };

      const req = http.request(
        {
          host,
          port,
          method: "POST",
          path: "/v1/status/updates?sse",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
            Accept: "text/event-stream",
          },
        },
        (res) => {
          clearHeaderTimer();
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            res.resume();
            res.destroy();
            // Null the request so a late error on this dead handle cannot schedule a second reconnect.
            this.req = null;
            settle({ kind: "unsupported", status });
            return;
          }
          // ProPresenter 21.3 can omit Content-Type.
          this.stream = res;
          res.setEncoding("utf8");
          this.streamHadData = false;
          this.armSustainTimer();
          console.log(`[propresenter] streaming ${STREAM_ENDPOINTS.length} endpoints from ${host}:${port}`);
          // Past the silent threshold, the first byte proves recovery. A 2xx alone is insufficient.
          if (this.silentStreams < SILENT_STREAMS_BEFORE_ERROR) this.reportStreaming(host, port);

          const reader = createSseReader({
            maxBuffer: STREAM_MAX_BUFFER,
            onOverflow: () =>
              console.warn(
                `[propresenter] status buffer exceeded ${STREAM_MAX_BUFFER} chars from ${host}:${port} — resyncing`,
              ),
          });
          res.on("data", (chunk: string) => {
            if (!this.streamHadData) {
              this.streamHadData = true;
              this.reportStreaming(host, port);
            }
            this.armIdleWatchdog();
            for (const event of reader.push(chunk)) this.handleStreamEvent(event.event, event.data);
          });
          res.on("end", () => this.endStream("closed by ProPresenter"));
          res.on("error", (err) => this.endStream(errorMessage(err)));
          this.armIdleWatchdog();
          settle({ kind: "streaming" });
        },
      );
      this.req = req;
      // Time out headers only so a quiet healthy stream can stay open.
      headerTimer = setTimeout(() => {
        req.destroy(new Error(`no response to status/updates within ${REQUEST_TIMEOUT_MS}ms`));
      }, REQUEST_TIMEOUT_MS);
      keepSocketAlive(req, SOCKET_KEEPALIVE_MS);
      req.on("error", (err) => {
        clearHeaderTimer();
        // Fires both before the response (never connected) and after (the socket
        // died mid-stream). Only the first is an outcome; the second is an end.
        if (settled) this.endStream(errorMessage(err));
        else {
          this.req = null;
          settle({ kind: "failed", error: err });
        }
      });
      req.end(body);
    });
  }

  private endStream(reason: string): void {
    if (!this.stream && !this.req) return; // already torn down on purpose
    const hadData = this.streamHadData;
    this.closeStream();
    if (!this.running) return;
    this.silentStreams = hadData ? 0 : this.silentStreams + 1;
    this.scheduleReconnect();
    this.noteOutage(
      `stream ended (${reason}) — reconnecting in ${Math.round(this.nextDelayMs / 1000)}s`,
      "stream ended",
    );
    // Leave the badge alone on an ordinary drop so the next /version failure can name the address.
    if (this.silentStreams >= SILENT_STREAMS_BEFORE_ERROR) {
      const detail =
        `${this.host}:${this.port} accepts the status subscription and then sends nothing — ` +
        "the displays are holding the last slide it sent. Is ProPresenter's Network view wedged?";
      // At and beyond the threshold, report each time and log once.
      if (this.silentStreams === SILENT_STREAMS_BEFORE_ERROR) console.warn(`[propresenter] ${detail}`);
      this.report("error", detail);
      this.goOffline();
    }
  }

  /** "Streaming from h:p", from whichever proof of a live publisher came first —
   *  the 2xx, or the first byte. One template, because the two have to dedupe
   *  against each other in report(). */
  private reportStreaming(host: string, port: number): void {
    this.report("connected", `Streaming from ${host}:${port}`);
  }

  /** Require two idle windows plus the delay that got us here. Cap the delay term at one idle window so the threshold cannot outrun the ramp. */
  private sustainMs(): number {
    return Math.min(this.nextDelayMs, this.streamIdleMs) + this.streamIdleMs * 2;
  }

  private armSustainTimer(): void {
    this.clearSustainTimer();
    this.sustainTimer = armTimeout(() => {
      this.sustainTimer = null;
      // Held long enough to count. Only now is the back-off forgiven, and only
      // now does a silent run stop being a run.
      this.resetBackoff();
      this.silentStreams = 0;
    }, this.sustainMs());
  }

  private clearSustainTimer(): void {
    this.sustainTimer = cleared(this.sustainTimer);
  }

  /** Restart the silence watchdog — the primary liveness check. See STREAM_IDLE_MS. */
  private armIdleWatchdog(): void {
    this.clearIdleWatchdog();
    this.idleTimer = armTimeout(() => {
      this.idleTimer = null;
      this.endStream(`no heartbeat for ${Math.round(this.streamIdleMs / 1000)}s`);
    }, this.streamIdleMs);
  }

  private clearIdleWatchdog(): void {
    this.idleTimer = cleared(this.idleTimer);
  }

  /**
   * File one frame under the endpoint it belongs to, and queue a publish.
   *
   * THE EVENT NAME IS NOT THE NAME THAT WAS SUBSCRIBED. Verified on 21.3 against
   * the exact six-endpoint subscription above:
   *
   *   subscribed                    arrives as
   *   status/slide                  event: /v1/status/slide
   *   timers/current                event: /v1/timers/current
   *   playlist/active               event: /v1/playlist/active
   *   timer/system_time             event: /v1/timer/system_time
   *   presentation/slide_index      event: v1/presentation/slide_index
   *   presentation/active           event: v1/presentation/current
   *
   * Three separate traps in one list. The name is version-prefixed, so matching
   * the subscribed name finds nothing at all. The leading slash is on four of the
   * six and absent from the two `presentation/*` ones, so demanding it loses
   * sections, slide count and progress. And `presentation/active` is delivered
   * under a different endpoint name entirely — `presentation/current` — which is
   * the 14KB document every one of those fields is derived from.
   *
   * Hence: strip an optional leading slash and an optional `vN/`, then match, and
   * accept both names for the document. Unknown endpoints are ignored rather than
   * logged — a point release adding a frame must not fill the log.
   */
  private handleStreamEvent(name: string | null, data: string): void {
    const endpoint = streamEndpointOf(name);
    if (!endpoint) return;
    // The heartbeat. It has already re-armed the watchdog in the data handler and
    // contributes nothing to the DTO, so it must not cost a rebuild of the whole
    // presentation once a second.
    if (endpoint === "timer/system_time") return;

    let parsed: unknown;
    try {
      parsed = data ? parseJson(data, "the frame") : null;
    } catch (err) {
      // Degraded rather than rethrown, for the same reason the playlist read a
      // hundred lines below is: a frame this app cannot read is ONE field going
      // absent, and dropping a healthy stream over it would blank the slide, the
      // sections and the timers with it. It is on the log with the endpoint, the
      // reason and the address — a truncated frame and a schema change are the
      // same blank panel and different fixes.
      //
      // Once per endpoint per stream, matching the playlist's discipline: a
      // schema change fires on every slide advance, and a line each would be the
      // whole log by the end of a service.
      if (!this.unreadable.has(endpoint)) {
        this.unreadable.add(endpoint);
        console.warn(
          `[propresenter] unreadable ${endpoint} frame from ${this.host}:${this.port} ` +
            `(${scrubCause(errorMessage(err))}) — that field goes blank, staying quiet about the rest`,
        );
      }
      // DROPPED, not kept. Keeping the last good value is only "that field stops
      // advancing" when the fields are independent, and they are not: the
      // `presentation/current` document is where the section name, the slide
      // COUNT and the progress come from, and `presentation/slide_index` goes on
      // arriving beside it. Held, they describe slide 9 of the previous
      // document's 6 — confidently wrong rather than stale, which is worse on a
      // stage display than a blank. Published immediately for the same reason.
      if (!this.storeFrame(endpoint, null)) return;
      this.queuePublish();
      return;
    }

    if (!this.storeFrame(endpoint, parsed)) return;
    this.queuePublish();
  }

  /** File a parsed frame (or `null`, for one that could not be read) under the
   *  endpoint it belongs to. False for an endpoint this app does not keep. */
  private storeFrame(endpoint: string, value: unknown): boolean {
    switch (endpoint) {
      case "status/slide":
        this.frames.slide = value;
        return true;
      case "presentation/slide_index":
        this.frames.slideIndex = value;
        return true;
      case "presentation/active":
      case "presentation/current":
        this.frames.active = value;
        return true;
      case "playlist/active":
        this.frames.playlistActive = value;
        return true;
      case "timers/current":
        this.frames.timers = value;
        return true;
      default:
        return false; // not one of ours
    }
  }

  /** Collapse a burst of frames into one DTO. See PUBLISH_COALESCE_MS. */
  private queuePublish(): void {
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      void this.publishSerially(); // settles its own failures; see the loop
    }, PUBLISH_COALESCE_MS);
  }

  /**
   * One publish at a time, and never a lost frame.
   *
   * The timer above nulls itself BEFORE publish() runs, so a frame arriving while
   * publish is inside the playlist fetch arms a fresh timer and a second publish
   * starts alongside the first. In the steady state the fetch resolves in a
   * microtask and nothing interleaves — but the moment the playlist changes or a
   * retry comes due there is a real request in flight, and two publishes both
   * read the playlist identifier that has not been reassigned yet: two identical
   * requests, both emitting, and if the first is slower the OLDER frame
   * broadcasts last. That is the mismatched frame PUBLISH_COALESCE_MS exists to
   * keep off every display, arriving by the other door.
   *
   * Re-queued rather than dropped: the frame that lost the race is the newest
   * one, and dropping it leaves the display a slide behind until something else
   * changes.
   *
   * The loop runs while a re-run is queued, whatever run it started for. A
   * restart (stop then start, inside one tick) while the playlist read is out
   * leaves the new stream's frames queued here; the stale publish returns
   * without emitting, and the re-run is the one that publishes them. publish()
   * re-reads the run and `running` itself, and closeStream() clears the queue,
   * so a re-run queued by the stream being left never publishes the new one's
   * still-empty frames.
   */
  private async publishSerially(): Promise<void> {
    if (this.publishing) {
      this.publishAgain = true;
      return;
    }
    this.publishing = true;
    try {
      do {
        this.publishAgain = false;
        // Caught per pass, and only logged: a timer started this, so there is no
        // caller to hand the failure to, and an escaped rejection here takes the
        // process down. Per pass so a throw cannot strand the re-run behind it.
        try {
          await this.publish();
          this.notePublish(this.publishFailures.ok(Date.now()));
        } catch (err) {
          this.notePublish(this.publishFailures.fail(scrubCause(errorMessage(err)), Date.now()));
        }
      } while (this.publishAgain);
    } finally {
      this.publishing = false;
    }
  }

  private notePublish({ line }: { line: string | null }): void {
    if (line) console.warn(line);
  }

  private async publish(): Promise<void> {
    if (!this.running || !this.host || !this.port) return;
    const run = this.run;
    const { active, slide, slideIndex, playlistActive, timers } = this.frames;
    const services = await this.resolveServiceItems(this.host, this.port, playlistActive, run);
    // stop() — or a restart — landed inside the playlist fetch.
    if (!this.current(run)) return;
    this.emit(this.buildStatus(active, slide, slideIndex, services, timers));
  }

  /**
   * One round of the old six-request poll — the fallback, and nothing else.
   *
   * Unchanged from what shipped, demand gate included: this path really does
   * five requests a cycle, so backing off when nothing is watching is still the
   * right trade for it.
   */
  private async pollOnce(host: string, port: number, run: number): Promise<void> {
    const [active, slide, slideIndex, playlistActive, timers] = await Promise.all([
      getJson(host, port, "/v1/presentation/active").catch(() => null),
      getJson(host, port, "/v1/status/slide").catch(() => null),
      getJson(host, port, "/v1/presentation/slide_index").catch(() => null),
      getJson(host, port, "/v1/playlist/active").catch(() => null),
      getJson(host, port, "/v1/timers/current").catch(() => null),
    ]);
    // Five round trips wide. A stopped instance emitting "connected" here undoes
    // the OFFLINE frame stop() just published; a superseded one emits the old
    // machine's slide onto the new one's channel.
    if (!this.current(run)) return;

    const services = await this.resolveServiceItems(host, port, playlistActive, run);
    if (!this.current(run)) return;

    this.emit(this.buildStatus(active, slide, slideIndex, services, timers));
    this.report("connected", `Connected to ${host}:${port}`);
    this.resetBackoff(); // reconnected
    // Fast poll only while something consumes this instance; else keepalive.
    // `inDemand` and not an SSE-subscriber check: nothing in-process reads this
    // payload today, so the two are identical — but the moment one does, a
    // browser-only check would quietly hand it five-second-old slides instead.
    this.scheduleIn(this.inDemand ? this.pollMs : IDLE_INTERVAL_MS);
  }

  private async resolveServiceItems(
    host: string,
    port: number,
    playlistActive: unknown,
    run: number,
  ): Promise<{ current: string | null; next: string | null }> {
    const pUuid = asString(pick(playlistActive, "presentation", "playlist", "uuid"));
    const curName = asString(pick(playlistActive, "presentation", "item", "name"));
    const curIndex = asNumber(pick(playlistActive, "presentation", "item", "index"));
    if (!pUuid) return { current: curName, next: null };

    const changed = pUuid !== this.playlistUuid;
    const retryDue = this.playlistRetryAt > 0 && Date.now() >= this.playlistRetryAt;
    if (changed || retryDue) {
      if (changed) {
        this.playlistFailures = 0;
        this.playlistRetryAt = 0;
      }
      try {
        const pl = await getJson(host, port, `/v1/playlist/${encodeURIComponent(pUuid)}`);
        if (!this.current(run)) return { current: curName, next: null };
        const items = pick(pl, "items");
        this.playlistItems = Array.isArray(items)
          ? items
              .map((it) => ({
                name: asString(pick(it, "id", "name")) ?? "",
                index: asNumber(pick(it, "id", "index")) ?? -1,
              }))
              .filter((it) => it.name)
          : [];
        this.playlistUuid = pUuid;
        this.playlistFailures = 0;
        this.playlistRetryAt = 0;
      } catch (err) {
        if (!this.current(run)) return { current: curName, next: null };
        // Record the playlist uuid even on failure to avoid refetching each frame. Degrade the playlist fields so the slide stays visible.
        this.playlistUuid = pUuid; // recorded on failure too: see the note above
        this.playlistItems = [];
        this.playlistFailures++;
        const wait = backoffMs(this.playlistFailures, this.playlistRetryBaseMs, this.playlistRetryMaxMs);
        this.playlistRetryAt = Date.now() + wait;
        if (this.playlistFailures === 1) {
          console.warn(
            `[propresenter] playlist unreadable on ${host}:${port} (${scrubCause(errorMessage(err))}) — ` +
              `no next-item name, retrying in ${Math.round(wait / 1000)}s`,
          );
        }
      }
    }

    let next: string | null = null;
    if (curIndex != null) {
      next = this.playlistItems.find((it) => it.index === curIndex + 1)?.name ?? null;
    }
    return { current: curName, next };
  }

  private buildStatus(
    active: unknown,
    slide: unknown,
    slideIndex: unknown,
    services: { current: string | null; next: string | null },
    timers: unknown,
  ): ProPresenterStatusDTO {
    const currentItem =
      asString(pick(active, "presentation", "id", "name")) ??
      asString(pick(active, "presentation", "name"));

    const currentSlideText = asString(pick(slide, "current", "text"));
    const nextSlideText = asString(pick(slide, "next", "text"));
    const currentNotes = asString(pick(slide, "current", "notes"));
    const nextNotes = asString(pick(slide, "next", "notes"));

    // Resolve sections from the PLAY-ORDER position. ProPresenter's slide_index
    // indexes the arrangement-expanded play order, so play[idx] is the live
    // slide's group — exact for repeated groups AND for text-less Intro/
    // Instrumental/Outro slides (which can't be matched by content). When there's
    // no index (rare), fall back to matching the slide text against the groups.
    const play = playOrderSections(active);
    const total = play.length;
    const idxZeroRaw = asNumber(pick(slideIndex, "presentation_index", "index"));
    const idxZero =
      idxZeroRaw == null
        ? null
        : total > 0
          ? clamp(idxZeroRaw, 0, total - 1)
          : Math.max(idxZeroRaw, 0);

    let currentSection: ProSection | null = null;
    let nextSection: ProSection | null = null;
    let nextArrangementSection: ProSection | null = null;
    let nextGroupText: string | null = null;
    let playOrderGroupIndex: number | null = null;

    // The groups in the order they are played, one per OCCURRENCE: the whole
    // arrangement as a strip. Unnamed groups are left out, as they are from the
    // section names above; `occurrenceAt` maps a play-order slide to its entry.
    const playOrderGroups: ProSection[] = [];
    const occurrenceAt = new Map<number, number>();
    for (const sl of play) {
      if (!sl.name || occurrenceAt.has(sl.occurrence)) continue;
      occurrenceAt.set(sl.occurrence, playOrderGroups.length);
      playOrderGroups.push({ name: sl.name, colorHex: sl.colorHex });
    }

    if (idxZero != null && total > 0) {
      const cur = play[idxZero];
      // idxZero is clamped into 0..total-1 above, so `cur` exists. A slide in an
      // unnamed group has no entry in the strip, so no place in it.
      playOrderGroupIndex = occurrenceAt.get(cur.occurrence) ?? null;
      if (cur.name) currentSection = { name: cur.name, colorHex: cur.colorHex };
      const nxt = play[idxZero + 1];
      if (nxt?.name) nextSection = { name: nxt.name, colorHex: nxt.colorHex };
      // "Then": next differently-named group later in the play order.
      for (let i = idxZero + 1; i < total; i++) {
        if (play[i].name && play[i].name !== currentSection?.name) {
          nextArrangementSection = { name: play[i].name, colorHex: play[i].colorHex };
          nextGroupText = play[i].text;
          break;
        }
      }
    } else {
      const groups = libraryGroups(active);
      const curLoc = locateSlide(groups, currentSlideText, currentNotes);
      const nextLoc = locateSlide(groups, nextSlideText, nextNotes);
      if (curLoc?.name) currentSection = { name: curLoc.name, colorHex: curLoc.colorHex };
      if (nextLoc?.name) nextSection = { name: nextLoc.name, colorHex: nextLoc.colorHex };
    }

    const idx = idxZero == null ? null : idxZero + 1;
    const slideCount = total > 0 ? total : null;
    const slidesRemaining =
      idx != null && slideCount != null ? Math.max(0, slideCount - idx) : null;

    if (process.env.PP_DEBUG) {
      console.log(
        `[propresenter] rawIdx=${idxZeroRaw}→${idxZero}/${total} ` +
          `section=${JSON.stringify(currentSection?.name ?? null)} ` +
          `next=${JSON.stringify(nextSection?.name ?? null)} ` +
          `curText=${JSON.stringify((currentSlideText ?? "").slice(0, 24))}`,
      );
    }

    // Running named timers, `time` verbatim. See proTimersFrom — the reason it is
    // not anchored the way the OBS record clock is lives on that function.
    const runningTimers: ProTimer[] = proTimersFrom(timers);

    // Use the raw ProPresenter index for the thumbnail proxy and include the arrangement so reordering invalidates the cached image.
    const arrUuid = asString(pick(active, "presentation", "current_arrangement"));
    this.activeUuid = asString(pick(active, "presentation", "id", "uuid"));
    this.slideIdxZero = idxZeroRaw;
    const slidePreviewKey =
      this.activeUuid && idxZeroRaw != null
        ? `${this.activeUuid}:${arrUuid ?? ""}:${idxZeroRaw}`
        : null;

    return {
      connected: true,
      currentItem,
      nextItem: nextSlideText,
      slideIndex: idx,
      slideCount,
      slidesRemaining,
      currentSlideText,
      nextSlideText,
      currentNotes,
      nextNotes,
      currentSection,
      nextSection,
      nextArrangementSection,
      nextGroupText,
      playOrderGroups,
      playOrderGroupIndex,
      currentServiceItem: services.current,
      nextServiceItem: services.next,
      timers: runningTimers,
      slidePreviewKey,
    };
  }

  protected override emit(status: ProPresenterStatusDTO): void {
    this.last = status;
    const json = JSON.stringify(status);
    if (json === this.lastJson) return;
    this.lastJson = json;
    // Bump rev only on a changed frame.
    this.bumpRev();
    broadcast(this.channel, this.stamped(status));
    this.onEmitCb?.();
  }
}

export const propresenterService = new ProPresenterService("default");

// ── Multi-instance manager ────────────────────────────────────────────────────
// A site can run two auditoriums, each with its own ProPresenter machine. The
// PRIMARY instance stays `propresenterService` (channel "propresenter:status",
// unchanged for built-in views); EXTRA instances are managed here, each on its
// own channel. A combined snapshot (all instances + their status) is broadcast on
// "propresenter:instances" so a custom layout object can pick which one it reads.

export interface PropInstanceConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  pollMs?: number;
  enabled?: boolean;
}

class ProPresenterManager {
  private extras = new Map<string, ProPresenterService>();
  private names = new Map<string, string>(); // id → display name (incl. "default")
  private conn = new Map<string, PropInstanceConn>(); // id → reachability (extras only)
  private defaultName = "Main";

  init(): void {
    propresenterService.setEmitListener(() => this.broadcastCombined());
  }

  /** Reconcile the extra instances to `extras`; `defaultName` names the primary.
   *  Pass an empty `extras` list to tear them all down (integration disabled). */
  apply(defaultName: string | null, extras: PropInstanceConfig[]): void {
    this.defaultName = defaultName?.trim() || "Main";
    const wanted = new Set(extras.map((e) => e.id));
    for (const [id, svc] of this.extras) {
      if (!wanted.has(id)) {
        svc.stop();
        this.extras.delete(id);
        this.names.delete(id);
        this.conn.delete(id);
      }
    }
    for (const e of extras) {
      let svc = this.extras.get(e.id);
      if (!svc) {
        svc = new ProPresenterService(e.id);
        svc.setEmitListener(() => this.broadcastCombined());
        // Surface reachability the same way the primary does (connecting → the
        // service's listener flips it to connected/error on the first tick, and
        // says "Streaming from" or "Connected to" depending which path it took).
        svc.setConnectionListener((state, message) => {
          this.conn.set(e.id, { state, message });
          this.broadcastCombined();
        });
        this.extras.set(e.id, svc);
      }
      this.names.set(e.id, e.name?.trim() || e.id);
      // WHERE first and unconditionally, from whatever the settings now say —
      // see setTarget. An instance left pointed at its old machine while
      // switched off is one whose macros the rule editor reads off the wrong
      // booth machine.
      svc.setTarget(e.host, e.port, e.pollMs);
      if (e.enabled !== false && e.host && e.port > 0) {
        // "Connecting to", not "Polling": this instance holds a stream, and only
        // the fallback polls at all. The message survives until the first tick.
        //
        // ONLY when something is actually being started. start() is a no-op on
        // an instance that is already running, and setTarget does not re-dial an
        // unchanged target — so on an ordinary settings save this wrote
        // "Connecting to h:p" over a live stream and nothing ever took it back.
        // The same two lines are in integration-manager.applyPropresenter for
        // the primary.
        if (!svc.isRunning) {
          this.conn.set(e.id, { state: "connecting", message: `Connecting to ${e.host}:${e.port}` });
        }
        svc.start();
      } else {
        svc.stop();
        this.conn.set(e.id, { state: "disconnected", message: null });
      }
    }
    this.broadcastCombined();
  }

  private broadcastCombined(): void {
    broadcast("propresenter:instances", this.getInstancesDto());
  }

  getInstancesDto(): PropInstancesDTO {
    const list: PropInstanceMeta[] = this.listInstances();
    const status: Record<string, ProPresenterStatusDTO> = {
      default: propresenterService.getStatus(),
    };
    for (const [id, svc] of this.extras) status[id] = svc.getStatus();
    // The primary's rich state lives on its integration card; here we derive it
    // from the polled status so the map is complete. Extras carry their own state.
    const conn: Record<string, PropInstanceConn> = {
      default: {
        state: propresenterService.getStatus().connected ? "connected" : "disconnected",
        message: null,
      },
    };
    for (const id of this.extras.keys()) {
      conn[id] = this.conn.get(id) ?? { state: "disconnected", message: null };
    }
    return { list, status, conn };
  }

  /** Thumbnail target for a given instance ("default"/empty → primary). */
  getThumbnailTarget(id: string | null | undefined) {
    if (!id || id === "default") return propresenterService.getThumbnailTarget();
    return this.extras.get(id)?.getThumbnailTarget() ?? null;
  }

  /** Every instance a rule can address: the primary plus the configured extras. */
  listInstances(): { id: string; name: string }[] {
    return [
      { id: "default", name: this.defaultName },
      ...[...this.extras.keys()].map((id) => ({ id, name: this.names.get(id) ?? id })),
    ];
  }

  /** The service + display name behind an instance id, or null for one that is
   *  not there. Blank/"default" means the primary, the same as everywhere else
   *  a layout object names an instance. */
  private resolve(id: string | null | undefined): { svc: ProPresenterService; label: string } | null {
    if (!id || id === "default") return { svc: propresenterService, label: this.defaultName };
    const svc = this.extras.get(id);
    return svc ? { svc, label: this.names.get(id) ?? id } : null;
  }

  /**
   * Macro names on one instance. An unknown instance id is a RETURNED failure,
   * not a throw: an operator can delete an instance a rule still names, and that
   * has to read as a failed action rather than a crashed engine.
   */
  async listMacros(instanceId: string | null | undefined): Promise<MacroListResult> {
    const target = this.resolve(instanceId);
    if (!target) return { names: [], error: `no ProPresenter instance "${instanceId}"` };
    return target.svc.listMacros();
  }

  /**
   * Every macro name across every CONFIGURED instance, unioned, with where each
   * one lives.
   *
   * Instances are read in parallel and independently: one machine being off
   * costs its own macros, never the other's. An instance that could not be read
   * is named on `unreachable` so the caller can say so — silently dropping it
   * would make its macros look deleted.
   *
   * An instance with no host is not asked and is not counted. It is not a
   * failure — it is an instance that does not exist yet — and counting it would
   * both log a warning on every editor open at a site that does not use
   * ProPresenter, and mark every real macro as living on one machine "only"
   * because the phantom one did not report it.
   */
  async allMacros(): Promise<{
    names: { name: string; instances: string[] }[];
    instanceCount: number;
    unreachable: string[];
  }> {
    const instances = this.listInstances().filter((i) => this.resolve(i.id)?.svc.hasTarget);
    const results = await Promise.all(instances.map((i) => this.listMacros(i.id)));
    // A Map keyed by name preserves first-seen order, which is ProPresenter's
    // own macro order on the primary — the order the operator sees in the app.
    const byName = new Map<string, string[]>();
    const unreachable: string[] = [];
    results.forEach((r, idx) => {
      const label = instances[idx].name;
      if (r.error) {
        unreachable.push(label);
        return;
      }
      for (const name of r.names) {
        const seen = byName.get(name);
        if (seen) {
          if (!seen.includes(label)) seen.push(label);
        } else {
          byName.set(name, [label]);
        }
      }
    });
    if (unreachable.length) {
      console.warn(`[propresenter] macro list unavailable from ${unreachable.join(", ")} — offering the rest`);
    }
    return {
      names: [...byName].map(([name, on]) => ({ name, instances: on })),
      instanceCount: instances.length,
      unreachable,
    };
  }

  /** Trigger a macro by name on one instance, for the `propresenter.macro`
   *  action. Never throws — see ProPresenterService.triggerMacro. */
  async triggerMacro(instanceId: string | null | undefined, macro: string): Promise<MacroResult> {
    const target = this.resolve(instanceId);
    if (!target) {
      const detail = `no ProPresenter instance "${instanceId}" — re-pick it on this rule`;
      console.warn(`[propresenter] macro "${String(macro ?? "").trim()}" failed: ${detail}`);
      return { ok: false, detail };
    }
    return target.svc.triggerMacro(macro, target.label);
  }
}

export const propresenterManager = new ProPresenterManager();
