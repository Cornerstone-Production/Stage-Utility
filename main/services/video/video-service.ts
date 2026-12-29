// main/services/video/video-service.ts — feeds, their status and the relay.
//
// The one owner of `video:state`. Every change goes through here and ends in
// publish(), so the page, every widget and the hello burst see one snapshot.

import { createHmac, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";

import { withoutDataDir } from "../app-paths.js";
import { addSubscriptionListener, broadcast, channelInDemand, channelNamedByClient } from "../broadcaster.js";
import { errorMessage } from "../errors.js";
import { fileExists } from "../file-exists.js";
import { plural } from "../plural.js";
import { isRecord } from "../../types/is-record.js";
import { getLanIp } from "../lan-ip.js";
import { relayArchivePresent, relayBinaryPresent } from "./acquire.js";
import { OutageLog } from "../repeat-log.js";
import { scrub, scrubCause } from "../scrub.js";
import { secretsStore } from "../secrets.js";
import { serverPort } from "../server-port.js";
import { stageController } from "../stage-controller.js";
import { armTimeout, cleared } from "../timers.js";
import { walkLayoutObjects } from "../layout-walk.js";
import { viewsStore } from "../views-store.js";
import { audioFieldsOf, resolveAudioFields } from "./audio-input.js";
import { classifyAudio, listenPathName, planAudio, resolveAudio, type ConverterWhy, type ListenCapability } from "./audio-listen.js";
import { systemFfmpegFinder, type FfmpegFinder } from "./ffmpeg-system.js";
import { AudioMemory } from "./audio-memory.js";
import { embedSrc } from "./embed.js";
import { FEED_ID_PATTERN, feedIdFor, feedOwnerOf, feedSecretSlot, isReservedFeedId, isSubstreamPath, substreamPathName } from "./feed-id.js";
import { generatePushPassword, secretChange, type SecretChange } from "./feed-secrets.js";
import { feedState, type BFramesMark } from "./feed-state.js";
import { MAX_FEEDS, OFFERED_KINDS, externalProtocol, feedUrlOf, parseFeedInput, pullCredentialTarget } from "./feed-input.js";
import { credentialTargetMoved, describeTarget, type CredentialTarget } from "../credential-target.js";
import {
  assertVideoBundle,
  buildPreview,
  buildVideoBundle,
  parseFeedIds,
  planImport,
  samePorts,
  type FeedPlan,
} from "./feed-transfer.js";
import { loadFeedsFile, videoFeedsStore } from "./feed-store.js";
import { EpisodeLog } from "./episode-log.js";
import { LAGGING_ADVICE, pairKey, PlaybackHealth } from "./playback-health.js";
import { parsePorts } from "./ports.js";
import { probeFeed, type ProbeResult } from "./probe.js";
import { InFlight } from "./in-flight.js";
import { ProbeScheduler } from "./probe-scheduler.js";
import { PULL_START_TIMEOUT_MS, pullSource } from "./reconcile-plan.js";
import { urlWithoutCredentials } from "./redact-url.js";
import { RelayLogWatcher, type RelayLogEvent } from "./relay-log.js";
import { RelayReconcileError, type RelayFeed, type RelayPath, type VideoRelay } from "./relay.js";
import { flushSeen, forgetSeen, lastSeenAt, loadSeen, noteSeen } from "./seen-store.js";
import type { SupervisorStatus } from "./supervisor.js";
import {
  DEFAULT_VIDEO_PORTS,
  PUSH_PROTOCOL_LABEL,
  relayPlayback,
  type FeedAudioStatus,
  type FeedPlay,
  type FeedState,
  type FeedStatus,
  type KickResult,
  type PushProtocol,
  type RelayStatus,
  type ScreenVideoHealth,
  type ImportChoice,
  type ImportPreview,
  type ImportReport,
  type VideoFeed,
  type VideoFeedsBundle,
  type VideoFeedsFile,
  type VideoFeedView,
  type VideoProbeState,
  type VideoPlaybackReport,
  type VideoPorts,
  type VideoSource,
  type VideoSourceKind,
  type VideoState,
} from "../../types/video.js";

type Result = { ok: true; feed: VideoFeedView } | { ok: false; error: string };

/** The refusal for an add or an import that would pass MAX_FEEDS. */
function tooManyFeeds(adding: number): string {
  return `This server keeps at most ${MAX_FEEDS} feeds; adding ${adding} would pass that. Remove some first.`;
}

/** Undoes a failed write, then rethrows the write's own error. An undo that
 *  fails too goes to `undoFailed` (the caller's log line), never thrown in its place. */
async function undoThenRethrow(err: unknown, undo: () => Promise<unknown>, undoFailed: (why: string) => void): Promise<never> {
  try {
    await undo();
  } catch (undoErr) {
    undoFailed(errorMessage(undoErr));
  }
  throw err;
}

/** newPushPassword()'s own rotation-summary line, per KickResult — never
 *  the password either side of it. */
const KICK_LOG_TEXT: Record<KickResult, string> = {
  dropped: "dropped the current publisher",
  none: "nothing was publishing",
  failed: "could not drop the current publisher",
};

/** How MediaMTX words a converter that never started: "fork/exec ...: no such file or directory". */
const LAUNCH_ERROR = /fork\/exec|no such file|not found|permission denied|exec format/i;
const FFMPEG_RECHECK_MS = 60_000;

/** Whether the relay was started listening for RTSP (what `-listen` paths need),
 *  and when it was not, why: set only when an RTSP port busy with another program
 *  is the reason, so the feeds can say so. Without a reason, ffmpeg's own status
 *  is the one to report. */
export type RelayRtsp = { on: true } | { on: false; why: string | null };
export const RTSP_OFF: RelayRtsp = { on: false, why: null };

/** A feed's audio as one reconcile settled it, for reportAudio. */
interface SettledAudio {
  /** sourceCodecKey of the feed this was settled for. */
  key: string;
  name: string;
  status: FeedAudioStatus;
  why?: ConverterWhy;
}

const CHANGED_SINCE_REVIEW = "Changed on this server since the review. Review the file again.";

/** Keys the review fingerprints below. Per process, so a fingerprint means
 *  nothing after a restart: a review that spans one reads as changed (safe). */
const REVIEW_KEY = randomBytes(32);

/**
 * What the operator reviewed of one local feed: name, source, audio settings
 * and how many times its secret was written, or "" when there was none. The
 * preview hands it out, the import hands it back, and a moved-on feed is not
 * written. The password is never hashed, only its revision.
 */
function reviewFingerprint(feed: VideoFeed | undefined, secretRevision: number): string {
  if (!feed) return "";
  return createHmac("sha256", REVIEW_KEY)
    .update(JSON.stringify({ name: feed.name, source: feed.source, ...audioFieldsOf(feed), secretRevision }))
    .digest("hex")
    .slice(0, 32);
}
const FINGERPRINT_FORMAT = /^(?:[0-9a-f]{32})?$/;

/** The same feed, by what the import compares: name, source and audio settings, or both absent. */
function sameFeed(a: VideoFeed | undefined, b: VideoFeed | undefined): boolean {
  if (!a || !b) return !a && !b;
  return isDeepStrictEqual({ name: a.name, source: a.source, ...audioFieldsOf(a) }, { name: b.name, source: b.source, ...audioFieldsOf(b) });
}

/** Where a feed's picture comes from, as far as what the service remembers
 *  about it goes: its kind and its address. A pull login, a push protocol or
 *  a name is not part of it, so editing one leaves a feed's history alone. */
function sourceMoved(a: VideoSource, b: VideoSource): boolean {
  if (a.kind !== b.kind) return true;
  if ((a.kind === "pull" || a.kind === "external") && (b.kind === "pull" || b.kind === "external")) return a.url !== b.url;
  if (a.kind === "embed" && b.kind === "embed") return a.player !== b.player || a.ref !== b.ref;
  if (a.kind === "resi" && b.kind === "resi") return a.device !== b.device || a.id !== b.id;
  return false;
}

/** How often relay.status() is polled while something watches `video:state`. */
export const STATUS_POLL_MS = 3000;
/** How long after the last WHEP/HLS request a pull feed whose dial went
 *  unanswered reads "offline" rather than "standby" (feed-state.ts). Counted
 *  from PULL_START_TIMEOUT_MS, else the session whose request started the dial
 *  is torn down mid-dial. */
export const RECENT_REQUEST_MS = PULL_START_TIMEOUT_MS + 15_000;
/** How long a pending B-frames mark waits for a ready poll before it is
 *  forgotten, else it binds to an unrelated later session. */
export const PENDING_MARK_TTL_MS = 30_000;
/** How long after the supervisor reports "running" a failed poll is not news:
 *  it says "running" at spawn, before MediaMTX has opened its API. */
export const RELAY_BOOT_GRACE_MS = 10_000;
/** relayTarget()'s two 503 refusals, answered by the proxy as they are. */
const RELAY_NOT_RUNNING = "The video relay is not running";
const RELAY_NOT_GIVEN_FEED = "The video relay has not been given this feed yet";

/**
 * The slice of RelaySupervisor the service needs: an EventEmitter for its
 * "line" and "status" events, plus its own status()/version(). A real
 * RelaySupervisor (supervisor.ts) satisfies this structurally with no cast;
 * a test hands in a bare EventEmitter with the two methods added.
 */
export interface RelaySupervisorLike extends EventEmitter {
  status(): SupervisorStatus;
  version(): string | null;
  on(event: "line", listener: (text: string) => void): this;
  on(event: "status", listener: (status: SupervisorStatus) => void): this;
  off(event: "line", listener: (text: string) => void): this;
  off(event: "status", listener: (status: SupervisorStatus) => void): this;
}

/**
 * The status poll's timer, injected — the same seam cue-live.ts's
 * `cueLiveDeps` uses, for the same reason: node:test's mock.timers does not
 * drive an unref'd interval predictably, and what a test needs to assert is
 * the callback and the interval themselves, which this lets it capture
 * directly instead of waiting STATUS_POLL_MS for real.
 */
export const videoPollDeps: {
  inDemand: () => boolean;
  setInterval: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearInterval: (t: NodeJS.Timeout) => void;
} = {
  inDemand: () => channelInDemand("video:state"),
  setInterval: (fn, ms) => {
    const t = setInterval(fn, ms);
    // A status poll must never be what keeps the process alive.
    t.unref();
    return t;
  },
  clearInterval: (t) => clearInterval(t),
};

/**
 * The probe scheduler's seams: demand, its timer and the probe itself,
 * injected for the same reason videoPollDeps is — a test captures the interval
 * and drives a fake camera instead of waiting PROBE_INTERVAL_MS for real.
 */
export const videoProbeDeps: {
  inDemand: () => boolean;
  setInterval: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearInterval: (t: NodeJS.Timeout) => void;
  probe: typeof probeFeed;
} = {
  inDemand: () => channelNamedByClient("video:probe"),
  setInterval: (fn, ms) => {
    const t = setInterval(fn, ms);
    // A camera check must never be what keeps the process alive.
    t.unref();
    return t;
  },
  clearInterval: (t) => clearInterval(t),
  probe: probeFeed,
};

/** The first half of each feed's source line, per kind. */
const SOURCE_LINE_KIND: Record<VideoSourceKind, string> = {
  pull: "Pulled from a device",
  push: "The device pushes",
  embed: "YouTube or Resi",
  external: "Other address",
  resi: "Resi stream",
};

/** `current.feeds`, defensively — the same reasoning loadFeedsFile applies to a
 *  disk read: a file written by an older build, or hand-restored, may carry no
 *  `feeds` array at all. */
const feedsOf = (current: VideoFeedsFile): VideoFeed[] => (Array.isArray(current.feeds) ? current.feeds : []);

/** A feed's relay paths, each as a feed: itself, then a pull feed's 720p address
 *  under its own path and name. What the relay dials, checks and reports on is one
 *  path at a time, so everything keyed by path runs over these. */
function pathFeedsOf(feed: VideoFeed): VideoFeed[] {
  const s = feed.source;
  if (s.kind !== "pull" || !s.substreamUrl) return [feed];
  return [feed, { id: substreamPathName(feed.id), name: `${feed.name} at 720p`, source: { kind: "pull", url: s.substreamUrl, username: s.username } }];
}

/**
 * The object updateFeed re-validates a PATCH against: `existing`'s name and
 * source, each replaced by whatever the body supplies, PLUS the body's
 * `password` carried through untouched — built inline as `{ name, source }`
 * it silently dropped a pull feed's new password. Guarded through the real
 * route in video-routes.test.ts.
 */
function mergedFeedPatch(
  existing: VideoFeed,
  body: unknown,
): { name: unknown; source: unknown; password: unknown; audioConversion: unknown; audioSourceUrl: unknown } {
  const obj = (isRecord(body) ? body : {});
  return {
    // Present means supplied, whatever its type: a name that is not text
    // must be refused by the name rule, not quietly replaced by the old one.
    name: "name" in obj ? obj.name : existing.name,
    source: obj.source !== undefined ? obj.source : existing.source,
    password: obj.password,
    // Left out of the body means unchanged; "" clears the address.
    audioConversion: obj.audioConversion !== undefined ? obj.audioConversion : existing.audioConversion,
    audioSourceUrl: obj.audioSourceUrl !== undefined ? obj.audioSourceUrl : existing.audioSourceUrl,
  };
}

/** What ffmpeg prints when it opened the input and cannot write it to the relay
 *  as it is (raw ADTS AAC: "Could not write header (incorrect codec parameters
 *  ?)"), as opposed to an input it could not open or a relay that did not answer (the same
 *  "Could not write header" line, ending "Connection refused"). */
const COPY_CANNOT_WORK = /Could not write header[^\n]*Invalid data found|incorrect codec parameters \?\): Invalid data|not currently supported in container|Could not find tag for codec/i;

/** The audio settings a remembered source codec belongs to: a changed address or
 *  conversion no longer matches it. */
function sourceCodecKey(feed: VideoFeed): string {
  const { audioConversion, audioSourceUrl } = resolveAudioFields(feed);
  return `${audioConversion}\n${audioSourceUrl ?? ""}`;
}

/** What is known of one relay process. Replaced whole, never reset field by
 *  field, on every supervisor status change and every detach (newRelayProcess()):
 *  a fact added here is forgotten with the rest. */
