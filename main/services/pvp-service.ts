// Poll because PVP has no push endpoint. Gate cadence on inDemand so rules count as consumers.
// Override changed() because each poll creates a new layers array.

import { errorMessage } from "./errors.js";
import { hasUserinfo } from "./http-origin.js";
import { dialTarget, StatusIntegration } from "./integration-base.js";
import { pinToOrigin } from "./pinned-origin.js";
import { scrub, scrubCause } from "./scrub.js";
import {
  cueSuccessors, driftedLayers, hasUnknownCue, isPlaylistsResponse, isWorkspaceResponse,
  layerSignature, parseWorkspace, rawTransports, updateFrozen, updateMediaSince, withHeld, withMediaSinceAt,
  withNextCues,
} from "./pvp-parse.js";
import type { FrozenEntry, MediaSinceEntry, RawTransport } from "./pvp-parse.js";
import {
  PVP_OFFLINE,
  duplicatedPvpLayerNames,
  hasContent,
  pvpLayerKey,
  type PvpLayerDTO,
  type PvpStatusDTO,
} from "../types/pvp.js";
import { armTimeout } from "./timers.js";
import { parseJsonResponse } from "./parse-json.js";

/** Active cadence bounds how long cue changes take to reach rules. */
const POLL_MS = 1000;
const IDLE_POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 4000;

/** Send a keepalive for clients without a recent frame. */
const KEEPALIVE_MS = 15_000;

/** Bound the progress clock's drift from its last anchor. */
const DRIFT_TOLERANCE_SEC = 1;

/**
 * How long a running clip's elapsed time must read the same before it is held.
 * Longer than any step PVP's clock was seen or suspected to move in (a value
 * that changes every 2 or 3 s, read every second, must never hold), and short
 * enough that a clip stuck on its last frame steadies within a few seconds.
 */
const HOLD_AFTER_MS = 5000;

/** Re-read because PVP applies writes asynchronously. */
const VERIFY_ATTEMPTS = 4;
const VERIFY_INTERVAL_MS = 150;

/** Bound the age of cached playlist changes. */
const PLAYLIST_TTL_MS = 5 * 60_000;

/** Throttle cache misses to bound reads for cues with no playlist successor. */
const PLAYLIST_MISS_COOLDOWN_MS = 30_000;

/** Matches the default PVP import setting. */
const DEFAULT_IMAGE_DURATION_SEC = 20;
const MIN_IMAGE_DURATION_SEC = 1;
const MAX_IMAGE_DURATION_SEC = 3600;

const delay = (ms: number): Promise<void> => new Promise((r) => armTimeout(r, ms));

/** What a command claims it did, and how to tell whether it happened. */
export interface PvpVerify {
  /** Reads back to the operator as the action's detail. Present tense, no
   *  punctuation: "layer Graphics cleared". */
  what: string;
  holds(layers: readonly PvpLayerDTO[]): boolean;
}

export interface PvpTarget {
  host: string;
  port: number;
  https: boolean;
  token: string | null;
}

declare const PVP_ORIGIN: unique symbol;
declare const PVP_URL: unique symbol;
/** The operator's configured ProVideoPlayer `scheme://host:port`, and nothing
 *  after it. Made only by `pvpOrigin`, which refuses a host that is not one. */
export type PvpOrigin = string & { readonly [PVP_ORIGIN]: true };
/** A request URL on a `PvpOrigin`. Made only by `pvpUrl`; a plain string does not
 *  type-check at the fetch. */
export type PvpUrl = string & { readonly [PVP_URL]: true };

/** The target as `scheme://host:port`. Not checked: see `pvpOrigin`. */
function plainOrigin(t: PvpTarget): string {
  return `${t.https ? "https" : "http"}://${t.host}:${t.port}`;
}

/** The origin the bearer token may reach. Throws unless host and port make a bare origin: a host with `/ ? # @ \` would send the request elsewhere. */
export function pvpOrigin(t: PvpTarget): PvpOrigin {
  const text = plainOrigin(t);
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new Error(`the ProVideoPlayer host "${scrub(t.host, 80)}" is not a usable host name or address`);
  }
  const port = String(t.port) === (t.https ? "443" : "80") ? "" : String(t.port);
  if (
    u.protocol !== `${t.https ? "https" : "http"}:` || u.port !== port || hasUserinfo(u) ||
    u.pathname !== "/" || u.search !== "" || u.hash !== ""
  ) {
    throw new Error(`the ProVideoPlayer host "${scrub(t.host, 80)}" is not a plain host name or address`);
  }
  return u.origin as PvpOrigin;
}

