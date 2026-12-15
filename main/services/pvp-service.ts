// pvp-service.ts — polls ProVideoPlayer's Network API and broadcasts one
// snapshot of every layer on "pvp:status".
//
// PVP exposes no WebSocket, no SSE and no subscribe endpoint — the word does not
// appear anywhere in its API reference — so this polls, which puts it in the same
// family as reaper-service.ts and makes that file the model for the lifecycle.
//
// One request answers everything: GET /transportState/workspace returns every
// layer in ~11.5 KB. There is also /transportState/layer/{id}, but it costs one
// request per layer AND the vendor's own example for it omits playingMedia — the
// single field that says whether a layer holds anything.
//
// TWO THINGS HERE ARE DELIBERATE AND EASY TO UNDO BY ACCIDENT:
//
//   1. changed() is OVERRIDDEN. The base compares DTO keys with `!==`, and
//      `layers` is a fresh array every poll, so the base implementation would
//      broadcast at the poll rate forever. See shouldEmit below.
//   2. The cadence gates on inDemand, not hasSubscribers. This channel carries
//      automation triggers, and the engine is not a browser — gating on browser
//      subscribers is what silently disabled every SPL rule on an unattended box.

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

/** Active cadence. Governs how fast a cue change reaches a rule, not how smooth
 *  the progress bar is — the bar is interpolated on the client. A 20-second loop
 *  needs 2 s at most; 1 s is chosen so an automation edge is not up to two
 *  seconds late, and 11.5 KB/s on a wired LAN is the same order as REAPER's. */
const POLL_MS = 1000;
/** Nothing is watching and no rule reads the channel. Keeps the badge warm. */
const IDLE_POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 4000;

/** Re-push at least this often even when nothing changed, so a client's anchor
 *  and its clock-skew estimate cannot drift and a just-connected display stays
 *  fresh. The same value, for the same reason, as live-poller's keepalive. */
const KEEPALIVE_MS = 15_000;

/** How far the progress clock may wander from its last anchor before a fresh one
 *  is sent. One second: below the eye's tolerance on a wall, and comfortably
 *  above the jitter of a 1 Hz poll against a video engine's own clock. */
const DRIFT_TOLERANCE_SEC = 1;

/** A verify read is retried rather than slept on once, because nothing has
 *  measured PVP's apply latency — only that there IS one, which is what made the
 *  research's first pass read four working trigger forms as no-ops. Bounded at
 *  4 x 150 ms. */
const VERIFY_ATTEMPTS = 4;
const VERIFY_INTERVAL_MS = 150;

/**
 * How long a cached playlist tree is trusted.
 *
 * The tree is a SECOND request (~4.8 KB for 26 cues) and it exists only to name
 * the entry after the current cue. Playlists are built before a service and
 * barely touched during one, so re-reading it every poll would add 100% to this
 * integration's traffic to decorate one line. Five minutes is a compromise
 * nobody notices: an operator who adds a playlist mid-service sees the "next"
 * line appear within five minutes, or immediately if a cue from it is fired —
 * see the miss path below.
 */
const PLAYLIST_TTL_MS = 5 * 60_000;

/**
 * The floor under a refetch triggered by a cue the cache cannot explain.
 *
 * A cue uuid that is in no playlist is a legitimate state — PVP can play an item
 * that has since been deleted from the tree — so a bare "refetch on miss" would
 * refetch on every single poll for as long as that cue stayed up. This bounds it
 * to twice a minute.
 */
const PLAYLIST_MISS_COOLDOWN_MS = 30_000;

/** What a real PVP install ships with under Preferences -> Import -> Image
 *  Duration, and the fallback for a value outside the range below. */