class RelayProcessMemory {
  /** Set by reportPollFailure() (only for a failure pollFailureIsNews() lets
   *  through); cleared by reportPollSuccess(). Overrides the supervisor's
   *  "running": a hung process is running and not answering. */
  notAnswering = false;
  /** Whether a poll has succeeded since the supervisor last became "running".
   *  Until then a missing path reads standby, not offline. */
  polledSinceRunning = false;
  /** Whether this process's API has answered anything yet, a poll or a reconcile. */
  answered = false;
  /** Feed ids this process was handed by a successful reconcile. A fresh process
   *  has no paths and answers WHEP 400, which a screen reads as the encoder being
   *  refused, so relayTarget() 503s any feed not here. */
  reconciledFeedIds = new Set<string>();
  /** The `<id>-listen` paths the last reconcile named as failed: the feed keeps
   *  its picture, and only that path's WHEP is refused until a retry sets it up. */
  failedListenPaths = new Set<string>();
  /** Epoch ms a WHEP/HLS request last named a feed (markRequested()). */
  readonly requestedAt = new Map<string, number>();
  /** Epoch ms of the first request not answered with a ready path; deleted when
   *  a poll sees it ready. Tells a failed dial from a session that ended. */
  readonly unansweredSince = new Map<string, number>();

  forgetFeed(id: string): void {
    this.requestedAt.delete(id);
    this.unansweredSince.delete(id);
  }
}

/** What is known of one attached relay, on top of its processes'. Replaced whole
 *  by detachInternal(), which forgets sparseOutage beside it: a B-frames mark
 *  outlives a crash and respawn of the same relay, never a detach. */
class AttachmentMemory {
  /** Whether the connection row has been told this attachment's version. */
  versionAnnounced = false;
  readonly bframesMarks = new Map<string, BFramesMark>();
  /** Feeds whose B-frames close was logged before their path was ready, and
   *  when each first went pending (see PENDING_MARK_TTL_MS): resolved by the
   *  next ready poll in settleFeeds(). */
  readonly pendingBFrames = new Map<string, number>();
  /** The readyTime a mark was last announced at, per feed, so one open session
   *  logs once. */
  readonly bframesAnnouncedAt = new Map<string, string | null>();

  forgetFeed(id: string): void {
    this.bframesMarks.delete(id);
    this.pendingBFrames.delete(id);
    this.bframesAnnouncedAt.delete(id);
  }
}

class VideoService {
  private rev = 0;

  /**
   * The last snapshot computed by init() or publish(). writeHelloBurst is
   * SYNCHRONOUS (see event-stream.ts) and so cannot await state() the way every
   * other caller does; this is what it reads instead. Before init() has run —
   * there is no server yet to hydrate — it is the state a build with no relay
   * always starts at.
   */
  private snapshot: VideoState = {
    rev: 0,
    relay: { state: "off" },
    kinds: [...this.allowedKinds()],
    ports: DEFAULT_VIDEO_PORTS,
    binaryPresent: false,
    archivePresent: false,
    feeds: [],
    screens: [],
  };

  /** Every screen's rolling playback window — see playback-health.ts. */
  private readonly playbackHealth = new PlaybackHealth();
  /** What `state()` reports as `screens`: written only by recording and the
   *  expiry timer, never from a fresh snapshot() in state(). snapshot()'s
   *  numbers move on every heartbeat and would turn each status poll into a
   *  video:state broadcast. */
  private cachedScreens: ScreenVideoHealth[] = [];
  /** One timer, re-armed to the earliest expiry after every record() and every
   *  fire; unset with nothing held. */
  private screenExpiryTimer: NodeJS.Timeout | null = null;
  /** What the struggling and lagging lines last announced, per pair (keyed by
   *  pairKey()), read and written only in logPlaybackFlips() and pruned there
   *  and by removeFeed(). See EpisodeLog. */
  private readonly struggleLog = new EpisodeLog();
  private readonly lagLog = new EpisodeLog();

  // ── The relay, attached when video is switched on ───────────────────────
  private relay: VideoRelay | null = null;
  private supervisor: RelaySupervisorLike | null = null;
  /** Progress or failure before any supervisor exists (download, busy port,
   *  config write). Cleared when a supervisor takes over. */
  private preAttachStatus: RelayStatus | null = null;
  /** relay-lifecycle.ts's own hooks — see setFeedsChangedListener's comment
   *  for why a feed CRUD needs one beyond reconcileRelay(), and setPorts()
   *  for the ports one. */
  private feedsChangedListener: (() => void) | null = null;
  private portsChangedListener: (() => void) | null = null;
  private listenCapabilityListener: (() => void) | null = null;
  /** Told the fresh RelayStatus on every publish() whose relay status changed:
   *  the one place the connection row is driven from, so a transition found by
   *  our own poll reaches it like a supervisor event. */
  private relayStatusListener: ((relay: RelayStatus) => void) | null = null;
  /** The RelayStatus last sent to relayStatusListener, as JSON (null before the
   *  first, or after a replace): a publish that changes only `screens` or a
   *  feed must not wake the connection row. */
  private lastRelaySent: string | null = null;
  /** relay-lifecycle.ts's readiness poll, told of each status change after
   *  handleStatusChange() forgot the old process. The service must be the
   *  supervisor's only "status" listener: a second one running first could
   *  start a reconcile on the old generation. */
  private relayProcessListener: ((status: SupervisorStatus) => void) | null = null;
  /** The ports the current relay process was started with, pinned at
   *  attachRelay(): a ports save leaves the relay on its old ports until
   *  restart, and relayStatus() must not point the proxy at ones nothing
   *  listens on yet. */
  private attachedPorts: VideoPorts | null = null;
  /** How the current relay process was started as to RTSP, the listener the
   *  `-listen` paths need (audio-listen.ts). Pinned at attachRelay() like the
   *  ports: it is a fact about the process. */
  private attachedRtsp: RelayRtsp = RTSP_OFF;
  /** What is remembered about each relay feed's audio; see AudioMemory. */
  private readonly audio = new AudioMemory();
  /** Feed ids already reported as reserved, so the log says it once. */
  private readonly reservedIdLogged = new Set<string>();
  /** ffmpeg as the server finds it. The one seam: a test hands in its own. */
  private ffmpegFinder: FfmpegFinder = systemFfmpegFinder;
  /** When the finder was last reset because a converter could not launch, so a
   *  broken ffmpeg is looked for again at most once a minute, not every restart. */
  private lastLaunchRecheckAt = 0;
  private lineListener: ((text: string) => void) | null = null;
  /** The one supervisor-lifecycle listener, so a "not answering" verdict
   *  earned against a dead process cannot survive into its replacement. */
  private statusListener: ((status: SupervisorStatus) => void) | null = null;
  /** Parses the supervisor's raw lines into B-frames marks (supervisor.ts keeps
   *  its own copy for exit reasons). */
  private readonly logWatcher = new RelayLogWatcher();
  /** Bumped on every attach, detach and supervisor status change: a poll
   *  captures it and checks again once relay.status() settles, so an answer
   *  about a process we no longer have changes nothing (this also covers a
   *  respawn on the same relay object). */
  private relayGeneration = 0;
  /** Generation of the poll in flight. Per generation so a stale poll finishing
   *  late cannot block a new relay's first read, or clear its guard. */
  private pollingGeneration: number | null = null;
  /** Every poll past its guards and not yet finished, so whenPollsIdle() can
   *  await the real thing. A stale generation's poll can still be running
   *  beside a newer one's. */
  private readonly polls = new InFlight();
  private relayProcess = new RelayProcessMemory();
  private attachment = new AttachmentMemory();

  // ── The last poll's answer, and what is derived from it ─────────────────
  private lastPaths = new Map<string, RelayPath>();
  /** The current process's requests; the playback-proxy route tests read it by this name. */
  private get requestedAt(): Map<string, number> {
    return this.relayProcess.requestedAt;
  }
  /** The last FeedState logged for each feed, so "is live"/"is delayed"/
   *  "went offline" fire on the transition only. */
  private readonly lastLoggedState = new Map<string, FeedState | null>();
  /** One shared log, two streak keys: "relay-status" for the relay not
   *  answering a poll, "seen-store" for the seen store failing to write —
   *  different facts, each its own outage rather than one per poll. */
  private readonly pollOutage = new OutageLog();
  /** One run per pull feed whose device did not answer the relay's dial —
   *  keyed by feed id, so a screen retrying through the run writes one line,
   *  not one per attempt. */
  private readonly dialOutage = new OutageLog();
  /** The playback proxy's relay failures, keyed by feed id — see
   *  video-proxy-routes.ts. Held here rather than there so removeFeed() can
   *  drop a deleted feed's run beside dialOutage's. */
  readonly proxyOutage = new OutageLog();
  /** A probe round that could not run at all (the feed list would not load). */
  private readonly probeRoundOutage = new OutageLog();
  /** Whether the Video feeds switch is on — told by integration-manager. */
  private videoEnabled = false;
  /** Asks each pulled camera to describe its stream while the Video feeds
   *  page is open, and says so on `video:probe`. See probe-scheduler.ts. */
  private readonly probes = new ProbeScheduler({
    inDemand: () => videoProbeDeps.inDemand(),
    isEnabled: () => this.videoEnabled,
    loadFeeds: async () => (await loadFeedsFile()).feeds.flatMap(pathFeedsOf),
    getPassword: (path) => this.storedPassword(feedOwnerOf(path)),
    isReady: (id) => this.lastPaths.get(id)?.ready === true,
    isDialling: (id) => {
      const last = this.requestedAt.get(id);
      return last !== undefined && Date.now() - last < RECENT_REQUEST_MS;
    },
    probe: (target) => videoProbeDeps.probe(target),
    publish: (state) => broadcast("video:probe", state),
    onResult: (feed, result, now) => this.reportProbe(feed, result, now),
    onRoundError: (err) =>
      this.probeRoundOutage.fail("probe-round", "round", Date.now(), (note) => console.warn(`[video] could not check the pulled feeds: ${scrubCause(errorMessage(err))}${scrub(note)}`)),
    onRoundOk: () =>
      this.probeRoundOutage.ok("probe-round", Date.now(), (note) => console.log(`[video] checking the pulled feeds is working again${scrub(note)}`)),
    setInterval: (fn, ms) => videoProbeDeps.setInterval(fn, ms),
    clearInterval: (t) => videoProbeDeps.clearInterval(t),
    now: () => Date.now(),
  });
  /** For "reconcile" and "push-kick", called on a change rather than a timer: a
   *  success ends the run (the default settle window never sees one). */
  private readonly sparseOutage = new OutageLog(0);
  /** A screen's playback report failing to record, keyed by outputId: once
   *  per outage per screen, and once when it records again. The default
   *  settle window suits a heartbeat every 10 s. */
  private readonly playbackRecordOutage = new OutageLog();
  private pollTimer: NodeJS.Timeout | null = null;

  allowedKinds(): ReadonlySet<VideoSourceKind> {
    return OFFERED_KINDS;
  }

  private relayStatus(): RelayStatus {
    const status = this.relayStatusWithPaths();
    if (status.state !== "failing") return status;
    // Every LAN client reads this (video:state, the integration row): no
    // data-folder path, whatever the failure's own text named. The server
    // log keeps the full one.
    const lan: RelayStatus = { ...status, reason: withoutDataDir(status.reason) };
    if (status.placeArchiveAt !== undefined) lan.placeArchiveAt = withoutDataDir(status.placeArchiveAt);
    return lan;
  }

  private relayStatusWithPaths(): RelayStatus {
    if (!this.supervisor) return this.preAttachStatus ?? { state: "off" };
    const status = this.supervisor.status();
    switch (status.state) {
      case "off":
        return { state: "off" };
      case "failing":
        // neverStarted: spawn() created no process, a pre-process failure whose
        // feeds read "standby". Any other failing status is a crash-loop.
        return {
          state: "failing",
          reason: status.reason,
          kind: status.neverStarted ? "spawn" : "crash-loop",
          retryAt: status.retryAt,
        };
      case "starting":
        return { state: "starting", version: this.supervisor.version() };
      case "running":
        if (this.relayProcess.notAnswering) {
          return { state: "failing", reason: "The relay is not answering", kind: "not-answering", retryAt: null };
        }
        // attachRelay() sets attachedPorts with the supervisor, so non-null here.
        return { state: "running", version: this.supervisor.version() ?? "", ports: this.attachedPorts! };
    }
  }

  protected feedStatus(feed: VideoFeed): FeedStatus {
    const kind = feed.source.kind;
    if (kind === "embed") return { state: "embed" };
    if (kind === "external" || kind === "resi") return { state: null };
    return this.relayFeedStatus(feed.id, kind);
  }

  private relayFeedStatus(feedId: string, kind: "pull" | "push"): FeedStatus {
    // Up: running and polled since, or failing with a process having run
    // (crash-loop, not-answering), never a pre-supervisor failure. Otherwise
    // feedState() reads standby rather than offline.
    const relay = this.relayStatus();
    const relayUp =
      (relay.state === "running" && this.relayProcess.polledSinceRunning) ||
      (relay.state === "failing" && (relay.kind === "crash-loop" || relay.kind === "not-answering"));
    return feedState({
      kind,
      relayUp,
      path: this.lastPaths.get(feedId),
      bframesMark: this.attachment.bframesMarks.get(feedId),
      recentlyRequested: this.dialRanOut(feedId),
      lastSeenAt: lastSeenAt(feedId),
    });
  }

  /** Whether a request for this pull feed has gone unanswered for the
   *  relay's whole dial window, and something has asked recently enough to
   *  still count — see RECENT_REQUEST_MS. Timed from the FIRST unanswered
   *  request, so a player retrying every couple of seconds cannot hold a
   *  failing dial on standby for ever. */
  private dialRanOut(feedId: string): boolean {
    const since = this.relayProcess.unansweredSince.get(feedId);
    const last = this.requestedAt.get(feedId);
    if (since === undefined || last === undefined) return false;
    const now = Date.now();
    return now - since >= PULL_START_TIMEOUT_MS && now - last < RECENT_REQUEST_MS;
  }

  private play(feed: VideoFeed): FeedPlay {
    const s = feed.source;
    if (s.kind === "embed") return { via: "embed", src: embedSrc(s.player, s.ref) };
    if (s.kind === "external") return { via: "external", url: s.url, protocol: externalProtocol(s.url) };
    if (s.kind === "resi") return { via: "resi", device: s.device, id: s.id };
    return { via: "relay", ...relayPlayback(feed.id) };
  }