/** `path` is the code's own, with a leading slash: `/transportState/workspace`. */
export function pvpUrl(origin: PvpOrigin, path: string): PvpUrl {
  return `${origin}/api/0${path}` as PvpUrl;
}

/**
 * The ONLY request to ProVideoPlayer: it carries the Network API bearer token.
 * `url` is re-pinned onto `origin` here, so a `path` that begins `//` or holds an
 * `@` can never move the token to another host.
 */
export function pvpFetch(origin: PvpOrigin, url: PvpUrl, init: RequestInit): Promise<Response> {
  return fetch(pinToOrigin(origin, url, "pvp"), init);
}

/** What configure() polls and test() tries: one reading of the settings, so Test
 *  cannot pass or fail on a token the live poll would not send. */
function dialPvp(host: string, port: number, https: boolean, token: string | null): PvpTarget | null {
  const at = dialTarget(host, port);
  return at && { ...at, https, token: token?.trim() || null };
}

class PvpService extends StatusIntegration<PvpStatusDTO, PvpTarget> {
  private imageDurationSec: number = DEFAULT_IMAGE_DURATION_SEC;
  private lastBroadcastAtMs = 0;
  private mediaSince = new Map<string, MediaSinceEntry>();
  /** Each running clip's elapsed reading across reads, for `held`. */
  private frozen = new Map<string, FrozenEntry>();
  /** Layers last published held, so the line is said on the change, not every poll. */
  private heldLayers = new Set<string>();
  /** Each read's raw transport fields, by the array parseWorkspace returned for it. */
  private readonly rawOf = new WeakMap<readonly PvpLayerDTO[], Map<string, RawTransport>>();
  /** Discard a late poll or verify response when a newer read has already landed. */
  private freshestReadAtMs = 0;

  /** Null means the playlist has never loaded. An empty map is a successful empty read. */
  private successors: Map<string, string | null> | null = null;
  private playlistsReadAtMs = 0;
  private playlistErrorLogged = false;
  private loggedDuplicateNames = "";

  constructor() {
    super("pvp", "pvp:status", PVP_OFFLINE);
  }

  configure(host: string, port: number, https: boolean, token: string | null, imageDurationSec: number): void {
    if (
      Number.isFinite(imageDurationSec) &&
      imageDurationSec >= MIN_IMAGE_DURATION_SEC &&
      imageDurationSec <= MAX_IMAGE_DURATION_SEC
    ) {
      this.imageDurationSec = Math.round(imageDurationSec);
    } else {
      console.warn(`[pvp] image duration ${imageDurationSec} ignored, using ${DEFAULT_IMAGE_DURATION_SEC}`);
      this.imageDurationSec = DEFAULT_IMAGE_DURATION_SEC;
    }
    this.retarget(dialPvp(host, port, https, token));
  }

  /** A (re)configure is a fresh start: the hold times and the playlist tree may belong to a machine the operator switched away from. */
  protected override forgetTarget(): void {
    this.mediaSince = new Map();
    this.forgetHolds();
    this.successors = null;
    this.playlistsReadAtMs = 0;
    this.playlistErrorLogged = false;
    this.loggedDuplicateNames = "";
  }

  /** The token is never logged, here or anywhere. */
  protected override get startNote(): string | null {
    return this.target && `polling ${plainOrigin(this.target)}`;
  }