const DEFAULT_IMAGE_DURATION_SEC = 20;
/** The range an operator's own Import setting can plausibly be. Outside it is
 *  not "a fast slideshow", it is a fat-fingered field, and trusting it would
 *  hand a widget a countdown from 0 seconds or one that never finishes. */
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
  /**
   * Per-layer uuid -> the media currently on it and when it was first seen.
   *
   * Reset to empty on every (re)configure and on every fresh connect, never
   * carried across an outage: a still already up when the app (re)connects
   * counts its hold from the connection, because there is no honest way to know
   * how long it had already been up before this process was watching.
   */
  private mediaSince = new Map<string, MediaSinceEntry>();
  /**
   * When the freshest read that has reached the channel was STARTED.
   *
   * The poll is serial with itself, but command()'s verify reads run beside it,
   * and two requests to the same box can come back out of order. Without this a
   * poll begun before a trigger could resolve after the verify read and
   * broadcast the OLD workspace over the new one — which the automation engine,
   * comparing consecutive frames, would read as a layer clearing and then the
   * same cue starting a second time. One command, one phantom "layer cleared"
   * and one duplicated "cue started".
   */
  private freshestReadAtMs = 0;

  /**
   * Cue uuid -> the name of the entry after it, from the last good playlist read.
   *
   * `null` is "never loaded", which is different from an empty map (a workspace
   * with no playlists): an empty map is an answer and should not be refetched
   * every poll.
   */
  private successors: Map<string, string | null> | null = null;
  private playlistsReadAtMs = 0;
  /** So an unreachable playlist endpoint is reported once per outage rather than
   *  once a second. Cleared on the next good read. */
  private playlistErrorLogged = false;
  /** The duplicated layer names last logged, so a workspace that keeps two
   *  layers of one name is said once, not on every poll. */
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

  /**
   * One request to PVP.
   *
   * AbortSignal.timeout rather than a hand-rolled controller: the timer cannot be
   * leaked because there is no timer to forget. Every other fetch here does the
   * same.
   */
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

  /** The one read this integration makes. Exposed through readLayers() so an
   *  action can verify itself against exactly the same fold the poll uses. */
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

  /**
   * The playlist tree, folded into a cue -> next-cue-name map.
   *
   * Returns the failure rather than swallowing it: the caller decides what a
   * missing tree means, which here is "draw no next line" and not "PVP is down".
   * A catch that only logged would be the swallowed failure CLAUDE.md forbids.
   */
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

  /**
   * Should the playlist tree be read again?
   *
   * PURE and static, like `shouldEmit`, so the cadence is testable without a
   * socket — and for the same reason: this is the half of the integration that
   * can loop.
   *
   * EVERY reason to read is behind a clock, including "we have never read one".
   * A first version wrote `hasCache === false || ageMs >= TTL`, which
   * short-circuited the clock in exactly the case that needs it most: a PVP
   * whose playlist endpoint does not answer never gets a cache, so the
   * never-loaded branch fired on every single poll, for ever, issuing a second
   * doomed request a second — and an endpoint that HANGS rather than refusing
   * adds the 4s request timeout to every poll cycle, silently stretching the
   * 1 Hz cadence that automation triggers ride on.
   *
   * `hasUnknownCue` is the one reason that is not about age: a playlist created
   * since the last read gives a live layer a cue uuid the cache has never seen,
   * and waiting out the TTL would leave the "next" line blank for five minutes
   * on the playlist somebody just built. It is still floored by the cooldown,
   * because a cue that is in NO playlist — PVP can play an item since deleted
   * from the tree — would otherwise refetch on every poll for as long as it
   * stayed up.
   */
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

  /**
   * Post a command, then PROVE it happened.
   *
   * PVP answers every POST with HTTP 200 and an empty body whether or not
   * anything happened — no echo of the applied value, no confirmation, nothing
   * to read — and it applies the change a BEAT after the 200. So neither the
   * response nor an immediate re-read is evidence, and an action that reported
   * success on a 200 would be a rule that appears to run, logs a success, and
   * never touches a screen.
   *
   * Never throws. Every outcome — including "the write may have landed but we
   * could not confirm it" — comes back as a result the caller reports to the
   * operator. A catch here that only logged would be the swallowed failure this
   * whole method exists to prevent.
   */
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
    // Re-read rather than sleep once. Nothing has measured PVP's apply latency,
    // and a single guessed sleep would make "no effect" and "read too early"
    // indistinguishable — which is exactly how the research's first pass
    // concluded four working trigger forms were no-ops.
    let lastReadError: string | null = null;
    // Tracked SEPARATELY from the last error, because they answer different
    // questions. If three reads came back clean showing no change and the fourth
    // timed out, we KNOW the write did not land — reporting "could not read the
    // state back" would hand the operator the softer message and point them away
    // from the conclusion three clean reads had already established.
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
      // The read is free state — fold it back into the channel so a command does
      // not leave every display a poll behind.
      this.emitFresh(layers, readAtMs);
      if (verify.holds(layers)) return { ok: true, detail: verify.what };
    }

    if (lastReadError && !sawCleanRead) {
      // Nothing was ever read back. The write may well have landed; we cannot
      // say, and saying "sent" when we cannot see the result is the failure this
      // path exists to prevent.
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

  /**
   * PURE, and separated from emitIfChanged so it can be tested without a socket.
   *
   * Three reasons to send a frame, and `nowMs - lastBroadcastAtMs` is the third.
   * `layerSignature` deliberately omits every time-varying field, so ordinary
   * playback produces NO frame at all between cue changes.
   */
  static shouldEmit(prev: PvpStatusDTO, next: PvpStatusDTO, lastBroadcastAtMs: number, nowMs: number): boolean {
    if (prev.connected !== next.connected) return true;
    if (layerSignature(prev.layers) !== layerSignature(next.layers)) return true;
    if (driftedLayers(prev, next, DRIFT_TOLERANCE_SEC).length > 0) return true;
    return nowMs - lastBroadcastAtMs >= KEEPALIVE_MS;
  }

  /**
   * Overrides the base's shallow compare, which cannot be used here at all: it
   * compares DTO keys with `!==`, and `layers` is a fresh array every poll, so
   * the base implementation broadcasts at the poll rate no matter what changed.
   *
   * Deleting this override is the single most expensive mistake available in
   * this file. It is guarded by "the emitIfChanged override decides what reaches
   * the wire" in pvp-service.test.ts, which drives emitIfChanged — and so this
   * predicate — and counts frames arriving at the broadcaster, not the static
   * shouldEmit helper, which an earlier version of that suite tested instead and
   * which left this line deletable with the whole suite green. On the live
   * device the difference is 2 frames per 30s against 20.
   */
  protected override changed(prev: PvpStatusDTO, next: PvpStatusDTO): boolean {
    return PvpService.shouldEmit(prev, next, this.lastBroadcastAtMs, Date.now());
  }

  /** Stamped here rather than in emitIfChanged so goOffline() — which calls
   *  emit() directly — also resets the keepalive clock. */
  protected override emit(snapshot: PvpStatusDTO): void {
    this.lastBroadcastAtMs = Date.now();
    super.emit(snapshot);
  }
}

export const pvpService = new PvpService();
export { PvpService };