  /** The page's list line: what kind of source, then its address, protocol
   *  or embed reference — "Pulled from a device · rtsp://…". */
  private sourceLine(feed: VideoFeed): string {
    const s = feed.source;
    return `${SOURCE_LINE_KIND[s.kind]} · ${this.sourceDetail(s)}`;
  }

  private sourceDetail(s: VideoSource): string {
    switch (s.kind) {
      case "pull":
      case "external":
        return s.url;
      case "push":
        return PUSH_PROTOCOL_LABEL[s.protocol];
      case "embed":
        return s.ref;
      case "resi":
        return s.device === "encoder" ? "Encoder" : "Decoder";
    }
  }

  /** `hasPassword` only for a pull feed — whether a password
   *  is currently stored, NEVER the value. Lets the editor say "a password
   *  is saved" without a blank field silently implying there is none. A
   *  push feed's password is never on this view at all; it has its own
   *  dedicated GET (pushAddress()). */
  async view(feed: VideoFeed): Promise<VideoFeedView> {
    // A pull feed stored without a username (a hand edit, an older file) is served
    // with an empty one, as VideoSource says; the file keeps what it holds.
    const source = feed.source.kind === "pull" && typeof feed.source.username !== "string" ? { ...feed.source, username: "" } : feed.source;
    const out: VideoFeedView = {
      id: feed.id, name: feed.name, kind: feed.source.kind, source,
      sourceLine: this.sourceLine(feed), play: this.play(feed), status: this.feedStatus(feed),
    };
    if (feed.source.kind === "pull") {
      if (feed.source.substreamUrl) {
        const path = substreamPathName(feed.id);
        out.substream = { play: { via: "relay", ...relayPlayback(path) }, status: this.relayFeedStatus(path, "pull") };
      }
      out.hasPassword = (await this.storedPassword(feed.id)) !== undefined;
    }
    if (feed.source.kind === "pull" || feed.source.kind === "push") {
      Object.assign(out, resolveAudioFields(feed));
      out.audio = (await this.resolveFeedAudio(feed)).status;
    }
    return out;
  }

  async state(): Promise<VideoState> {
    // `ports` here is the STORED value — what relay-lifecycle.ts's next
    // start uses, and what the Advanced page's ports card edits. The running
    // relay's OWN ports (relayStatus()'s "running" variant) come from
    // attachedPorts instead, and can differ from this for the moment between
    // a ports save and the restart it triggers — see VideoState's own field
    // comment for why the two are not one field.
    const { feeds, ports } = await loadFeedsFile();
    return {
      rev: this.rev,
      relay: this.relayStatus(),
      kinds: [...this.allowedKinds()],
      ports,
      binaryPresent: await relayBinaryPresent(),
      archivePresent: await relayArchivePresent(),
      feeds: await Promise.all(feeds.map((f) => this.view(f))),
      // The CACHED value — see its own field comment for why this is never
      // a fresh playbackHealth.snapshot(Date.now()) call.
      screens: this.cachedScreens,
    };
  }

  /** Synchronous snapshot for writeHelloBurst — see the field comment above. */
  current(): VideoState {
    return this.snapshot;
  }

  /** Computes the first snapshot. Called once at startup, beside the other
   *  service inits (see server.ts). */
  async init(): Promise<void> {
    await loadSeen();
    this.snapshot = await this.state();
  }

  /** relay-lifecycle.ts's own status while no supervisor exists yet to ask —
   *  see the field's own comment. `null` clears it back to plain "off". */
  setPreAttachStatus(status: RelayStatus | null): void {
    this.preAttachStatus = status;
    void this.publish();
  }

  /**
   * relay-lifecycle.ts's hook for "a feed was added, changed or removed" —
   * separate from reconcileRelay() (called from the same three places),
   * because the two answer different questions. reconcileRelay() catches an
   * ALREADY-ATTACHED relay up on its paths; it is a no-op with none attached.
   * Starting the relay on the first pull/push feed, or stopping it once the
   * last one is gone, is relay-lifecycle's job, and the only way it can know
   * to look is being told a feed changed at all — this is that hook.
   */
  setFeedsChangedListener(cb: (() => void) | null): void {
    this.feedsChangedListener = cb;
  }

  /** relay-lifecycle.ts's hook for "the stored ports changed" — setPorts()'s
   *  own trigger to restart an already-running relay on the new ones. Fired
   *  only when they actually differ from what was already stored — an
   *  operator re-saving the SAME six values must never restart a running
   *  relay and drop every publisher over nothing. */
  setPortsChangedListener(cb: (() => void) | null): void {
    this.portsChangedListener = cb;
  }

  /** relay-lifecycle.ts's own connection-row mapping — see the field's own
   *  comment. `null` clears it (a caller replacing the singleton in tests). */
  setRelayStatusListener(cb: ((relay: RelayStatus) => void) | null): void {
    this.relayStatusListener = cb;
    this.lastRelaySent = null;
  }

  /** relay-lifecycle.ts's hook for the attached supervisor's status — see the
   *  field's own comment for why it goes through here. `null` clears it. */
  setRelayProcessListener(cb: ((status: SupervisorStatus) => void) | null): void {
    this.relayProcessListener = cb;
  }

  /** relay-lifecycle.ts's hook for "whether this server can run ffmpeg may have
   *  changed" (see ffmpegChanged). */
  setListenCapabilityListener(cb: (() => void) | null): void {
    this.listenCapabilityListener = cb;
  }

  /** The ffmpeg this server uses was found, lost or replaced (the Advanced path
   *  was saved). A `-listen` path appears or goes with it, and the relay is
   *  restarted when it must start or stop listening for RTSP. */
  async ffmpegChanged(): Promise<void> {
    this.listenCapabilityListener?.();
    await this.reconcileRelay();
    await this.publish();
  }

  /** `PATCH /api/video/ports`: validated, saved, and — only when the saved
   *  values actually changed — relay-lifecycle.ts told to restart an
   *  already-running relay on the new ones. */
  async setPorts(body: unknown): Promise<{ ok: true; ports: VideoPorts } | { ok: false; error: string }> {
    const before = (await loadFeedsFile()).ports;
    const parsed = parsePorts(body, before);
    if (!parsed.ok) return parsed;
    const changed = JSON.stringify(before) !== JSON.stringify(parsed.ports);
    await videoFeedsStore.update((current) => ({ ...current, ports: parsed.ports }));
    await this.publish();
    if (changed) this.portsChangedListener?.();
    return { ok: true, ports: parsed.ports };
  }

  /** The publish in progress, and whether a call arrived during it. */
  private publishing: Promise<void> | null = null;
  private publishAgain = false;

  /** Work this service started and has not finished — every publish, and
   *  the status change's settle, B-frames mark and playback report nobody
   *  awaits. Polls are not here; they have their own in-flight guard. */
  private readonly background = new InFlight();

  /** Resolves once none of that work is running, including any started
   *  while waiting. For the caller that needs a supervisor event's effects
   *  (the status listener's settle and publish, a log line's B-frames mark)
   *  to have landed: no count of event-loop turns or milliseconds can say
   *  that, because each reads the feed file, and a disk read takes however
   *  long the machine's load makes it. */
  whenBackgroundIdle(): Promise<void> {
    return this.background.whenIdle();
  }

  /**
   * Publishes only when the computed snapshot actually differs from the last
   * one published (everything but `rev`) — otherwise a poll every
   * STATUS_POLL_MS would be an SSE frame every STATUS_POLL_MS. `current()` is
   * kept fresh either way, so a hello burst between changes still hydrates
   * with the truth rather than a stale snapshot.
   *
   * One at a time: state() reads the disk after it reads the relay, so two
   * publishes in flight could finish in either order, and an older one
   * finishing last made its stale relay status the snapshot and the
   * connection row's last word. A call arriving during a publish waits for
   * it and then one more, which reads everything afresh; the promise
   * resolves once a publish that started after the call has landed.
   */
  protected publish(): Promise<void> {
    if (this.publishing) {
      this.publishAgain = true;
      return this.publishing;
    }
    // Tracked once here, not by each caller: every caller shares this one
    // promise, and a failure is one rejection however many voided it.
    this.publishing = this.background.track(this.publishLoop());
    return this.publishing;
  }

  private async publishLoop(): Promise<void> {
    try {
      do {
        this.publishAgain = false;
        await this.publishOnce();
      } while (this.publishAgain);
    } finally {
      this.publishing = null;
    }
  }

  private async publishOnce(): Promise<void> {
    const candidate = await this.state();
    const changed = this.body(candidate) !== this.body(this.snapshot);
    if (changed) this.rev++;
    this.snapshot = { ...candidate, rev: this.rev };
    if (changed) {
      broadcast("video:state", this.snapshot);
      const relay = JSON.stringify(this.snapshot.relay);
      if (this.relayStatusListener && relay !== this.lastRelaySent) {
        this.lastRelaySent = relay;
        this.relayStatusListener(this.snapshot.relay);
      }
    }
  }

  private body(s: VideoState): string {
    const { rev: _rev, ...body } = s;
    return JSON.stringify(body);
  }

  // ── The relay: attached when video is switched on, polled while watched ─

  /** Give the service a relay and its supervisor, and the ports THIS
   *  process was actually started with. Required, not defaulted: a caller
   *  that does not know what it started the relay on has no business
   *  attaching one — a silent default here is the wrong-port bug
   *  attachedPorts's own comment describes, one call site earlier. A ports
   *  change (`PATCH /api/video/ports`) takes effect only once the relay
   *  restarts on the new ones; whatever restarts it must attachRelay() again
   *  with THOSE ports, not reuse the old attachment.
   *  Safe to call again with no detachRelay() first — the previous relay's
   *  listeners are removed here, never left to leak, and NO intermediate
   *  "off" is published for that half: a caller replacing one relay with
   *  another gets ONE settled state at the end, published once below, not
   *  an "off" broadcast between the two. */
  attachRelay(relay: VideoRelay, supervisor: RelaySupervisorLike, ports: VideoPorts, rtsp: RelayRtsp): void {
    if (this.relay) this.detachInternal();
    this.relayGeneration++;
    this.relay = relay;
    this.supervisor = supervisor;
    this.attachedPorts = ports;
    this.attachedRtsp = rtsp;
    // Irrelevant from here on — relayStatus() only reads this while
    // `this.supervisor` is null — but cleared anyway so it cannot survive
    // stale into a later detach that leaves it behind.
    this.preAttachStatus = null;
    // A fresh attachment is a fresh announcement — even a supervisor whose
    // PREVIOUS run already knew a version (it survives a crash-respawn,
    // never reset by the supervisor itself) gets the row told about THIS
    // attachment explicitly, from the unconditional publish() at the end of
    // this method; version() already being non-null here just means
    // handleLine() has nothing further to do for it.
    this.attachment.versionAnnounced = supervisor.version() !== null;
    this.lineListener = (text: string) => this.handleLine(text);
    // Starting and failing-with-retry must reach video:state as soon as the
    // supervisor itself knows them, not only on the next poll tick — a poll
    // may be minutes away if nothing is watching yet when the relay first
    // spawns. ONE event for every transition, not separate "spawned"/"exit"
    // listeners: a "not answering" verdict belongs to one process, and
    // handleStatusChange() is what clears it the moment the supervisor
    // itself reports the process has moved on.
    this.statusListener = (status: SupervisorStatus) => this.handleStatusChange(status);
    supervisor.on("line", this.lineListener);
    supervisor.on("status", this.statusListener);
    this.subscriptionsChanged();
    // The relay is genuinely attached now — the ONE settled state the
    // comment above promises. Without this, the connection row (driven
    // entirely off publish() — see setRelayStatusListener) kept showing
    // whatever it last reported before attach, until something ELSE
    // happened to publish: a later crash, or a subscriber's own poll tick.
    void this.publish();
  }

  /** Stop polling, forget the relay, and settle every feed's status — the
   *  page and every widget are told the relay is off and, for any feed that
   *  was live, that it went offline (logged, seen-store flushed), not left
   *  showing whatever was last reported. */
  async detachRelay(): Promise<void> {
    this.detachInternal();
    await this.settleFeeds();
  }

  /** The cleanup half of detachRelay(), split out so attachRelay() can reuse
   *  it when replacing a relay without an intermediate publish — see
   *  attachRelay()'s own comment. */
  private detachInternal(): void {
    if (this.supervisor && this.lineListener) this.supervisor.off("line", this.lineListener);
    if (this.supervisor && this.statusListener) this.supervisor.off("status", this.statusListener);
    this.relay = null;
    this.supervisor = null;
    this.attachedPorts = null;
    this.attachedRtsp = RTSP_OFF;
    // "No path" is exactly how feedState() reads a relay it cannot ask, and
    // nothing about a feed's audio is known of a relay that is not there.
    this.newRelayProcess(false);
    // A mark, pending or bound, describes a relationship to THIS relay's
    // paths. A pending one surviving a detach is exactly how it binds to a
    // later, unrelated session once some other relay (or this one
    // reconfigured) makes the same feed id ready again.
    this.attachment = new AttachmentMemory();
    // A caller that just detached is telling relay-lifecycle.ts's own
    // sequence to report from scratch (setPreAttachStatus, next) — never
    // whatever a previous run last set.
    this.preAttachStatus = null;
    this.lineListener = null;
    this.statusListener = null;
    // A reconcile or kick outage was about the relay just let go of; carried
    // into the next one it would swallow that relay's first failure as a
    // repeat, and close with a recovery line counting the old one's attempts.
    this.sparseOutage.forget();
    this.stopPolling();
  }

  /**
   * A "not answering" verdict belongs to one process. Whenever the
   * supervisor's OWN status changes — spawn, exit, stop, from its own crash
   * detection or an operator's start()/stop() — any verdict from polls
   * against whatever process was current a moment ago is stale, and cleared
   * unconditionally. `lastPaths` is cleared too when the new state is not
   * "running": nothing here can any longer tell a genuinely live feed from
   * one the relay simply stopped reporting on. Settles every feed (not a
   * bare publish) so a feed that was live logs "went offline" and flushes
   * its seen-store entry right away — the service never polls while the
   * supervisor is off, so no later poll would ever do it otherwise.
   *
   * The generation bump is what a poll already in flight against the
   * PREVIOUS process is checked against once it finally resolves or
   * rejects: without it, a poll that started before this status change can
   * land afterward and either resurrect a feed the new status already
   * marked offline, or mark the NEW process "not answering" over an answer
   * that was never really about it. Bumping it here, not only on
   * attach/detach, is what closes that gap for a status change on the SAME
   * relay object (a crash-and-respawn never detaches anything).
   */
  private handleStatusChange(status: SupervisorStatus): void {
    // A status change is always a different process's moment (even a
    // crash-and-respawn on the same object): nothing has polled this one yet,
    // whatever the previous one answered, and a request made to the previous
    // one says nothing about whether this one could dial the source.
    this.newRelayProcess(status.state === "running");
    void this.background.track(this.settleFeeds());
    // Last: a reconcile the readiness poll starts from here captures the
    // generation just bumped, so its success counts for this process.
    this.relayProcessListener?.(status);
  }

