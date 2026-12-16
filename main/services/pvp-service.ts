// Poll because PVP has no push endpoint. Gate cadence on inDemand so rules count as consumers.
// Override changed() because each poll creates a new layers array.

import { errorMessage } from "./errors.js";
import { hasUserinfo } from "./http-origin.js";
import { StatusIntegration } from "./integration-base.js";
import { pinToOrigin } from "./pinned-origin.js";
import { scrub, scrubCause } from "./scrub.js";
import {
  cueSuccessors, driftedLayers, hasUnknownCue, isPlaylistsResponse, isWorkspaceResponse,
  layerSignature, parseWorkspace, updateMediaSince, withMediaSinceAt, withNextCues,
} from "./pvp-parse.js";
import type { MediaSinceEntry } from "./pvp-parse.js";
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

/**
 * The origin the bearer token is allowed to reach, built from the configured host
 * and port. Throws when they do not make a bare origin: a host carrying a `/`,
 * `?`, `#`, `@` or `\` parses with a path, query, fragment or credentials, and a
 * request built on it would go somewhere the operator did not configure.
 */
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

class PvpService extends StatusIntegration<PvpStatusDTO> {
  private target: PvpTarget | null = null;
  private imageDurationSec: number = DEFAULT_IMAGE_DURATION_SEC;
  private lastBroadcastAtMs = 0;
  private mediaSince = new Map<string, MediaSinceEntry>();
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

  protected get configured(): boolean {
    return !!this.target;
  }

  configure(host: string, port: number, https: boolean, token: string | null, imageDurationSec: number): void {
    const h = host?.trim() || null;
    const p = port > 0 ? Math.floor(port) : null;
    this.target = h && p ? { host: h, port: p, https, token: token?.trim() || null } : null;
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
    // A (re)configure is a fresh start for "how long has this been up" — the
    // old map may be keyed against a workspace on a machine the operator just
    // switched away from.
    this.mediaSince = new Map();
    this.resetReport();
    this.restart();
  }

  override start(): void {
    if (this.running || !this.target) return;
    // The token is never logged, here or anywhere.
    console.log(`[pvp] polling ${plainOrigin(this.target)}`);
    super.start();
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
      // A 404 does NOT distinguish "wrong path" from "Network API disabled" —
      // PVP returns 404 for both, so the message says so rather than guessing.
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
    // A 200 is not enough. parseWorkspace answers [] both for a workspace with
    // no layers and for a response that was never a workspace, and treating the
    // second as the first is how "Connected — 0 layers" would be reported for
    // the API DOCUMENTATION port — the exact setup mistake this integration
    // warns about, confirmed as working by the one control meant to catch it.
    if (!isWorkspaceResponse(body)) {
      throw new Error(
        "answered, but the response was not a ProVideoPlayer workspace. Check the port is the Network API port from Preferences -> Network -> Network API, not the port PVP serves its API documentation on.",
      );
    }
    return parseWorkspace(body);
  }