  private async request(
    t: PvpTarget,
    path: string,
    init?: { method: string; body?: string },
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (t.token) headers.Authorization = `Bearer ${t.token}`;
    if (init?.body != null) headers["Content-Type"] = "application/json";
    const origin = pvpOrigin(t);
    const res = await pvpFetch(origin, pvpUrl(origin, path), {
      method: init?.method ?? "GET",
      body: init?.body,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      // PVP answers 404 for both a wrong path and a disabled Network API.
      if (res.status === 404) {
        throw new Error(
          "HTTP 404 — either the path is wrong or PVP's Network API is off. Check Preferences -> Network -> Network API, and that the port is the API port, not the documentation port.",
        );
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(`HTTP ${res.status} — PVP rejected the API token.`);
      }
      throw new Error(`ProVideoPlayer returned HTTP ${res.status}`);
    }
    return res;
  }

  private async fetchWorkspace(t: PvpTarget): Promise<PvpLayerDTO[]> {
    const res = await this.request(t, "/transportState/workspace");
    const body = await parseJsonResponse(res, "ProVideoPlayer's workspace");
    // A 200 is not enough: parseWorkspace answers [] for an empty workspace and for a non-workspace response (the API documentation port).
    if (!isWorkspaceResponse(body)) {
      throw new Error(
        "answered, but the response was not a ProVideoPlayer workspace. Check the port is the Network API port from Preferences -> Network -> Network API, not the port PVP serves its API documentation on.",
      );
    }
    const layers = parseWorkspace(body);
    this.rawOf.set(layers, rawTransports(body));
    return layers;
  }

  private async loadSuccessors(
    t: PvpTarget,
  ): Promise<{ successors: Map<string, string | null> } | { error: string }> {
    try {
      const res = await this.request(t, "/data/playlists");
      const body = await parseJsonResponse(res, "ProVideoPlayer's playlist tree");
      // Same trap as the workspace read: the documentation port answers 200 with JSON.
      if (!isPlaylistsResponse(body)) return { error: "the response was not a ProVideoPlayer playlist tree" };
      return { successors: cueSuccessors(body) };
    } catch (err) {
      return { error: errorMessage(err) };
    }
  }

  /** Gate every playlist read behind a clock so a failed endpoint cannot be queried on every poll. Unknown cues still obey the miss cooldown. */
  static shouldReadPlaylists(hasCache: boolean, ageMs: number, hasUnknownCue: boolean): boolean {
    if (!hasCache) return ageMs >= PLAYLIST_MISS_COOLDOWN_MS;
    return ageMs >= PLAYLIST_TTL_MS || (hasUnknownCue && ageMs >= PLAYLIST_MISS_COOLDOWN_MS);
  }

  /** Refresh the playlist cache when shouldReadPlaylists says so. */
  private async refreshSuccessors(run: number, t: PvpTarget, layers: readonly PvpLayerDTO[]): Promise<void> {
    const unknown = this.successors !== null && hasUnknownCue(layers, this.successors);
    if (!PvpService.shouldReadPlaylists(this.successors !== null, Date.now() - this.playlistsReadAtMs, unknown)) {
      return;
    }

    // Stamped before the read so a failing endpoint retries on the cooldown, not every poll.
    this.playlistsReadAtMs = Date.now();
    const got = await this.loadSuccessors(t);
    // The target can change mid-read: neither the old machine's tree nor its failure belongs to the new one.
    if (!this.current(run)) return;
    if ("error" in got) {
      if (!this.playlistErrorLogged) {
        this.playlistErrorLogged = true;
        // Not `report`: the transport poll works, so the integration is not in error.
        console.warn(`[pvp] playlist tree unavailable (${scrubCause(got.error)}) — the next-cue line will stay blank`);
      }
      return;
    }
    this.playlistErrorLogged = false;
    this.successors = got.successors;
  }

  /**
   * The target an ACTION may use, or null. Checks `running` too: stop() clears it
   * but leaves `target`, and a disabled integration must not keep driving PVP.
   * test() does not come through here: it takes its target as arguments.
   */
  private get liveTarget(): PvpTarget | null {
    return this.running ? this.target : null;
  }

  /** Current layer state, straight from PVP. Throws on a transport failure — the
   *  caller decides what to tell the operator. */
  async readLayers(): Promise<PvpLayerDTO[]> {
    const t = this.liveTarget;
    if (!t) throw new Error("ProVideoPlayer is not connected — check it is switched on under Settings -> Integrations");
    return await this.fetchWorkspace(t);
  }

  /** One-shot reachability check for the Integrations "Test connection" button. */
  async test(
    host: string,
    port: number,
    https: boolean,
    token: string | null,
  ): Promise<{ ok: boolean; message?: string }> {
    const t = dialPvp(host, port, https, token);
    if (!t) return { ok: false, message: "Host and Port are required" };
    try {
      const layers = await this.fetchWorkspace(t);
      const withContent = layers.filter(hasContent).length;
      return {
        ok: true,
        message: `Connected to ProVideoPlayer at ${t.host}:${t.port} — ${layers.length} layers, ${withContent} with content`,
      };
    } catch (err) {
      const msg = errorMessage(err);
      // PVP's docs use `curl -k`, implying a self-signed cert Node's fetch rejects: say so, not "PVP is down".
      if (https && /certificate|self.signed|TLS|SSL/i.test(msg)) {
        return {
          ok: false,
          message: `${msg}. PVP's HTTPS mode normally uses a self-signed certificate, which this app will not accept. Turn "Use HTTPS Connection" off in PVP unless you have installed a certificate this machine trusts.`,
        };
      }
      return { ok: false, message: msg };
    }
  }

  protected async connect(): Promise<void> {
    const t = this.target;
    if (!this.running || !t) return;
    const run = this.run;
    // Stamped before the request so a slow poll cannot overwrite a later verify read.
    const startedAtMs = Date.now();
    try {
      const layers = await this.fetchWorkspace(t);
      // Host switched mid-read: configure() restarts (running clears and resets), so `running` alone misses it.
      if (!this.current(run)) return;
      // A fresh connect (first or recovery): a still already up counts its hold from now.
      if (!this.last.connected) {
        this.mediaSince = new Map();
        // And nothing is held on the strength of a reading from before the outage.
        this.forgetHolds();
      }
      this.reachable(`Connected to ProVideoPlayer at ${t.host}:${t.port}`);
      this.emitFresh(layers, startedAtMs);
      // inDemand, not hasSubscribers: a rule reading this channel is a watcher.
      this.scheduleIn(this.inDemand ? POLL_MS : IDLE_POLL_MS, run);

      // After both, deliberately not awaited: a hung playlist endpoint (4s timeout)
      // must not delay the layer snapshot or the next poll. Top of the chain, so the
      // catch logs on the tagged line.
      void this.refreshSuccessors(run, t, layers).catch((err: unknown) => {
        console.warn(`[pvp] playlist refresh failed (${scrubCause(errorMessage(err))}) — the next-cue line may be stale`);
      });
    } catch (err) {
      const msg = errorMessage(err);
      this.failAttempt(run, `${t.host}:${t.port} unreachable (${msg}) — backing off quietly`, `Can't reach ${t.host}:${t.port} — ${msg}`);
    }
  }

  /** PVP acknowledges a write before applying it, so verify with readback. */
  async command(path: string, body: unknown, verify: PvpVerify): Promise<{ ok: boolean; detail: string }> {
    const t = this.liveTarget;
    if (!t) {
      return { ok: false, detail: "ProVideoPlayer is not connected — check it is switched on under Settings -> Integrations" };
    }
    const run = this.run;

    try {
      await this.request(t, path, {
        method: "POST",
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      return { ok: false, detail: errorMessage(err) };
    }
    let lastReadError: string | null = null;
    // sawCleanRead distinguishes a write that did not take from a failed readback.
    let sawCleanRead = false;
    for (let i = 0; i < VERIFY_ATTEMPTS; i++) {
      await delay(VERIFY_INTERVAL_MS);
      const readAtMs = Date.now();
      let layers: PvpLayerDTO[];
      try {
        layers = await this.fetchWorkspace(t);
      } catch (err) {
        lastReadError = errorMessage(err);
        continue;
      }
      sawCleanRead = true;
      // Still checked after a stop or a host change, but published only for the run that sent it.
      if (this.current(run)) this.emitFresh(layers, readAtMs);
      if (verify.holds(layers)) return { ok: true, detail: verify.what };
    }

    if (lastReadError && !sawCleanRead) {
      return { ok: false, detail: `sent, but could not read the state back to confirm it: ${lastReadError}` };
    }
    const trailing = lastReadError ? ` (a later read also failed: ${lastReadError})` : "";
    return { ok: false, detail: `PVP answered 200 but ${verify.what} did not take effect${trailing}` };
  }

  /** Fold a read into the channel unless something newer got there; `readAtMs` is taken before the request. */
  private emitFresh(layers: PvpLayerDTO[], readAtMs: number): void {
    if (readAtMs < this.freshestReadAtMs) return;
    this.freshestReadAtMs = readAtMs;
    // Advanced from every read, including command()'s verify reads.
    this.mediaSince = updateMediaSince(layers, this.mediaSince, readAtMs);
    // Decorated here, not per call site: verify reads fold layers in too and must not blank the next-cue line.
    this.noteDuplicateNames(layers);
    this.frozen = updateFrozen(layers, this.frozen, readAtMs);
    const held = withHeld(layers, this.frozen, readAtMs, HOLD_AFTER_MS);
    this.noteHeld(held, this.rawOf.get(layers));
    const withCues = this.successors ? withNextCues(held, this.successors) : held;
    const decorated = withMediaSinceAt(withCues, this.mediaSince);
    this.emitIfChanged({
      connected: true,
      layers: decorated,
      sampledAt: new Date().toISOString(),
      imageDurationSec: this.imageDurationSec,
    });
  }

  /** Forget every clip's elapsed reading and which were held: both or neither,
   *  or a clip still held after an outage says it was let go and held again. */
  private forgetHolds(): void {
    this.frozen = new Map();
    this.heldLayers = new Set();
  }

  /**
   * Say when a clip is first held, with what PVP reported for it, and when it
   * stops. The values are PVP's own, unread: what a clip looks like when this
   * happens is not established, and this line is how it gets established.
   */
  private noteHeld(layers: readonly PvpLayerDTO[], raw: ReadonlyMap<string, RawTransport> | undefined): void {
    const now = new Set(layers.filter((l) => l.held).map((l) => l.uuid));
    for (const l of layers) {
      if (!l.held || this.heldLayers.has(l.uuid)) continue;
      const r = raw?.get(l.uuid);
      const f = this.frozen.get(l.uuid);
      const v = (x: unknown): string => scrub(JSON.stringify(x) ?? "absent", 40);
      console.log(
        `[pvp] layer "${scrub(l.name)}": ${scrub(l.mediaName ?? "its clip")} held, its elapsed time the same over ${f?.reads ?? 0} reads — ` +
          `PVP reports isPlaying ${v(r?.isPlaying)}, playbackRate ${v(r?.playbackRate)}, timeElapsed ${v(r?.timeElapsed)}, ` +
          `timeRemaining ${v(r?.timeRemaining)} (duration ${v(l.durationSec)}, their sum); displays hold its countdown there`,
      );
    }
    for (const uuid of this.heldLayers) {
      if (now.has(uuid)) continue;
      const l = layers.find((x) => x.uuid === uuid);
      console.log(`[pvp] layer "${scrub(l?.name ?? uuid)}" is no longer held`);
    }
    this.heldLayers = now;
  }

  /** Say when two or more layers share a name, and again when it changes: lookups by name pick none of them, so rules go silent without this line. */
  private noteDuplicateNames(layers: readonly PvpLayerDTO[]): void {
    const names = duplicatedPvpLayerNames(layers);
    // Compared case- and order-blind, as names are matched.
    const said = names.map(pvpLayerKey).sort().join("\n");
    if (said === this.loggedDuplicateNames) return;
    this.loggedDuplicateNames = said;
    if (names.length === 0) {
      console.log("[pvp] every layer name is unique again");
      return;
    }
    const list = names.map((n) => `"${scrub(n)}"`).join(", ");
    console.warn(
      `[pvp] more than one layer is called ${list}: cues, rules, switches and widgets that name it will not pick one until it is renamed`,
    );
  }

  static shouldEmit(prev: PvpStatusDTO, next: PvpStatusDTO, lastBroadcastAtMs: number, nowMs: number): boolean {
    if (prev.connected !== next.connected) return true;
    if (layerSignature(prev.layers) !== layerSignature(next.layers)) return true;
    if (driftedLayers(prev, next, DRIFT_TOLERANCE_SEC).length > 0) return true;
    return nowMs - lastBroadcastAtMs >= KEEPALIVE_MS;
  }

  /** The base comparison cannot compare a new layers array by identity. */
  protected override changed(prev: PvpStatusDTO, next: PvpStatusDTO): boolean {
    return PvpService.shouldEmit(prev, next, this.lastBroadcastAtMs, Date.now());
  }

  /** Stamp in emit so goOffline resets the keepalive too. */
  protected override emit(snapshot: PvpStatusDTO): void {
    this.lastBroadcastAtMs = Date.now();
    super.emit(snapshot);
  }
}

export const pvpService = new PvpService();
export { PvpService };