  /** The one place a relay process ends, for a status change and a detach: the
   *  generation moves on, so a poll in flight against the old process changes
   *  nothing when it lands, and its facts are replaced whole. The last paths and
   *  the audio converters survive only into "running" (a respawn): otherwise
   *  nothing here can tell a live feed from one the relay stopped reporting, and
   *  the converters and codecs were the dead process's, so the next one's first
   *  listen-started is a new session, not a repeat. */
  private newRelayProcess(running: boolean): void {
    this.relayGeneration++;
    this.relayProcess = new RelayProcessMemory();
    if (running) return;
    this.lastPaths = new Map();
    this.audio.relayGone();
  }

  /**
   * Start or stop the status poll, from demand as it stands right now.
   * Registered once below on every broadcaster subscription change — see
   * cue-live.ts's identical use of addSubscriptionListener for the same
   * "no timer with nobody watching" rule.
   */
  subscriptionsChanged(): void {
    if (this.relay && videoPollDeps.inDemand()) this.startPolling();
    else this.stopPolling();
    this.probes.subscriptionsChanged();
  }

  /** The `video:probe` snapshot: the hello burst and `GET /api/video/probe`. */
  probeState(): VideoProbeState {
    return this.probes.current();
  }

  /** Resolves once no camera-check round is running. See ProbeScheduler.whenIdle(). */
  whenProbesIdle(): Promise<void> {
    return this.probes.whenIdle();
  }

  /** integration-manager.ts's applyVideo(): the Video feeds switch. Off, no
   *  camera is asked and none is claimed about. */
  setVideoEnabled(enabled: boolean): void {
    if (this.videoEnabled === enabled) return;
    this.videoEnabled = enabled;
    this.probes.feedsChanged();
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = videoPollDeps.setInterval(() => void this.pollOnce(), STATUS_POLL_MS);
    // The first read goes out at once: a page or widget that just subscribed
    // is looking at whatever the last poll left, which could be nothing.
    void this.pollOnce();
  }