  private async loadSuccessors(
    t: PvpTarget,
  ): Promise<{ successors: Map<string, string | null> } | { error: string }> {
    try {
      const res = await this.request(t, "/data/playlists");
      const body = await parseJsonResponse(res, "ProVideoPlayer's playlist tree");
      // The same trap the workspace read guards: PVP's documentation port
      // answers 200 with JSON, and an empty map cached from it would look like a
      // workspace that genuinely has no playlists.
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
  private async refreshSuccessors(t: PvpTarget, layers: readonly PvpLayerDTO[]): Promise<void> {
    const unknown = this.successors !== null && hasUnknownCue(layers, this.successors);
    if (!PvpService.shouldReadPlaylists(this.successors !== null, Date.now() - this.playlistsReadAtMs, unknown)) {
      return;
    }

    // Stamped BEFORE the read, so a failing endpoint is retried on the cooldown
    // rather than on every poll.
    this.playlistsReadAtMs = Date.now();
    const got = await this.loadSuccessors(t);
    if ("error" in got) {
      if (!this.playlistErrorLogged) {
        this.playlistErrorLogged = true;
        // Not `report`: the transport-state poll is working, so the integration
        // is not in error. What the operator sees is the "next cue" line absent,
        // which is what this line explains if they come looking.
        console.warn(`[pvp] playlist tree unavailable (${scrubCause(got.error)}) — the next-cue line will stay blank`);
      }
      return;
    }
    // The target can change while a read is in flight — an operator switching
    // PVP hosts in Settings — and a tree from the OLD machine cached against the
    // new one would name next cues from the wrong box for five minutes, with
    // nothing to say so. Two boxes running the same workspace file would never
    // trip the unknown-cue path that would otherwise recover it.
    if (!this.running || this.target !== t) return;
    this.playlistErrorLogged = false;
    this.successors = got.successors;
  }

  /**
   * The target an ACTION may use, or null.
   *
   * `running` as well as `target`, and the difference is a real bug rather than
   * belt and braces: switching the integration off calls stop(), which clears
   * `running` but leaves `target` set, because nothing re-runs configure(). A
   * check on `target` alone would let an armed rule go on driving PVP after the
   * operator had switched it off — a switch that appears to do something and
   * does not. RossTalk refuses a disabled target for the same reason.
   *
   * test() deliberately does NOT come through here: it takes its target as
   * arguments, because Test connection has to work before the switch is on.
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
    const t: PvpTarget = { host, port, https, token };
    try {
      const layers = await this.fetchWorkspace(t);
      const withContent = layers.filter(hasContent).length;
      return {
        ok: true,
        message: `Connected to ProVideoPlayer at ${host}:${port} — ${layers.length} layers, ${withContent} with content`,
      };
    } catch (err) {
      const msg = errorMessage(err);
      // PVP's own documentation uses `curl -k` throughout, which implies a
      // self-signed certificate, and Node's fetch will not accept one. Say that
      // rather than letting an operator read a TLS failure as "PVP is down".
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
    // Stamped before the request, so a slow poll cannot overwrite a verify read
    // that started later and finished sooner.
    const startedAtMs = Date.now();
    try {
      const layers = await this.fetchWorkspace(t);
      // `this.target !== t` as well as `running`, the same guard refreshSuccessors
      // carries and for the same reason: the operator can switch PVP hosts in
      // Settings while this read is in flight. configure() calls restart(), which
      // clears `running` and sets it straight back, so a check on `running` alone
      // never sees the change — and a workspace from the OLD machine would be
      // broadcast as the new one's, with nothing to say so.
      if (!this.running || this.target !== t) return;
      if (!this.last.connected) {
        this.resetBackoff();
        this.report("connected", `Connected to ProVideoPlayer at ${t.host}:${t.port}`);
        // A fresh connect, whether the first one or a recovery from an outage.
        // A still already up when we (re)connect counts its hold from now — see
        // the field's doc on `mediaSince`.
        this.mediaSince = new Map();
      }
      this.emitFresh(layers, startedAtMs);
      // inDemand, not hasSubscribers: a rule reading this channel is a watcher,
      // and an appliance with no browser attached is exactly where "nobody is
      // looking" is permanent.
      this.scheduleIn(this.inDemand ? POLL_MS : IDLE_POLL_MS);

      // AFTER both, and deliberately NOT awaited.
      //
      // This can issue a second request, to /data/playlists, and every request
      // here carries a 4-second timeout. Awaiting it between the workspace read
      // and the emit put that timeout in front of BOTH the layer snapshot and
      // the scheduling of the next poll: one hung playlist endpoint froze the
      // layer view — the part of this integration that has to be current within
      // a second — for four seconds at a time, forever, while the transport
      // state it was showing was arriving perfectly well.
      //
      // The cost is that a next-cue line first appears one poll (1s) later than
      // it used to, on the first read after a tree is loaded. emitFresh
      // decorates from the cache, so every frame after that carries it.
      //
      // The catch is the TOP of this chain — there is no caller to hand a
      // failure back to — so it says so on the tagged line an operator reads.
      // refreshSuccessors does not reject today; this is what keeps that from
      // becoming an unhandled rejection if it ever does.
      void this.refreshSuccessors(t, layers).catch((err: unknown) => {
        console.warn(`[pvp] playlist refresh failed (${scrubCause(errorMessage(err))}) — the next-cue line may be stale`);
      });
    } catch (err) {
      const msg = errorMessage(err);
      // The same guard on the failure side, where it matters most. A host change
      // makes the in-flight read against the OLD box fail — of course it does,
      // the operator moved on from it — and without this that failure was
      // reported as the NEW target's: an error naming a host nobody asked about,
      // every PVP object blanked by goOffline(), and the healthy poll timer the
      // restart had just scheduled replaced by a back-off. Nothing to report and
      // nothing to schedule: the new target's own poll is already running.
      if (!this.running || this.target !== t) return;
      this.noteOutage(`${t.host}:${t.port} unreachable (${msg}) — backing off quietly`);
      this.report("error", `Can't reach ${t.host}:${t.port} — ${msg}`);
      this.goOffline();
      this.scheduleReconnect();
    }
  }

  /** PVP acknowledges a write before applying it, so verify with readback. */
  async command(path: string, body: unknown, verify: PvpVerify): Promise<{ ok: boolean; detail: string }> {
    const t = this.liveTarget;
    if (!t) {
      return { ok: false, detail: "ProVideoPlayer is not connected — check it is switched on under Settings -> Integrations" };
    }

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
      this.emitFresh(layers, readAtMs);
      if (verify.holds(layers)) return { ok: true, detail: verify.what };
    }

    if (lastReadError && !sawCleanRead) {
      return { ok: false, detail: `sent, but could not read the state back to confirm it: ${lastReadError}` };
    }
    const trailing = lastReadError ? ` (a later read also failed: ${lastReadError})` : "";
    return { ok: false, detail: `PVP answered 200 but ${verify.what} did not take effect${trailing}` };
  }

  /**
   * Fold a read into the channel, unless something newer already got there.
   *
   * `readAtMs` is taken BEFORE the request goes out, so a response that overtook
   * a newer one is dropped rather than broadcast backwards.
   */
  private emitFresh(layers: PvpLayerDTO[], readAtMs: number): void {
    if (readAtMs < this.freshestReadAtMs) return;
    this.freshestReadAtMs = readAtMs;
    // Advanced from EVERY read that reaches here, including command()'s verify
    // reads — those are real observations of layer state too, and skipping them
    // would let a still that only ever shows up between polls, on a busy rule,
    // never get a `mediaSinceAt` at all.
    this.mediaSince = updateMediaSince(layers, this.mediaSince, readAtMs);
    // Decorated HERE, not at each call site: command()'s verify reads fold their
    // layers back into the channel too, and a frame from one of those without
    // next cues (or a media-since stamp) would blank the line for a beat every
    // time a rule fired.
    this.noteDuplicateNames(layers);
    const withCues = this.successors ? withNextCues(layers, this.successors) : layers;
    const decorated = withMediaSinceAt(withCues, this.mediaSince);
    this.emitIfChanged({
      connected: true,
      layers: decorated,
      sampledAt: new Date().toISOString(),
      imageDurationSec: this.imageDurationSec,
    });
  }

  /**
   * Say when two or more layers share a name, and again when that changes.
   *
   * Nothing that takes a layer by name picks one of them (see findPvpLayer): a
   * cue naming it fails, a rule conditioned on it stops holding, a switch reads
   * unknown and a widget pinned to it shows neither. The cue's failure is
   * logged where it happens; the quiet ones are not, so this line is what an
   * operator finds when a rule went silent or a widget went blank.
   */
  private noteDuplicateNames(layers: readonly PvpLayerDTO[]): void {
    const names = duplicatedPvpLayerNames(layers);
    // Compared case- and order-blind, as the names are matched: PVP listing the
    // same two layers the other way round is not news.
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