  private stopPolling(): void {
    if (!this.pollTimer) return;
    videoPollDeps.clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private async pollOnce(): Promise<void> {
    // Checked every tick: a relay the supervisor reports off is not "not answering".
    if (!this.relay || !this.supervisor || this.supervisor.status().state === "off") return;
    const generation = this.relayGeneration;
    // Per generation, not a boolean: see pollingGeneration.
    if (this.pollingGeneration === generation) return;
    this.pollingGeneration = generation;
    await this.polls.track(this.runPoll(generation, this.relay));
  }

  /** Resolves once no poll is running, including one started while waiting.
   *  For the caller that needs a poll nobody handed it the promise of
   *  (reconcileOnce() and the interval timer both start one unawaited) to
   *  have landed. No count of event-loop turns can say that: a poll reads the
   *  feed file, and a disk read takes however many turns the machine's load
   *  makes it. */
  whenPollsIdle(): Promise<void> {
    return this.polls.whenIdle();
  }

  /** The body of pollOnce(), past its guards: the poll for `generation`,
   *  already marked in flight in `pollingGeneration`, which this clears. */
  private async runPoll(generation: number, relay: VideoRelay): Promise<void> {
    try {
      let paths: RelayPath[];
      try {
        paths = await relay.status();
      } catch (err) {
        // Generation check: an answer about a process we no longer have must change nothing.
        if (this.relayGeneration !== generation) return;
        if (this.pollFailureIsNews()) this.reportPollFailure(err);
        // A silent relay leaves no known paths: every pull/push feed reads "no path" until the next success.
        this.lastPaths = new Map();
        await this.settleFeeds();
        return;
      }
      if (this.relayGeneration !== generation) return; // generation check, as above
      this.reportPollSuccess();
      this.relayProcess.answered = true;
      // This generation has now heard from the relay once.
      this.relayProcess.polledSinceRunning = true;
      this.lastPaths = new Map(paths.map((p) => [p.name, p]));
      await this.settleFeeds();
    } finally {
      if (this.pollingGeneration === generation) this.pollingGeneration = null;
    }
  }

  /** Every pull/push feed's status, derived from the poll that just ran (or
   *  just failed) — logged on transition, seen-stored while ready, and
   *  published once, whether the poll succeeded or not. */
  private async settleFeeds(): Promise<void> {
    const { feeds } = await loadFeedsFile();
    const now = Date.now();
    let audioChanged = false;
    for (const feed of feeds.flatMap(pathFeedsOf)) {
      const kind = feed.source.kind;
      if (kind !== "pull" && kind !== "push") continue;
      const main = !isSubstreamPath(feed.id);
      const path = this.lastPaths.get(feed.id);
      if (main && path?.ready && path.audio !== undefined && this.audio.peek(feed.id)?.codec !== path.audio) {
        this.audio.get(feed.id).codec = path.audio;
        audioChanged = true;
      }

      if (main && this.observeSourceCodec(feed, this.lastPaths.get(listenPathName(feed.id)))) audioChanged = true;

      const pendingSince = this.attachment.pendingBFrames.get(feed.id);
      if (pendingSince !== undefined) {
        if (now - pendingSince >= PENDING_MARK_TTL_MS) {
          // 30 s with no ready poll — forgotten, not left to bind whenever
          // this feed next happens to become ready, possibly long after the
          // actual B-frames report stopped meaning anything.
          this.attachment.pendingBFrames.delete(feed.id);
        } else if (path?.ready) {
          this.attachment.pendingBFrames.delete(feed.id);
          this.bindBFramesMark(feed, path.readyTime);
        }
      }

      if (path?.ready) {
        this.relayProcess.unansweredSince.delete(feed.id);
        // Either stream answering is the device being there.
        await this.recordSeen(feedOwnerOf(feed.id), now);
      }
      if (feed.source.kind === "pull") this.reportDial(feed, feed.source.url, path?.ready === true, now);

      // "is live" and "went offline" are the feed's own; its 720p stream coming and going with tile sizes is not news.
      const leftReady = main && this.logTransition(feed, this.relayFeedStatus(feed.id, kind));
      // noteSeen()'s own write is throttled to once a minute, so the TRUE
      // last-seen moment can sit in memory only, up to a minute stale on
      // disk, right when a feed drops — flush it the moment that happens.
      if (leftReady) await this.flushSeenSafely(feed.id);
    }
    // A feed's audio just became known, or changed (an encoder reconfigured
    // from AAC to Opus): whether it needs a `-listen` path, and which path a
    // listener reads, follows from it. The reconcile polls again, finds the
    // codec unchanged, and stops there.
    if (audioChanged) void this.background.track(this.reconcileRelay());
    await this.publish();
  }

  /**
   * Whether a failed poll says something the supervisor has not: only while it
   * reports "running" and RELAY_BOOT_GRACE_MS have passed since `since`. While
   * "starting" there is no child to ask, in a crash backoff ("failing") the
   * supervisor carries its own reason, and inside the grace window MediaMTX may
   * not have opened its API yet. Never polled when "off".
   */
  private pollFailureIsNews(): boolean {
    const status = this.supervisor?.status();
    return status?.state === "running" && Date.now() - status.since >= RELAY_BOOT_GRACE_MS;
  }

  /** A failed reconcile is news once this process's API has answered at
   *  least once, or RELAY_BOOT_GRACE_MS have passed with it still shut —
   *  never for the first attempts of a start, which land before MediaMTX has
   *  opened its API. */
  private reconcileFailureIsNews(): boolean {
    return this.relayProcess.answered || this.pollFailureIsNews();
  }

  private reportPollFailure(err: unknown): void {
    this.relayProcess.notAnswering = true;
    const message = errorMessage(err);
    this.pollOutage.fail("relay-status", message, Date.now(), (note) => console.warn(`[video] the relay is not answering: ${scrubCause(message)}${scrub(note)}`));
  }

  private reportPollSuccess(): void {
    this.relayProcess.notAnswering = false;
    this.pollOutage.ok("relay-status", Date.now(), (note) => console.log(`[video] the relay is answering again${scrub(note)}`));
  }

  /** A rejected seen-store write must never abort the poll it
   *  happened inside of (the transition still has to log and publish), and
   *  must never surface as an unhandled rejection — it is reported the same
   *  way a relay that stops answering is, one line per outage. */
  private recordSeen(feedId: string, at: number): Promise<void> {
    return this.trackSeen(() => noteSeen(feedId, at));
  }

  private flushSeenSafely(feedId: string): Promise<void> {
    return this.trackSeen(() => flushSeen(feedId));
  }

  /** The same wrapper as recordSeen()/flushSeenSafely() — without it, a
   *  rejected forgetSeen() (called from removeFeed(), after the feed is
   *  already gone from the store) would throw past the publish() that
   *  should still tell every client the feed is gone, and the write failure
   *  would never reach the operator at all. */
  private forgetSeenSafely(feedId: string): Promise<void> {
    return this.trackSeen(() => forgetSeen(feedId));
  }

  private async trackSeen(write: () => Promise<unknown>): Promise<void> {
    try {
      await write();
      this.pollOutage.ok("seen-store", Date.now(), (note) => console.log(`[video] saving the last-seen time is working again${scrub(note)}`));
    } catch (err) {
      const message = errorMessage(err);
      this.pollOutage.fail("seen-store", message, Date.now(), (note) => console.warn(`[video] could not save the last-seen time: ${scrubCause(message)}${scrub(note)}`));
    }
  }

  /** "1920×1080 H264", "H264" alone, or "" when nothing about the picture is
   *  known — never "undefined×undefined undefined": a ready path with no
   *  video track yet is a real, reachable state, not a bug to paper over. */
  private pictureText(status: FeedStatus): string {
    const dims = status.width && status.height ? `${status.width}×${status.height}` : null;
    return [dims, status.codec].filter((part): part is string => Boolean(part)).join(" ");
  }

  /** The only server-side word on a pull feed whose device never answers:
   *  the screen's own line names the relay's reason, but a feed nothing on
   *  the server reports looks, at 9am on a Sunday, like a relay that is
   *  fine. Names the address, because a wrong one is the usual cause — and
   *  some encoders answer an unknown path with silence rather than an error,
   *  which looks exactly like a slow device. */
  private reportDial(feed: VideoFeed, url: string, ready: boolean, now: number): void {
    if (this.dialRanOut(feed.id)) {
      this.dialOutage.fail(feed.id, "dial", now, (note) =>
        console.warn(
          `[video] ${scrub(feed.name)}: nothing from ${scrub(urlWithoutCredentials(url))} within ` +
            `${scrub(PULL_START_TIMEOUT_MS / 1000)} s of the relay asking — check the device is on and the address and path are right${scrub(note)}`,
        ),
      );
    } else if (ready) {
      this.reportDeviceAnswering(feed, now);
    }
  }

  private reportDeviceAnswering(feed: VideoFeed, now: number): void {
    this.dialOutage.ok(feed.id, now, (note) => console.log(`[video] ${scrub(feed.name)}: the device is answering again${scrub(note)}`));
  }

  /**
   * A camera's answer to a probe, on the SAME per-feed log as the relay's dial
   * (`dialOutage`, same key and kind), so a camera that is down writes one
   * line per outage whether the relay or a probe found it first, and one
   * recovery line. Nothing is logged for a probe that changes nothing.
   *
   * The line is built whole and scrubbed whole: the reason names the camera's
   * host, and the feed name came off an HTTP body. The address goes through
   * urlWithoutCredentials(); the probe itself never puts a credential in a reason.
   */
  private reportProbe(feed: VideoFeed, result: ProbeResult, now: number): void {
    if (result.state === "failed") {
      if (feed.source.kind !== "pull") return;
      const { url } = feed.source;
      this.dialOutage.fail(feed.id, "dial", now, (note) => console.warn(`[video] ${scrub(`${feed.name}: ${result.reason} (${urlWithoutCredentials(url)})${note}`)}`));
    } else if (result.state === "ready") {
      this.reportDeviceAnswering(feed, now);
    }
  }

  /**
   * "is live"/"is delayed"/"went offline" on the transition only — never on
   * every poll, and "went offline" only from live or delayed, so once per
   * outage.
   *
   * @returns whether this update left a ready (live/delayed) state — the
   *   caller flushes the seen store's throttled write on exactly that
   *   transition, so this decides it once rather than the caller
   *   re-deriving the same prev/next comparison a second time.
   */
  private logTransition(feed: VideoFeed, status: FeedStatus): boolean {
    const prev = this.lastLoggedState.get(feed.id);
    this.lastLoggedState.set(feed.id, status.state);
    const wasReady = prev === "live" || prev === "delayed";
    const isReady = status.state === "live" || status.state === "delayed";

    if (prev !== status.state) {
      const picture = this.pictureText(status);
      const parens = picture ? ` (${picture})` : "";
      if (status.state === "live") {
        console.log(`[video] ${scrub(feed.name)} is live${scrub(parens)}`);
      } else if (status.state === "delayed" && status.delayedBecause === "codec") {
        // Not the "b-frames" reason: bindBFramesMark() already announces
        // that one, with more useful advice than a plain state-change line
        // could carry — logging both here would say the same thing twice.
        console.log(`[video] ${scrub(feed.name)} is delayed${scrub(parens)} — an unsupported codec`);
      } else if (status.state === "offline" && wasReady) {
        // Only a feed that was showing a picture went offline. Offline from
        // waiting (a push feed never sent to), from standby (a relay
        // restarting, a pull feed not yet dialled) or again after one of
        // those is the same outage, or none, and says nothing new.
        console.log(`[video] ${scrub(feed.name)} went offline`);
      }
    }
    return wasReady && !isReady;
  }

  /** One line per converter start, stop and failure, on [video]. Nothing per
   *  listener: MediaMTX starts the command once for the first reader and keeps it
   *  for the rest, and these are that command's own lifecycle. A converter that
   *  fails restarts every few seconds (runOnDemandRestart), so a failing session
   *  is one line, and its restarts are not announced as starts. A session that
   *  starts after the last one ended starts its failure count afresh: the outage
   *  log would otherwise hold the next session's failure quiet for minutes. */
  private async logConverterEvent(event: Extract<RelayLogEvent, { feedId: string }>): Promise<void> {
    const id = event.feedId;
    const name = (await loadFeedsFile()).feeds.find((f) => f.id === id)?.name ?? id;
    const now = Date.now();
    const state = this.audio.get(id);
    if (event.kind === "listen-started") {
      state.replacedUntilStart = false;
      if (state.running) return;
      state.running = true;
      this.audio.outage.forget(id);
      console.log(`[video] ${scrub(name)}: audio converter started${scrub(state.why ? ` (${state.why})` : "")}`);
    } else if (event.kind === "listen-stopped") {
      state.running = false;
      console.log(`[video] ${scrub(name)}: audio converter stopped (${scrub(event.reason || "no listeners")})`);
    } else {
      // A converter that cannot even launch (the ffmpeg file moved, say) is a
      // reason to look for ffmpeg again, not only to log.
      if (LAUNCH_ERROR.test(event.reason)) this.recheckFfmpeg(now);
      else await this.noteCopyFailed(id, event.lastOutput);
      this.audio.outage.fail(id, event.reason, now, (note) => {
        const output = event.lastOutput ? ` — ffmpeg said: ${event.lastOutput}` : "";
        console.warn(
          `[video] ${scrub(name)}: audio converter failed: ${scrub(event.reason)}${scrub(output, 400)}; the relay tries again while someone is listening${scrub(note)}`,
        );
      });
    }
  }

  /** Forget the kept ffmpeg answer and reconcile, so the next command names the
   *  file that is there now. At most once a minute. */
  private recheckFfmpeg(now: number): void {
    if (now - this.lastLaunchRecheckAt < FFMPEG_RECHECK_MS) return;
    this.lastLaunchRecheckAt = now;
    this.ffmpegFinder.reset();
    void this.background.track(this.reconcileRelay());
  }

  /** Swap the ffmpeg finder (a test's). */
  useFfmpegFinder(finder: FfmpegFinder): void {
    this.ffmpegFinder = finder;
  }

  private handleLine(text: string): void {
    const event = this.logWatcher.line(text);
    if (event?.kind === "b-frames") void this.background.track(this.markBFrames(event.path));
    if (event?.kind === "listen-started" || event?.kind === "listen-stopped" || event?.kind === "listen-exited") {
      void this.background.track(this.logConverterEvent(event));
    }
    // The supervisor's own version() is
    // updated (supervisor.ts's attachReader()) BEFORE this listener ever
    // runs, so the moment the relay's startup banner is the line just read,
    // version() already reflects it. Without this, the connection row —
    // driven entirely off publish() — kept showing "connected" with no
    // version at all until SOME OTHER change happened to call publish()
    // again, which could be minutes away or never with nobody watching the
    // Video feeds page: current() (the SSE hello burst) genuinely never
    // updates it otherwise.
    if (!this.attachment.versionAnnounced && this.supervisor?.version()) {
      this.attachment.versionAnnounced = true;
      void this.publish();
    }
  }

  /**
   * The relay's log just reported a WebRTC session on `feedId` closing for
   * B-frames. `feedId` is parsed straight out of the relay's own log text,
   * so it is checked against the CURRENT feed list before it becomes a Map
   * key or reaches a log line: an orphaned relay path (a feed deleted
   * before the relay reconciled) must never be logged raw.
   *
   * If the feed's own path is not yet ready, this is an on-demand pull feed
   * the relay dialled, read for a moment, and closed for B-frames — all
   * before this service's own poll caught up with a readyTime to bind the
   * mark to. Remembered as PENDING — with a fresh timestamp only the FIRST
   * time (the clock is "since first pending", not restarted by every
   * repeat close) — and resolved, or expired, the next time a poll runs, in
   * settleFeeds().
   */
  private async markBFrames(feedId: string): Promise<void> {
    const { feeds } = await loadFeedsFile();
    const feed = feeds.flatMap(pathFeedsOf).find((f) => f.id === feedId);
    if (!feed) return;
    const path = this.lastPaths.get(feedId);
    if (path?.ready) {
      this.bindBFramesMark(feed, path.readyTime);
      // Binding just changed this feed's status to "delayed" — the wire
      // must not wait for the next poll tick (up to STATUS_POLL_MS away)
      // to find out.
      await this.publish();
    } else {
      if (!this.attachment.pendingBFrames.has(feedId)) this.attachment.pendingBFrames.set(feedId, Date.now());
    }
  }

  private bindBFramesMark(feed: VideoFeed, readyTime: string | null): void {
    this.attachment.bframesMarks.set(feed.id, { readyTime });
    if (this.attachment.bframesAnnouncedAt.get(feed.id) === readyTime) return; // already said, for this same session
    this.attachment.bframesAnnouncedAt.set(feed.id, readyTime);
    console.log(
      `[video] ${scrub(feed.name)} sends B-frames, so screens play it over HLS, 2 to 6 s behind. ` +
        `Turn B-frames off on the device for under a second.`,
    );
  }

  /**
   * The playback proxy calls this on a WHEP POST or a playlist GET, so an
   * on-demand pull feed nothing has watched for RECENT_REQUEST_MS reads
   * "standby", not "offline" (feed-state.ts). Callers must have validated
   * `feedId` via relayTarget(): it becomes a Map key unchecked.
   */
  markRequested(feedId: string): void {
    const now = Date.now();
    const previous = this.requestedAt.get(feedId);
    this.requestedAt.set(feedId, now);
    // A viewer joining a ready feed is not a dial; one after a lapse starts a fresh dial.
    if (this.lastPaths.get(feedId)?.ready) return;
    const lapsed = previous === undefined || now - previous >= RECENT_REQUEST_MS;
    if (lapsed || !this.relayProcess.unansweredSince.has(feedId)) this.relayProcess.unansweredSince.set(feedId, now);
  }

  /**
   * Where the playback proxy (video-proxy-routes.ts) should forward a
   * `/video/<feedId>/<kind>…` request, or the reason to refuse; read off
   * this.snapshot. 404 (unknown id or unservable kind) is decided before 503
   * (relay down, or not yet reconciled with this feed), so an unknown feed is
   * never "the relay is down". `<id>-listen` is answered for WHEP only, and only
   * when the owner feed's audio status names that path; `<id>_720p` only while
   * that feed has a 720p address. `owner` is the path whose dial and log run the
   * request belongs to: the feed's own for a `-listen` path, which reads it.
   */
  relayTarget(
    feedId: string,
    kind: "whep" | "whip" | "hls",
  ): { host: "127.0.0.1"; port: number; owner: string; path: string } | { refuse: 404 } | { refuse: 503; error: string } {
    const id = feedOwnerOf(feedId);
    if (!FEED_ID_PATTERN.test(id)) return { refuse: 404 };
    const isListen = isReservedFeedId(feedId);
    const owner = isListen ? id : feedId;
    if (isListen && (kind !== "whep" || this.snapshot.feeds.some((f) => f.id === feedId))) return { refuse: 404 };
    const feed = this.snapshot.feeds.find((f) => f.id === id);
    if (!feed || (feed.source.kind !== "pull" && feed.source.kind !== "push")) return { refuse: 404 };
    if (isListen) {
      const audio = feed.audio;
      if (!audio || (audio.state !== "converted" && audio.state !== "pass-through") || audio.listenPath !== feedId) return { refuse: 404 };
    }
    if (isSubstreamPath(feedId) && (!feed.substream || kind === "whip")) return { refuse: 404 };
    if (kind === "whip" && !(feed.source.kind === "push" && feed.source.protocol === "whip")) return { refuse: 404 };
    if (this.snapshot.relay.state !== "running") return { refuse: 503, error: RELAY_NOT_RUNNING };
    if (!this.relayProcess.reconciledFeedIds.has(owner) || (isListen && this.relayProcess.failedListenPaths.has(feedId))) return { refuse: 503, error: RELAY_NOT_GIVEN_FEED };
    const { ports } = this.snapshot.relay;
    return kind === "hls"
      ? { host: "127.0.0.1", port: ports.hls, owner, path: `/${feedId}` }
      : { host: "127.0.0.1", port: ports.webrtcHttp, owner, path: `/${feedId}/${kind}` };
  }

  // ── Reconciling the relay on a feed change ───────────────────────────────

  /** Single-flight per feed: two concurrent callers would mint two passwords
   *  and the last write wins. */
  private readonly mintingPassword = new Map<string, Promise<string>>();

  /** Feeds already told they get no password now (see pushPassword). */
  private readonly mintRefusedLogged = new Set<string>();

  /** The push feed's publish password, minted if none is stored; null when none
   *  can be minted now (secrets.bin unreadable or damaged), and the feed is not
   *  given to the relay. Never an empty password: empty is READER_USER's
   *  "no password required" (mediamtx-config.ts), not a publisher's. */
  private async pushPassword(feed: VideoFeed): Promise<string | null> {
    const secrets = await secretsStore.getSecrets(feedSecretSlot(feed.id));
    if (secrets.password) return secrets.password;
    const notNow = await secretsStore.notNow();
    if (notNow !== null) {
      if (!this.mintRefusedLogged.has(feed.id)) {
        this.mintRefusedLogged.add(feed.id);
        console.warn(`[video] ${scrub(feed.name)}: no publish password is stored and none is made now, so it takes no stream: ${scrub(notNow, 600)}`);
      }
      return null;
    }
    const inFlight = this.mintingPassword.get(feed.id);
    if (inFlight) return inFlight;
    const mint = (async () => {
      const fresh = generatePushPassword();
      await this.setFeedPassword(feed.id, fresh);
      console.warn(`[video] ${scrub(feed.name)}: made a new publish password (none was stored)`);
      return fresh;
    })();
    this.mintingPassword.set(feed.id, mint);
    try {
      return await mint;
    } finally {
      this.mintingPassword.delete(feed.id);
    }
  }

  /** Every pull/push feed as the relay needs it, credentials folded in —
   *  never logged, never returned from here. The callers are reconcileOnce()
   *  (handed straight to relay.reconcile()) and relay-lifecycle.ts's config
   *  write, which needs the same list for the publish users of every start
   *  and respawn before a reconcile can reach the relay. PUBLIC for that
   *  second caller alone. */
  async relayFeeds(): Promise<RelayFeed[]> {
    return (await this.relayFeedsWithAudio()).feeds;
  }

  /** relayFeeds(), and each feed's audio as it was settled for it, so the one
   *  caller that reports on it (reconcileOnce) does not decide it a second time. */
  private async relayFeedsWithAudio(): Promise<{ feeds: RelayFeed[]; audio: Map<string, SettledAudio> }> {
    const { feeds } = await loadFeedsFile();
    const out: RelayFeed[] = [];
    const audio = new Map<string, SettledAudio>();
    for (const feed of feeds) {
      const s = feed.source;
      if (s.kind !== "pull" && s.kind !== "push") continue;
      // Its path would be another feed's `-listen` path. Never deleted, never
      // renamed: it is the operator's, and the log says what to do.
      if (isReservedFeedId(feed.id)) {
        if (!this.reservedIdLogged.has(feed.id)) {
          this.reservedIdLogged.add(feed.id);
          console.warn(
            `[video] ${scrub(feed.name)}: its id "${scrub(feed.id)}" ends in -listen, which is reserved for audio, so it is not given to the relay. Make the feed again under another name.`,
          );
        }
        continue;
      }
      const resolved = await this.resolveFeedAudio(feed);
      audio.set(feed.id, { key: sourceCodecKey(feed), name: feed.name, status: resolved.status, why: resolved.why });
      const listen = resolved.listenCommand !== undefined ? { listenCommand: resolved.listenCommand } : {};
      if (s.kind === "pull") {
        const password = await this.storedPassword(feed.id);
        out.push({ id: feed.id, kind: "pull", source: pullSource(s.url, s.username, password), ...listen });
        if (s.substreamUrl) out.push({ id: substreamPathName(feed.id), kind: "pull", source: pullSource(s.substreamUrl, s.username, password) });
      } else {
        const password = await this.pushPassword(feed);
        if (password !== null) out.push({ id: feed.id, kind: "push", password, ...listen });
      }
    }
    return { feeds: out, audio };
  }

  /** What the relay and ffmpeg can do for a `-listen` path right now. ffmpeg is
   *  asked about only when a feed already needs it, so a server whose feeds have
   *  nothing to convert never runs the check. */
  private async listenCapability(): Promise<ListenCapability> {
    if (!this.relay || !this.attachedPorts) return { ok: false, reason: "the video relay is not running" };
    if (!this.attachedRtsp.on && this.attachedRtsp.why) return { ok: false, reason: this.attachedRtsp.why };
    let ffmpeg = await this.ffmpegFinder.find();
    // The answer is kept, so a file that has moved since (`brew upgrade` replaces
    // the Cellar folder the link resolved into) is found out here, not by a
    // converter that fails to launch.
    if (ffmpeg.ok) {
      let there: boolean;
      try {
        there = await fileExists(ffmpeg.resolvedPath);
      } catch (err) {
        // Not "moved": the file cannot be looked at, so finding it again would not help.
        return { ok: false, reason: scrub(`ffmpeg at ${ffmpeg.resolvedPath} cannot be checked: ${errorMessage(err)}`) };
      }
      if (!there) {
        this.ffmpegFinder.reset();
        ffmpeg = await this.ffmpegFinder.find();
      }
    }
    if (!ffmpeg.ok) return { ok: false, reason: ffmpeg.reason };
    if (!this.attachedRtsp.on) return { ok: false, reason: "the relay is restarting to turn on audio conversion" };
    return { ok: true, ffmpegPath: ffmpeg.resolvedPath, rtspPort: this.attachedPorts.rtsp };
  }

  /** A pass-through `-listen` path copies its audio source address, so whatever
   *  that carries reaches the browser as it is. When the path reports a codec a
   *  browser cannot play, remember it for this address and conversion so the next
   *  plan encodes instead; a memory for other settings is dropped. True when the
   *  plan changed. */
  private observeSourceCodec(feed: VideoFeed, listen: RelayPath | undefined): boolean {
    const { audioConversion, audioSourceUrl } = resolveAudioFields(feed);
    const state = this.audio.peek(feed.id);
    const key = sourceCodecKey(feed);
    if (state?.sourceCodec && state.sourceCodec.key !== key) {
      state.sourceCodec = undefined;
      return true;
    }
    if (!audioSourceUrl || audioConversion === "off" || state?.sourceCodec) return false;
    // The path describes the settings it was planned from, which an edit since may have changed.
    if (state?.plannedKey !== key) return false;
    if (!listen?.ready || typeof listen.audio !== "string" || classifyAudio(listen.audio) === "direct") return false;
    this.audio.get(feed.id).sourceCodec = { key, codec: listen.audio };
    console.log(`[video] ${scrub(feed.name)}: the audio source address carries ${scrub(listen.audio)}, not Opus; its audio is re-encoded to Opus`);
    return true;
  }

  /** The relay now holds the `-listen` command planned from these settings. A path
   *  seen before the change described the old ones, so it is dropped. */
  private notePlanned(audio: Map<string, SettledAudio>): void {
    for (const [id, { key }] of audio) {
      const state = this.audio.get(id);
      if (state.plannedKey === key) continue;
      if (state.plannedKey !== undefined) state.replacedUntilStart = true;
      state.plannedKey = key;
      this.lastPaths.delete(listenPathName(id));
    }
  }

  /** A pass-through converter that fails to run: ffmpeg cannot always copy a source
   *  into the relay (raw AAC has no usable codec parameters), and then the path
   *  never comes up to be observed. Remember that, so the same address is read
   *  again with its audio encoded. Only a failure that says ffmpeg opened the
   *  input and could not write the output counts: an unreachable or reset source
   *  says nothing about its codec. A failure while already encoding is not this,
   *  nor is one from a command planned from other settings than the feed has now. */
  private async noteCopyFailed(feedId: string, lastOutput: string | null): Promise<void> {
    if (!lastOutput || !COPY_CANNOT_WORK.test(lastOutput)) return;
    const feed = (await loadFeedsFile()).feeds.find((f) => f.id === feedId);
    if (!feed) return;
    const { audioConversion, audioSourceUrl } = resolveAudioFields(feed);
    const state = this.audio.get(feedId);
    const key = sourceCodecKey(feed);
    if (!audioSourceUrl || audioConversion === "off" || state.plannedKey !== key || state.replacedUntilStart || state.sourceCodec?.key === key) return;
    state.sourceCodec = { key, codec: null };
    console.log(`[video] ${scrub(feed.name)}: copying the audio source address failed, so its audio is re-encoded to Opus`);
    void this.background.track(this.reconcileRelay());
  }

  /** A feed's audio, settled: the rule table (audio-listen.ts) against what the
   *  relay last reported of the feed and what ffmpeg can do. */
  private async resolveFeedAudio(feed: VideoFeed) {
    const { audioConversion, audioSourceUrl } = resolveAudioFields(feed);
    const seen = this.audio.peek(feed.id);
    const sourceCodec = seen?.sourceCodec?.key === sourceCodecKey(feed) ? seen.sourceCodec.codec : undefined;
    const plan = planAudio({ conversion: audioConversion, sourceUrl: audioSourceUrl, audio: seen?.codec, sourceCodec }, feed.id);
    return plan.converter ? resolveAudio(plan, feed.id, await this.listenCapability()) : { status: plan.status };
  }

  /** The log lines for what reconcile just settled: a converter now wanted for a
   *  reason, and a feed whose audio cannot be heard, each said once. */
  private reportAudio(audio: Map<string, SettledAudio>): void {
    for (const [id, { name, status, why }] of audio) {
      const state = this.audio.get(id);
      state.why = why;
      if (status.state !== "unavailable") {
        state.unavailableLogged = undefined;
        continue;
      }
      if (state.unavailableLogged === status.reason) continue;
      state.unavailableLogged = status.reason;
      console.warn(`[video] ${scrub(name)}: audio unavailable: ${scrub(status.reason)}`);
    }
  }

  /** True while a reconcileOnce() chain is running — see reconcileRelay()'s
   *  own comment for what this and reconcileDirty together implement. */
  private reconcileRunning = false;
  /** Set by a reconcileRelay() call that arrives while one is already
   *  running; read (and cleared) by the running chain's own loop. */
  private reconcileDirty = false;
  /** The current (or most recently finished) chain's promise — what a
   *  caller arriving mid-chain awaits, since its own change is folded into
   *  the dirty-triggered rerun rather than starting a second chain. */
  private reconcileChain: Promise<boolean> = Promise.resolve(true);

  /**
   * Make the relay match the feed store, best-effort: a failure is logged once
   * per outage and never thrown (the store write is the source of truth; the
   * relay catches up on the next reconcile or restart). A no-op with no running
   * relay. Public so relay-lifecycle.ts's readiness retry can call it.
   *
   * Single-flight: a call during a run sets `reconcileDirty` and awaits the same
   * chain, which runs exactly one more pass that rereads the store and secrets.
   * `reconcileRunning` is cleared in a finally inside reconcileLoop(), so no gap
   * exists between deciding to exit and clearing.
   */
  reconcileRelay(): Promise<boolean> {
    if (this.reconcileRunning) {
      this.reconcileDirty = true;
      return this.reconcileChain;
    }
    this.reconcileRunning = true;
    this.reconcileChain = this.reconcileLoop();
    return this.reconcileChain;
  }

  private async reconcileLoop(): Promise<boolean> {
    let applied: boolean;
    try {
      do {
        this.reconcileDirty = false;
        applied = await this.reconcileOnce();
      } while (this.reconcileDirty);
    } finally {
      this.reconcileRunning = false;
    }
    return applied;
  }

  /** @returns whether the relay was actually reconciled — true when there
   *  was nothing to apply to (no relay attached, or its supervisor is not
   *  "running"), or the reconcile succeeded; false only when a relay IS
   *  running and the reconcile call itself failed. See reconcileRelay()'s
   *  own comment for the single-flight/dirty chain this runs inside. */
  private async reconcileOnce(): Promise<boolean> {
    if (!this.relay || this.supervisor?.status().state !== "running") return true;
    const generation = this.relayGeneration;
    let feeds: RelayFeed[] = [];
    try {
      const planned = await this.relayFeedsWithAudio();
      feeds = planned.feeds;
      await this.relay.reconcile(feeds);
      this.reportAudio(planned.audio);
      this.notePlanned(planned.audio);
      // Both are facts about the process that was current when this
      // started; a respawn in between gets its own reconcile from the
      // readiness poll.
      if (generation === this.relayGeneration) {
        this.relayProcess.reconciledFeedIds = new Set(feeds.map((f) => f.id));
        this.relayProcess.failedListenPaths = new Set();
        this.relayProcess.answered = true;
      }
      this.sparseOutage.ok("reconcile", Date.now(), (note) => console.log(`[video] reconciling the relay is working again${scrub(note)}`));
      // Poll now rather than at the next tick: the paths this just set up
      // are otherwise missing from lastPaths for up to STATUS_POLL_MS, and a
      // pull feed with no path reads offline, so no screen asks for it. The
      // poll ends in publish(), which only broadcasts a real change, and
      // also catches the connection row up once the readiness poll
      // (relay-lifecycle.ts) stops calling this on its first success.
      void this.pollOnce();
      return true;
    } catch (err) {
      // A relay that rejected some paths still answered, and took every other
      // one: those feeds are given to it, and only the named ones stay 503.
      // The failure is still returned below, so the readiness poll retries.
      if (err instanceof RelayReconcileError && generation === this.relayGeneration) {
        const failed = new Set(err.failedPaths);
        this.relayProcess.reconciledFeedIds = new Set(feeds.filter((f) => !failed.has(f.id)).map((f) => f.id));
        this.relayProcess.failedListenPaths = new Set(err.failedPaths.filter(isReservedFeedId));
        this.relayProcess.answered = true;
        void this.pollOnce();
      }
      // Returned either way: the caller (the readiness poll) retries.
      if (!this.reconcileFailureIsNews()) return false;
      const message = errorMessage(err);
      this.sparseOutage.fail("reconcile", message, Date.now(), (note) => console.warn(`[video] could not reconcile the relay: ${scrubCause(message)}${scrub(note)}`));
      return false;
    }
  }

  /**
   * addFeed/updateFeed/removeFeed's shared tail. The two hooks answer different
   * questions: reconcileRelay() updates an attached relay, the listener lets
   * relay-lifecycle.ts start or stop it. newPushPassword() only reconciles: a
   * rotation adds or removes no relay feed.
   */
  private async notifyFeedsChanged(feedId?: string): Promise<boolean> {
    const applied = await this.reconcileRelay();
    this.feedsChangedListener?.();
    // A camera just given a new address or login, or a feed just gone, should
    // not wait up to a probe interval to say so.
    this.probes.feedsChanged(feedId);
    if (feedId !== undefined) this.probes.feedsChanged(substreamPathName(feedId));
    return applied;
  }

  // ── A push feed's paste-ready address ────────────────────────────────────

  /** A push feed's paste-ready address. `protocolOverride` previews another
   *  protocol's address before Save, writing nothing (default: the saved one).
   *  Ports come from the store, not `attachedPorts`, so it is right with the
   *  relay off. WHIP goes through the proxy on this server's own origin
   *  (video-proxy-routes.ts), never to the relay's loopback listener. `password`
   *  is `<pw>` for SRT/RTMP and `video:<pw>` for WHIP (OBS's Bearer Token). */
  async pushAddress(
    id: string,
    protocolOverride?: PushProtocol,
  ): Promise<{ protocol: PushProtocol; address: string; password: string } | null> {
    if (!FEED_ID_PATTERN.test(id)) return null;
    const { feeds, ports } = await loadFeedsFile();
    const feed = feeds.find((f) => f.id === id);
    if (!feed || feed.source.kind !== "push") return null;
    const pw = await this.pushPassword(feed);
    if (pw === null) {
      await secretsStore.assertWritable(); // the reason, when it is the key or the file
      return null;
    }
    const lan = getLanIp();
    const protocol = protocolOverride ?? feed.source.protocol;
    if (protocol === "srt") {
      return { protocol, address: `srt://${lan}:${ports.srt}?streamid=publish:${id}:video:${pw}`, password: pw };
    }
    if (protocol === "rtmp") {
      return { protocol, address: `rtmp://${lan}:${ports.rtmp}/${id}?user=video&pass=${pw}`, password: pw };
    }
    return { protocol, address: `http://${lan}:${serverPort()}/video/${id}/whip`, password: `video:${pw}` };
  }

  /**
   * Writes a fresh password, reconciles, then kicks the current publisher (a new
   * password does not drop a connected device), only while the supervisor runs.
   * `applied` is false only when a relay runs and the reconcile failed. `kicked`
   * is three-way because "none" covers both nobody publishing and no relay
   * running; only "failed" needs the operator. One summary line, no password.
   */
  async newPushPassword(
    id: string,
  ): Promise<{ protocol: PushProtocol; address: string; password: string; applied: boolean; kicked: KickResult } | null> {
    if (!FEED_ID_PATTERN.test(id)) return null;
    const { feeds } = await loadFeedsFile();
    const feed = feeds.find((f) => f.id === id);
    if (!feed || feed.source.kind !== "push") return null;
    await this.setFeedPassword(id, generatePushPassword());
    const applied = await this.reconcileRelay();

    let kicked: KickResult = "none";
    if (this.relay && this.supervisor?.status().state === "running") {
      try {
        kicked = (await this.relay.kickPublisher(id)) ? "dropped" : "none";
        this.sparseOutage.ok("push-kick", Date.now(), (note) => console.log(`[video] kicking a publisher is working again${scrub(note)}`));
      } catch (err) {
        kicked = "failed";
        const message = errorMessage(err);
        this.sparseOutage.fail("push-kick", message, Date.now(), (note) => console.warn(`[video] could not kick the previous publisher: ${scrubCause(message)}${scrub(note)}`));
      }
    }

    console.log(`[video] ${scrub(feed.name)}: new publish password; ${scrub(KICK_LOG_TEXT[kicked])}`);

    const address = await this.pushAddress(id);
    if (!address) return null; // the feed vanished mid-rotation — nothing left to report against
    return { ...address, applied, kicked };
  }

  // ── Feeds ─────────────────────────────────────────────────────────────

  async addFeed(body: unknown): Promise<Result> {
    const parsed = parseFeedInput(body, this.allowedKinds());
    if (!parsed.ok) return { ok: false, error: parsed.error };

    // A pull or push feed is refused before it is stored while secrets.bin cannot
    // be used: its password cannot be stored, and a password left in its slot by
    // an earlier feed of the same id cannot be read to be cleared. Refused means
    // nothing changed.
    if (parsed.source.kind === "pull" || parsed.source.kind === "push") await secretsStore.assertWritable();

    // The id is chosen, and the feeds counted against MAX_FEEDS, INSIDE the
    // store's queued update, against the list as it stands at that moment.
    // Chosen from a read taken before it, two adds of one name in flight
    // together both saw the same list and both took the same id, and two adds
    // at 199 feeds both passed the cap.
    let feed: VideoFeed | undefined;
    let full = false;
    await videoFeedsStore.update((current) => {
      const feeds = feedsOf(current);
      full = feeds.length >= MAX_FEEDS;
      if (full) return current;
      feed = {
        id: feedIdFor(parsed.name, new Set(feeds.map((f) => f.id))),
        name: parsed.name,
        source: parsed.source,
        ...audioFieldsOf(parsed),
      };
      return { ...current, feeds: [...feeds, feed] };
    });
    if (full) return { ok: false, error: tooManyFeeds(1) };
    if (!feed) throw new Error("[video] the feed store's update never ran");
    const added = feed;

    // The feed is not published until its password is stored, and a failed
    // write takes the feed back out.
    try {
      if ((await this.writeFeedSecret(added.id, undefined, added.source.kind, parsed.password)) === "leftBehind") {
        console.warn(`[video] ${scrub(added.name)}: cleared a password left behind by an earlier feed with the same id`);
      }
    } catch (err) {
      await undoThenRethrow(
        err,
        () => videoFeedsStore.update((current) => ({ ...current, feeds: feedsOf(current).filter((f) => f.id !== added.id) })),
        (why) => console.warn(`[video] ${scrub(added.name)}: its password could not be saved, and taking the feed back out failed, so it is stored without one: ${scrubCause(why)}`),
      );
    }
    await this.publish();
    await this.notifyFeedsChanged(added.id);
    return { ok: true, feed: await this.view(added) };
  }

  async updateFeed(id: string, body: unknown): Promise<Result> {
    // Pattern-checked, then Array.find, never an object key. See feed-id.ts.
    if (!FEED_ID_PATTERN.test(id)) return { ok: false, error: "not-found" };
    const { feeds } = await loadFeedsFile();
    const existing = feeds.find((f) => f.id === id);
    if (!existing) return { ok: false, error: "not-found" };

    // Re-running parseFeedInput keeps a name-only PATCH valid without a second
    // copy of the name rules. A pull feed's stored password stays when the body
    // carries none, except when the address moved to another camera or from an
    // encrypted scheme to a plain one (`movedAway`): the editor sends the old
    // password back as "unchanged", so keeping it would hand it to whatever
    // answers at the new address. Decided before the parse.
    const patched = mergedFeedPatch(existing, body);
    const stored = existing.source.kind === "pull" ? await this.storedPassword(id) : undefined;
    const targetBefore = pullCredentialTarget(existing.source);
    const targetAfter = pullCredentialTarget(patched.source);
    // Refused while secrets.bin cannot be read: the password could not be cleared.
    if (credentialTargetMoved(targetBefore, targetAfter)) await secretsStore.assertWritable();
    const movedAway = stored !== undefined && credentialTargetMoved(targetBefore, targetAfter);
    const parsed = parseFeedInput(patched, this.allowedKinds(), movedAway ? undefined : stored, feedUrlOf(existing.source));
    if (!parsed.ok) return { ok: false, error: parsed.error };

    // The id never changes on update: it is the layout binding's permanent key.
    const feed: VideoFeed = { id, name: parsed.name, source: parsed.source, ...audioFieldsOf(parsed) };

    // The old camera's password is cleared BEFORE the new address is written
    // (the order restore-credentials.ts uses), so the two never sit on disk
    // together. A failed store write puts it back.
    const clearedForMove = movedAway && existing.source.kind === "pull" && feed.source.kind === "pull";
    // Refused up front while secrets.bin is unusable and this would set or clear a password.
    const kindChangesSecret =
      existing.source.kind !== feed.source.kind && [existing.source.kind, feed.source.kind].some((k) => k === "pull" || k === "push");
    if (clearedForMove || kindChangesSecret || parsed.password !== undefined) await secretsStore.assertWritable();
    if (clearedForMove) await this.clearFeedSecret(id);

    // The store write precedes the secret change: a failed write must not leave
    // a secret already changed for a kind the feed on disk does not have.
    try {
      await videoFeedsStore.update((current) => ({
        ...current,
        feeds: feedsOf(current).map((f) => (f.id === id ? feed : f)),
      }));
    } catch (err) {
      if (clearedForMove) {
        await undoThenRethrow(err, () => this.setFeedPassword(id, stored!), (why) =>
          console.warn(`[video] ${scrub(existing.name)}: the edit could not be saved, and putting back the password it cleared failed, so the feed has none: ${scrubCause(why)}`));
      }
      throw err;
    }
    await this.writeFeedSecret(id, existing.source.kind, feed.source.kind, parsed.password);
    if (clearedForMove && parsed.password === undefined) this.logMovedPassword(feed.name, targetBefore, targetAfter);
    await this.forgetMovedRuntime(id, existing.source, feed.source);
    await this.publish();
    await this.notifyFeedsChanged(id);
    return { ok: true, feed: await this.view(feed) };
  }

  /** A feed's secret slot after an add, an edit or an import writes it (feed-secrets.ts has the rule).
   *  The slot is read for a new feed only: an edit that changes no secret never touches secrets.bin. */
  private async writeFeedSecret(id: string, oldKind: VideoSourceKind | undefined, newKind: VideoSourceKind, password: string | undefined): Promise<SecretChange> {
    const held = oldKind === undefined && (await this.storedPassword(id)) !== undefined;
    const change = secretChange(oldKind, newKind, password, held);
    if (typeof change === "object") await this.setFeedPassword(id, change.set);
    else if (change === "mint") await this.setFeedPassword(id, generatePushPassword());
    else if (change !== "keep") await this.clearFeedSecret(id);
    return change;
  }

  /** After an edit or an import: what was remembered of an address that changed describes the old one. */
  private async forgetMovedRuntime(id: string, before: VideoSource, after: VideoSource): Promise<void> {
    if (sourceMoved(before, after)) return this.forgetFeedRuntime(id);
    if (before.kind === "pull" && after.kind === "pull" && before.substreamUrl !== after.substreamUrl) this.forgetPath(substreamPathName(id));
  }

  /** What is remembered of one relay path: its last report, its dial and its B-frames. */
  private forgetPath(path: string): void {
    this.lastPaths.delete(path);
    this.relayProcess.forgetFeed(path);
    this.attachment.forgetFeed(path);
    // An open outage would swallow the new address's first failure.
    this.dialOutage.forget(path);
    this.proxyOutage.forget(path);
  }

  /**
   * Drops everything this process remembers about one feed's runtime. Called for
   * a removed feed, and when a feed's kind or address changed.
   */
  private async forgetFeedRuntime(id: string): Promise<void> {
    // A re-added feed mints the same id, so every per-feed Map, outage and
    // episode log is dropped: nothing remembered describes the new feed.
    this.forgetPath(id);
    this.forgetPath(substreamPathName(id));
    this.lastLoggedState.delete(id);
    this.audio.forget(id);
    this.playbackHealth.forgetFeed(id);
    this.struggleLog.forgetFeed(id);
    this.lagLog.forgetFeed(id);
    // Re-derived because nothing else would refresh them: the cache and the
    // expiry timer still describe the forgotten pairs.
    const forgottenAt = Date.now();
    this.cachedScreens = this.playbackHealth.snapshot(forgottenAt);
    this.armScreenExpiry(forgottenAt);
    await this.forgetSeenSafely(id);
  }

  async removeFeed(id: string): Promise<boolean> {
    // Same check as updateFeed, and the same reason: an id this shape never
    // mints, so it can only ever equal a feed that got into the store some
    // other way (a hand-edited or restored file). Refusing it here keeps the
    // two mutating routes agreeing on what a feed id is, instead of DELETE
    // quietly accepting what PATCH would refuse.
    if (!FEED_ID_PATTERN.test(id)) return false;
    const { feeds } = await loadFeedsFile();
    if (!feeds.some((f) => f.id === id)) return false;

    // Refused before the feed goes while secrets.bin cannot be read: its slot
    // cannot be cleared, and a feed made later under the same id would inherit it.
    await secretsStore.assertWritable();
    await videoFeedsStore.update((current) => ({ ...current, feeds: feedsOf(current).filter((f) => f.id !== id) }));
    if (Object.keys(await secretsStore.getSecrets(feedSecretSlot(id))).length > 0) await this.clearFeedSecret(id);
    await this.forgetFeedRuntime(id);
    // A feed put back under a reserved id is the same warning again, not a repeat.
    this.reservedIdLogged.delete(id);
    await this.publish();
    await this.notifyFeedsChanged(id);
    return true;
  }

  // ── Moving feeds between servers ───────────────────────────────────────

  /** How many times this process has written each feed's secret. Every write
   *  goes through the three helpers below, so the review fingerprint can tell
   *  a password changed since the review without the password itself ever
   *  being hashed. Never deleted: a feed removed and re-added with a new
   *  password must still read as changed. */
  private readonly secretRevision = new Map<string, number>();

  private bumpSecretRevision(id: string): void {
    this.secretRevision.set(id, (this.secretRevision.get(id) ?? 0) + 1);
  }

  private async setFeedPassword(id: string, password: string): Promise<void> {
    await secretsStore.setSecret(feedSecretSlot(id), "password", password);
    this.bumpSecretRevision(id);
  }

  private async clearFeedSecret(id: string): Promise<void> {
    await secretsStore.clearSecrets(feedSecretSlot(id));
    this.bumpSecretRevision(id);
  }

  /** The line for a pull feed whose stored password was cleared because its
   *  address moved off the camera, or the encryption, it was entered for.
   *  updateFeed and the import both say it here, so they say it the same way. */
  private logMovedPassword(name: string, before: CredentialTarget | null, after: CredentialTarget | null): void {
    console.warn(
      `[video] ${scrub(name)}: cleared the stored password: its address changed from ` +
        `${scrub(describeTarget(before))} to ${scrub(describeTarget(after))}, and it is never sent to an ` +
        "address it was not entered for. Enter it again if the new address needs one.",
    );
  }

  private async restoreFeedSecrets(id: string, previous: Record<string, string>): Promise<void> {
    await secretsStore.setSecrets(feedSecretSlot(id), previous);
    this.bumpSecretRevision(id);
  }

  /** A feed's stored password, or undefined — the secret slot's one field. */
  private async storedPassword(id: string): Promise<string | undefined> {
    return (await secretsStore.getSecrets(feedSecretSlot(id))).password || undefined;
  }

  /**
   * `GET /api/video/export`: the video feeds file. `feedIds` is the raw
   * `?feeds=` value (null for every feed). Passwords come from the secrets
   * store and only when asked for; none is minted for the file.
   */
  async exportBundle(
    feedIds: string | null,
    ports: boolean,
    passwords: boolean,
  ): Promise<{ ok: true; bundle: VideoFeedsBundle } | { ok: false; error: string }> {
    const file = await loadFeedsFile();
    const ids = parseFeedIds(feedIds, new Set(file.feeds.map((f) => f.id)));
    if (!ids.ok) return ids;
    const bundle = await buildVideoBundle(file, { feeds: ids.ids, ports, passwords }, (id) => this.storedPassword(id));
    return { ok: true, bundle };
  }

  /** `POST /api/video/import/preview`: each feed in the file against what is here. */
  async previewImport(raw: unknown): Promise<{ ok: true; preview: ImportPreview } | { ok: false; error: string }> {
    const here = await loadFeedsFile();
    let bundle: VideoFeedsBundle;
    try {
      bundle = assertVideoBundle(raw, here.ports);
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
    const plans = await planImport(bundle, here.feeds, (id) => this.storedPassword(id), this.allowedKinds());
    const preview = buildPreview(bundle, plans, here);
    const local = new Map(here.feeds.map((f) => [f.id, f]));
    for (const f of preview.feeds) f.here = reviewFingerprint(local.get(f.id), this.secretRevision.get(f.id) ?? 0);
    return { ok: true, preview };
  }

  /**
   * `POST /api/video/import`: lands the file's feeds under their own ids.
   *
   * Never removes a feed and never touches the integration switch. All feed
   * changes are ONE store update; the secrets follow, and a secret write that
   * fails takes the feed changes (and any secret already written) back out
   * and throws, so a failed import never reads as a partial success. The relay
   * hears about it once, at the end.
   */
  async importFeeds(body: unknown): Promise<{ ok: true; report: ImportReport } | { ok: false; error: string }> {
    const req = (isRecord(body) ? body : {});
    if (req.ports !== undefined && typeof req.ports !== "boolean") return { ok: false, error: "ports must be true or false." };
    // A Map, never an object keyed by what the body supplied.
    const choices = new Map<string, ImportChoice>();
    if (req.choices !== undefined) {
      if (typeof req.choices !== "object" || req.choices === null || Array.isArray(req.choices)) {
        return { ok: false, error: "choices must be an object of feed id to replace or keep." };
      }
      for (const [id, choice] of Object.entries(req.choices)) {
        if (choice !== "replace" && choice !== "keep") return { ok: false, error: `The choice for ${id.slice(0, 40)} must be replace or keep.` };
        choices.set(id, choice);
      }
    }
    // What each feed was when the operator reviewed it. A Map for the same reason.
    const expect = new Map<string, string>();
    if (req.expect !== undefined) {
      if (typeof req.expect !== "object" || req.expect === null || Array.isArray(req.expect)) {
        return { ok: false, error: "expect must be an object of feed id to the preview's here fingerprint." };
      }
      for (const [id, here] of Object.entries(req.expect)) {
        if (typeof here !== "string" || !FINGERPRINT_FORMAT.test(here)) {
          return { ok: false, error: `The expected fingerprint for ${id.slice(0, 40)} is not one the preview gave.` };
        }
        expect.set(id, here);
      }
    }
    let bundle: VideoFeedsBundle;
    try {
      bundle = assertVideoBundle(req.bundle, (await loadFeedsFile()).ports);
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }

    const before = await loadFeedsFile();
    const seen = new Map(before.feeds.map((f) => [f.id, f]));
    const plans = await planImport(bundle, before.feeds, (id) => this.storedPassword(id), this.allowedKinds());
    // Each reviewed feed's fingerprint now, against the one its review showed.
    const movedOn = new Set<string>();
    for (const [id, reviewed] of expect) {
      if (reviewFingerprint(seen.get(id), this.secretRevision.get(id) ?? 0) !== reviewed) movedOn.add(id);
    }

    // A pull feed the file moves to another camera loses the old camera's
    // password before the new address is written, for the reason updateFeed
    // gives. Worked out from `seen`, which the plans were built from; a feed
    // the write below then leaves alone, or a write that fails, gets its
    // password back.
    // Refused before anything is written while secrets.bin cannot be read: the
    // passwords this import sets, clears or leaves on a moved address cannot be.
    await secretsStore.assertWritable();
    const clearedForMove = new Map<string, { password: string; before: CredentialTarget | null; after: CredentialTarget | null }>();
    for (const plan of plans) {
      const id = plan.preview.id;
      const prior = seen.get(id);
      if (!plan.parsed || plan.preview.status !== "differs" || (choices.get(id) ?? "replace") === "keep" || movedOn.has(id)) continue;
      if (prior?.source.kind !== "pull" || plan.parsed.source.kind !== "pull") continue;
      const before = pullCredentialTarget(prior.source);
      const after = pullCredentialTarget(plan.parsed.source);
      const password = await this.storedPassword(id);
      if (password === undefined || !credentialTargetMoved(before, after)) continue;
      clearedForMove.set(id, { password, before, after });
      await this.clearFeedSecret(id);
    }
    const restoreCleared = async (keep: (id: string) => boolean) => {
      for (const [id, { password }] of clearedForMove) if (!keep(id)) await this.setFeedPassword(id, password);
    };

    interface Landed { plan: FeedPlan; outcome: "added" | "replaced" | "kept" | "same"; prior?: VideoFeed }
    const landed: Landed[] = [];
    const changed: { name: string; reason: string }[] = [];
    let adds = 0;
    try {
      await videoFeedsStore.update((current) => {
        landed.length = 0;
        changed.length = 0;
        const feeds = feedsOf(current);
        const byId = new Map(feeds.map((f) => [f.id, f]));
        const next = [...feeds];
        for (const plan of plans) {
          if (!plan.parsed) continue;
          const { id } = plan.preview;
          const prior = byId.get(id);
          // The plan was built from `seen`. A feed that is not what the plan saw
          // (edited, added or deleted since) is left alone: the operator reviewed
          // something else, and a delete must never turn into an add.
          if (!sameFeed(seen.get(id), prior) || movedOn.has(id)) {
            changed.push({ name: plan.preview.name, reason: CHANGED_SINCE_REVIEW });
            continue;
          }
          const feed: VideoFeed = { id, name: plan.parsed.name, source: plan.parsed.source, ...audioFieldsOf(plan.parsed) };
          if (!prior) {
            next.push(feed);
            landed.push({ plan, outcome: "added" });
          } else if (plan.preview.status === "same") {
            landed.push({ plan, outcome: "same", prior });
          } else if ((choices.get(id) ?? "replace") === "keep") {
            landed.push({ plan, outcome: "kept", prior });
          } else {
            next[next.findIndex((f) => f.id === id)] = feed;
            landed.push({ plan, outcome: "replaced", prior });
          }
        }
        // Replacing what is here never adds; only new feeds count toward the cap, on the list as it stands.
        adds = next.length - feeds.length;
        if (adds > 0 && next.length > MAX_FEEDS) {
          landed.length = 0;
          return current;
        }
        // Nothing to write: hand back the object it was given, which the store reads as "no change".
        if (!landed.some((l) => l.outcome === "added" || l.outcome === "replaced")) return current;
        return { ...current, feeds: next };
      });
    } catch (err) {
      await undoThenRethrow(err, () => restoreCleared(() => false), (why) =>
        console.warn(`[video-import] import failed, and putting back the passwords cleared for moved feeds failed, so some feeds have none: ${scrubCause(why)}`));
    }
    if (landed.length === 0 && adds > 0) {
      await restoreCleared(() => false);
      return { ok: false, error: tooManyFeeds(adds) };
    }
    // A feed the write left alone (changed on this server since the review)
    // keeps the password it had.
    await restoreCleared((id) => landed.some((l) => l.outcome === "replaced" && l.plan.preview.id === id));

    // Secrets. Each one's previous slot is remembered first, so a failure can put it back.
    const undo: Array<() => Promise<void>> = [];
    const newPushPasswords: string[] = [];
    const passwordsCleared: string[] = [];
    const passwordsLeftBehind: string[] = [];
    let passwordsWritten = 0;
    try {
      for (const { plan, outcome, prior } of landed) {
        if (outcome !== "added" && outcome !== "replaced") continue;
        const { id } = plan.preview;
        const parsed = plan.parsed!;
        const slot = feedSecretSlot(id);
        const moved = clearedForMove.get(id);
        const stored = await secretsStore.getSecrets(slot);
        // What a failure puts back is what the feed had before this import,
        // the password cleared above for a move included.
        const previous = moved ? { ...stored, password: moved.password } : stored;
        undo.push(() => this.restoreFeedSecrets(id, previous));
        const change = await this.writeFeedSecret(id, prior?.source.kind, parsed.source.kind, parsed.password);
        if (typeof change === "object") passwordsWritten++;
        else if (change === "mint") newPushPasswords.push(parsed.name);
        else if (change === "leftBehind") passwordsLeftBehind.push(parsed.name);
        else if (change === "keep" && moved) {
          // Kept, but a pull feed now on another camera lost the old one's above.
          this.logMovedPassword(parsed.name, moved.before, moved.after);
          passwordsCleared.push(parsed.name);
        }
      }
    } catch (err) {
      const failed: string[] = [];
      for (const restore of undo.reverse()) {
        try { await restore(); } catch (undoErr) { failed.push(errorMessage(undoErr)); }
      }
      const added = new Set(landed.filter((l) => l.outcome === "added").map((l) => l.plan.preview.id));
      const replaced = new Map(landed.filter((l) => l.outcome === "replaced").map((l) => [l.plan.preview.id, l.prior!]));
      try {
        await videoFeedsStore.update((current) => ({
          ...current,
          feeds: feedsOf(current).filter((f) => !added.has(f.id)).map((f) => replaced.get(f.id) ?? f),
        }));
      } catch (undoErr) {
        failed.push(errorMessage(undoErr));
      }
      // The caller gets the failure; the log gets the outcome of the rollback too.
      const line = failed.length
        ? `import failed and could not restore: ${errorMessage(err)} (restore: ${failed.join("; ")})`
        : `import failed, nothing was changed: ${errorMessage(err)}`;
      console.error(`[video-import] ${scrub(line)}`);
      if (failed.length) {
        throw new Error(`${errorMessage(err)} (and the previous state could not be fully restored: ${failed.join("; ")})`, { cause: err });
      }
      throw err;
    }

    // Said only once the secrets landed: a rolled-back import put these back.
    for (const name of passwordsLeftBehind) {
      console.warn(`[video] ${scrub(name)}: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed`);
    }
    const names = (o: Landed["outcome"]): string[] =>
      landed.filter((l) => l.outcome === o).map((l) => (o === "kept" || o === "same" ? l.prior!.name : l.plan.parsed!.name));
    const report: ImportReport = {
      added: names("added"),
      addedIds: landed.filter((l) => l.outcome === "added").map((l) => l.plan.preview.id),
      replaced: names("replaced"),
      kept: names("kept"),
      same: names("same"),
      skipped: [
        ...plans.filter((p) => !p.parsed).map((p) => ({ name: p.preview.name, reason: p.preview.error ?? "Not usable here." })),
        ...changed,
      ],
      newPushPasswords,
      passwordsCleared,
      passwordsLeftBehind,
      passwordsWritten,
      portsApplied: false,
    };

    if (report.added.length + report.replaced.length > 0) {
      // A replaced feed that now points somewhere else is a new source, as in updateFeed().
      for (const { plan, outcome, prior } of landed) {
        if (outcome === "replaced") await this.forgetMovedRuntime(plan.preview.id, prior!.source, plan.parsed!.source);
      }
      await this.publish();
      await this.notifyFeedsChanged();
    }

    // Last: a ports change restarts a running relay, and it should come back up
    // on feeds that are already saved. The feeds are in either way, so a ports
    // failure is reported, not thrown: a save that fails (a full disk) as much
    // as a refusal.
    if (req.ports === true && bundle.ports && !samePorts(bundle.ports, (await loadFeedsFile()).ports)) {
      try {
        const r = await this.setPorts(bundle.ports);
        if (r.ok) report.portsApplied = true;
        else report.portsError = r.error;
      } catch (err) {
        report.portsError = errorMessage(err);
      }
    }

    const skippedText = report.skipped.length
      ? `; skipped ${report.skipped.map((k) => `"${k.name}" (${k.reason})`).join(", ")}`
      : "";
    // Built whole, then scrubbed whole: the feed names and reasons in it came out of the file.
    const summary =
      `added ${report.added.length}, replaced ${report.replaced.length}, kept ${report.kept.length}, ` +
      `same ${report.same.length}, skipped ${report.skipped.length}` +
      (report.passwordsWritten ? `, wrote ${plural(report.passwordsWritten, "password")}` : "") +
      (report.newPushPasswords.length ? `, made ${plural(report.newPushPasswords.length, "new publish password")}` : "") +
      (report.passwordsCleared.length ? `, cleared ${plural(report.passwordsCleared.length, "password")} whose address changed` : "") +
      (passwordsLeftBehind.length ? `, cleared ${plural(passwordsLeftBehind.length, "password")} left under a new feed's id` : "") +
      (report.portsApplied ? ", applied relay ports" : "") +
      (report.portsError ? `, could not apply relay ports: ${report.portsError}` : "") +
      skippedText;
    console.log(`[video-import] ${scrub(summary)}`);
    return { ok: true, report };
  }

  /** The layouts bound to a feed; null when there is no such feed. */
  async usage(id: string): Promise<{ viewId: string; name: string }[] | null> {
    if (!(await loadFeedsFile()).feeds.some((f) => f.id === id)) return null;
    const out: { viewId: string; name: string }[] = [];
    for (const v of await viewsStore.load()) {
      if (!v.layout) continue;
      let uses = false;
      walkLayoutObjects(v.layout.objects, (o) => {
        // Read structurally: a view written by a newer build may carry object
        // types, or config fields, this one does not know.
        const c = o.config as { type: string; feedId?: unknown };
        if (c.type === "video" && c.feedId === id) uses = true;
      });
      if (uses) out.push({ viewId: v.id, name: v.name });
    }
    return out;
  }

  // ── Screen health, fed by the presence heartbeat ─────────────────────────

  /**
   * A presence heartbeat's `video` field, already refusal-checked whole by the
   * caller. `outputId` is checked against the real outputs, so an unclaimed tab
   * cannot seed an entry nothing clears; a report naming an unknown feed is
   * dropped alone. Fire-and-forget: a report that cannot be recorded must not
   * fail the heartbeat. A failure logs once per outage per screen.
   */
  recordPlaybackReports(outputId: string, reports: VideoPlaybackReport[], now = Date.now()): void {
    const output = stageController.getOutputs().find((o) => o.id === outputId);
    if (!output) return;
    const recording = this.recordPlaybackReportsAsync(outputId, reports, now).then(
      () => {
        this.playbackRecordOutage.ok(outputId, now, (note) => console.log(`[video] recording ${scrub(output.name)}'s playback reports is working again${scrub(note)}`));
      },
      (err: unknown) => {
        const message = errorMessage(err);
        this.playbackRecordOutage.fail(outputId, message, now, (note) => console.warn(`[video] could not record ${scrub(output.name)}'s playback report: ${scrubCause(message)}${scrub(note)}`));
      },
    );
    void this.background.track(recording);
  }

  /**
   * recordPlaybackReports()'s body, split out to await. The feed filter reads
   * the store, not `this.snapshot`: removeFeed() forgets before it publishes, and
   * a heartbeat in that gap would re-seed the pair just removed. Publishes only
   * when record() says something changed; re-arms the expiry timer every call.
   */
  private async recordPlaybackReportsAsync(outputId: string, reports: VideoPlaybackReport[], now: number): Promise<void> {
    const { feeds } = await loadFeedsFile();
    const knownFeedIds = new Set(feeds.map((f) => f.id));
    const filtered = reports.filter((r) => knownFeedIds.has(r.feedId));
    const changed = this.playbackHealth.record(outputId, filtered, now);
    if (changed) {
      this.cachedScreens = this.playbackHealth.snapshot(now);
      this.logPlaybackFlips(now);
      void this.publish();
    }
    this.armScreenExpiry(now);
  }

  /**
   * (Re-)arms the one expiry timer to playbackHealth.nextExpiryAt(), clearing any
   * older deadline. Unref'd: never what keeps the process alive.
   */
  private armScreenExpiry(now: number): void {
    this.screenExpiryTimer = cleared(this.screenExpiryTimer);
    const nextAt = this.playbackHealth.nextExpiryAt(now);
    if (nextAt === null) return; // nothing held — no timer, per its own contract
    const timer = armTimeout(() => this.onScreenExpiry(), Math.max(0, nextAt - now));
    timer.unref();
    this.screenExpiryTimer = timer;
  }

  /** The expiry timer's handler: a pair aged out or a sticky flag cleared with no
   *  heartbeat to notice. Publishes unconditionally; publish() diffs. */
  private onScreenExpiry(): void {
    this.screenExpiryTimer = null;
    const now = Date.now();
    this.cachedScreens = this.playbackHealth.tick(now);
    this.logPlaybackFlips(now);
    void this.publish();
    this.armScreenExpiry(now);
  }

  /**
   * recordPlaybackReportsAsync()'s and onScreenExpiry()'s shared log driver.
   * Logs the flip only, compared by episode id: one record() call can clear and
   * re-flag a pair, and both must log. A struggling pair that just ages out logs
   * nothing. Entries are pruned to the live keys; removeFeed() prunes too.
   */
  private logPlaybackFlips(now: number): void {
    const after = this.playbackHealth.snapshot(now);
    const afterKeys = new Set(after.map((h) => pairKey(h.outputId, h.feedId)));
    this.struggleLog.prune(afterKeys);
    this.lagLog.prune(afterKeys);

    const outputs = stageController.getOutputs();
    const screenName = (id: string) => outputs.find((o) => o.id === id)?.name ?? id;
    const feedName = (id: string) => this.snapshot.feeds.find((f) => f.id === id)?.name ?? id;

    for (const health of after) {
      const key = pairKey(health.outputId, health.feedId);
      const name = screenName(health.outputId);
      const feed = feedName(health.feedId);

      this.struggleLog.note(key, this.playbackHealth.episodeIdFor(health.outputId, health.feedId), {
        started: () => {
          const peak = health.episode ?? { droppedInWindow: health.droppedInWindow, decodedInWindow: health.decodedInWindow, stallsInWindow: health.stallsInWindow };
          console.log(
            `[video] ${scrub(name)} is struggling with ${scrub(feed)}: ` +
              `dropped ${scrub(peak.droppedInWindow)} frames for ${scrub(peak.decodedInWindow)} decoded, ${scrub(peak.stallsInWindow)} stalls in the last minute`,
          );
        },
        ended: () => console.log(`[video] ${scrub(name)} is playing ${scrub(feed)} smoothly again`),
      });

      this.lagLog.note(key, this.playbackHealth.laggingEpisodeIdFor(health.outputId, health.feedId), {
        started: () => {
          const ms = health.laggingEpisode?.jitterBufferMs ?? health.jitterBufferMsInWindow ?? 0;
          console.log(
            `[video] ${scrub(name)} is lagging on ${scrub(feed)}: ` +
              `holding ${scrub((ms / 1000).toFixed(1))} s in its own buffer. ${scrub(LAGGING_ADVICE)}`,
          );
        },
        ended: () => console.log(`[video] ${scrub(name)} is no longer lagging on ${scrub(feed)}`),
      });
    }
  }
}

export const videoService = new VideoService();

addSubscriptionListener(() => videoService.subscriptionsChanged());
