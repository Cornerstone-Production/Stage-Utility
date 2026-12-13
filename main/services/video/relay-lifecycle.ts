// main/services/video/relay-lifecycle.ts — getting a MediaMTX relay running
// when video is switched on and at least one feed needs it, and taking it
// away again.
//
// video-service.ts owns the relay ONCE it exists: attachRelay/detachRelay,
// polling its paths, reconciling on every feed change. This module owns
// getting it there and taking it away — the binary (acquire.ts), the port
// check (port-check.ts), the config file (mediamtx-config.ts), the
// supervisor (supervisor.ts), and reacting to an enable/disable flip, a feed
// appearing or disappearing, or a ports save. integration-manager.ts drives
// it through setEnabled(); the manager's own row is driven back through
// setConnectionListener(), but the MAPPING from a RelayStatus to that row
// lives in exactly one place — relayConnectionState() below, fed by
// video-service.ts's own setRelayStatusListener() hook, called on every
// publish(). That is deliberate: video-service's status POLL can discover
// "the relay stopped answering" (and recover from it) with no supervisor
// event of its own to hang a report on, and the integration row has to learn
// that the same way the Video feeds page's own status line does — from the
// one published RelayStatus, not from a second, independently-triggered copy
// of the same judgement.
//
// Every dependency is injected (constructor default: the real ones), so the
// whole start/stop sequence is testable with fakes — the real download only
// ever happens on the machine where video is actually switched on.
//
// Every public entry point (setEnabled, feedsChanged, portsChanged) returns
// at once: the actual start/stop sequence — the download above all — runs
// in the background and reports itself through the relay status and the
// connection row. A caller that awaited the full sequence used to make
// integration-manager.ts's boot wait up to five minutes for a first-ever
// download, and made the switch's own HTTP request outlive the renderer's
// timeout. Internally, every call is still serialized through one chain, so
// a feed removed the instant the switch is flicked is never raced against
// the flick itself.

import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

import { errorMessage } from "../errors.js";
import { getLanIp } from "../lan-ip.js";
import { OutageLog } from "../repeat-log.js";
import { scrub, scrubCause } from "../scrub.js";
import { armTimeout, cleared } from "../timers.js";
import type { ConnectionState } from "../../types/integrations.js";
import type { RelayFailureKind, RelayStatus, VideoPorts } from "../../types/video.js";
import { atomicWrite } from "../write-queue.js";
import { ensureBinary, relayDir, type EnsureBinaryOptions } from "./acquire.js";
import { loadFeedsFile } from "./feed-store.js";
import { findFfmpeg } from "./ffmpeg-system.js";
import { InFlight } from "./in-flight.js";
import { relayConfig } from "./mediamtx-config.js";
import { MediaMtxRelay } from "./mediamtx-relay.js";
import { MEDIAMTX_VERSION } from "./mediamtx-pin.js";
import { holderPhrase } from "../port-holder.js";
import { busyPorts, type BusyPort } from "./port-check.js";
import { relayUsers } from "./reconcile-plan.js";
import type { VideoRelay } from "./relay.js";
import { RelaySupervisor, restartDelayMs, stopLeftoverRelay, type LeftoverResult, type SupervisorStatus } from "./supervisor.js";
import { RTSP_OFF, videoService, type RelayRtsp, type RelaySupervisorLike } from "./video-service.js";

/** RelayStatus -> the integration manager's connection state, in exactly one
 *  place (see the file header). Exported and pure, so the mapping itself is
 *  tested without a supervisor, a binary or a network call anywhere near it.
 *  `running` shows no version at all until one is genuinely known — a
 *  supervisor mid-spawn, its banner not yet read, must never read as
 *  "connected: MediaMTX " with nothing after it. */
export function relayConnectionState(relay: RelayStatus): { state: ConnectionState; message: string | null } {
  switch (relay.state) {
    case "off":
      return { state: "disconnected", message: null };
    case "downloading": {
      const pct = relay.totalBytes > 0 ? Math.round((relay.receivedBytes / relay.totalBytes) * 100) : 0;
      return { state: "connecting", message: `Downloading MediaMTX ${MEDIAMTX_VERSION} (${pct}%)` };
    }
    case "starting":
      return { state: "connecting", message: "Starting the relay" };
    case "running":
      return { state: "connected", message: relay.version ? `MediaMTX ${relay.version}` : null };
    case "failing":
      return { state: "error", message: relay.reason };
  }
}

/** onProgress fires once per network chunk — several times a second on a
 *  fast link. Throttled to this so a 27 MB download does not turn into a
 *  video:state broadcast, and a feed-store re-read, on every chunk. */
const DOWNLOAD_PROGRESS_THROTTLE_MS = 500;

/** How much of a pre-launch failure's reason, and of where to place the
 *  archive by hand, reaches the log. */
const LOG_REASON_MAX = 1_000;

/**
 * RelaySupervisorLike (video-service.ts) plus the two lifecycle methods
 * video-service.ts never calls itself — it only ever receives an
 * ALREADY-STARTED supervisor through attachRelay(), and the start/stop
 * sequence ("supervisor.start(...)", "supervisor.stop(), then await
 * videoService.detachRelay()") makes THIS class the one caller of both. A
 * real RelaySupervisor satisfies this structurally, same as RelaySupervisorLike.
 */
export interface RelayLifecycleSupervisor extends RelaySupervisorLike {
  /** `beforeRespawn` rewrites the config before every respawn after an
   *  exit — see supervisor.ts's respawn(). */
  start(binary: string, configPath: string, beforeRespawn?: () => Promise<void>): Promise<void>;
  stop(): Promise<void>;
}

export interface RelayLifecycleDeps {
  loadFeedsFile: typeof loadFeedsFile;
  /** A relay left over from the last run of this server, stopped — see
   *  supervisor.ts's stopLeftover. */
  stopLeftover: (binary: string) => Promise<LeftoverResult>;
  ensureBinary: (opts?: EnsureBinaryOptions) => ReturnType<typeof ensureBinary>;
  busyPorts: (ports: VideoPorts, rtsp: boolean) => Promise<BusyPort[]>;
  /** Whether the relay should listen for RTSP on loopback: true when this server
   *  has a usable ffmpeg, which is what the `-listen` paths run. */
  listenCapable: () => Promise<boolean>;
  makeSupervisor: () => RelayLifecycleSupervisor;
  makeRelay: (apiPort: number, apiPassword: string) => VideoRelay;
}

export const REAL_DEPS: RelayLifecycleDeps = {
  loadFeedsFile,
  stopLeftover: stopLeftoverRelay,
  ensureBinary,
  busyPorts,
  listenCapable: async () => (await findFfmpeg()).ok,
  // startRelay() has just run stopLeftover above.
  makeSupervisor: () => new RelaySupervisor({ leftoverCheckedByCaller: true }),
  makeRelay: (apiPort, apiPassword) => new MediaMtxRelay(apiPort, apiPassword),
};

/** The one busy port named in a failing reason — every one of the six is
 *  checked, but an operator fixes one collision at a time. Two wordings: the
 *  status, which any LAN client reads, names the program only; the server
 *  log also names its pid (port-holder.ts's holderPhrase). */
function busyPortReason(busy: BusyPort[]): { reason: string; logReason: string } {
  const first = busy[0]!;
  return {
    reason: `Port ${first.port} is in use by ${holderPhrase(first.holder, "lan")}.`,
    logReason: `Port ${first.port} is in use by ${holderPhrase(first.holder, "log")}.`,
  };
}

/** mediamtx.yml, from the feeds and push passwords as they stand now. 0o600,
 *  as secrets.ts's own atomicWrite() calls write: it holds every push feed's
 *  live publish password and the API password in the clear. */
async function writeRelayConfig(configPath: string, ports: VideoPorts, apiPassword: string, rtsp: boolean): Promise<void> {
  const feeds = await videoService.relayFeeds();
  const config = relayConfig({ ports, lanIp: getLanIp(), users: relayUsers(feeds, apiPassword), rtsp });
  await fsp.mkdir(path.dirname(configPath), { recursive: true });
  await atomicWrite(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
}

export class RelayLifecycle {
  private readonly deps: RelayLifecycleDeps;
  private onConn: ((state: ConnectionState, message: string | null) => void) | null = null;

  private enabled = false;
  /** True from the moment startRelay() is called until either a supervisor
   *  exists (this.supervisor !== null) or the attempt has failed and a retry
   *  is scheduled — see isUp()'s own comment. */
  private starting = false;
  private supervisor: RelayLifecycleSupervisor | null = null;
  /** The supervisor's last stop() rejected: it is still ours, and is stopped
   *  again before anything else starts (see stopRelay). */
  private stopFailed = false;
  /** The ports the CURRENT supervisor was started with — for the readiness
   *  poll's own "relay started" log line. Not threaded through every call
   *  as a parameter: the poll is armed from two places (a fresh start, and
   *  a respawn's "running", handed on by video-service.ts) and both already
   *  know it by the time they need it. */
  private currentPorts: VideoPorts | null = null;
  /** Whether ffmpeg was usable when the CURRENT supervisor started (not whether RTSP is bound: see startRelay). */
  private currentCapable: boolean | null = null;
  /** The busy-RTSP-port reason last logged, so a retry does not repeat it. */
  private loggedRtspBlock: string | null = null;
  /** Pre-supervisor failure backoff (a busy port, a failed download, a
   *  config write that could not be written) — reset once those checks pass
   *  and a supervisor is created; the supervisor's OWN crash-loop backoff
   *  (supervisor.ts's own `attempt`) is separate and none of this class's
   *  business. */
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private readinessTimer: NodeJS.Timeout | null = null;
  /** Readiness ticks started and not yet finished, for whenIdle(). A set:
   *  a stopped run's tick can still be inside its reconcile when the next
   *  run starts one. */
  private readonly readinessTicks = new InFlight();
  /** Bumped by stopReadinessPoll(): a readiness tick that was waiting on its
   *  reconcile when the poll stopped finds it moved on, and neither re-arms
   *  nor keeps the next poll from starting. */
  private readinessRun = 0;
  /** Whether a poll of the current run is armed or has a tick in flight. */
  private readinessPolling = false;
  /** Set once the started-relay log line has fired for the current relay
   *  process — reset by startRelay() and by every respawn's "running", so
   *  the log follows each exit line with the process that replaced it. */
  private loggedStartedThisRun = false;
  /** One failure, one line, one recovery line — for everything that can go
   *  wrong before any supervisor exists (a busy port, a failed download, a
   *  config write that could not be written), and for a step or a stop that
   *  fails while one does. Three keys, each closed by its own next success:
   *  "relay-prelaunch" once startRelay() reaches the supervisor,
   *  "relay-step" by the next step that runs to the end (stepSucceeded),
   *  "relay-stop" by the next supervisor.stop() that resolves. All three are
   *  forgotten when the desire to run goes away entirely. */
  private readonly prelaunchOutage = new OutageLog(0);
  /** Serializes setEnabled()/feedsChanged()/portsChanged()/the retry timer
   *  through one chain, so two calls landing close together (a feed removed
   *  right as the switch is flicked, say) are never interleaved mid-async —
   *  each one's own `wantRunning`/`isUp()` reads are only ever true for the
   *  state as it stood once every earlier call had fully settled. Never
   *  awaited by a PUBLIC caller (see the file header) — only chained onto
   *  internally, so the actual work always runs in order without ever
   *  making setEnabled()/feedsChanged()/portsChanged() block on it. */
  private chain: Promise<void> = Promise.resolve();

  constructor(deps: RelayLifecycleDeps = REAL_DEPS) {
    this.deps = deps;
  }

  setConnectionListener(cb: (state: ConnectionState, message: string | null) => void): void {
    this.onConn = cb;
  }

  private report(state: ConnectionState, message: string | null): void {
    this.onConn?.(state, message);
  }

  /** video-service.ts's setRelayStatusListener hook — the ONE place a
   *  published RelayStatus becomes the integration manager's connection row.
   *  Public because it is wired from a callback registered outside this
   *  class (module scope in production, a test's own `activate()` in
   *  relay-lifecycle.test.ts). */
  handleRelayStatus(relay: RelayStatus): void {
    const { state, message } = relayConnectionState(relay);
    this.report(state, message);
  }

  /** True while the relay is up, coming up, or a supervisor is holding a
   *  failing/backoff state on our behalf — i.e. while there is something for
   *  a "stop" to undo. `starting` covers the window before any supervisor
   *  exists (ensureBinary, the port check, writing the config); `supervisor
   *  !== null` covers everything after supervisor.start() succeeds,
   *  including its own "failing" backoff — that supervisor is still ours to
   *  stop. Does NOT cover a pre-supervisor failure's own backoff wait (no
   *  supervisor, `starting` already false) — callers that also care about
   *  THAT check `this.retryTimer` themselves; folding it in here made
   *  isUp() true for a state startRelay() itself does not consider "up",
   *  which is a different question than "is there a pending retry to
   *  cancel". */
  private isUp(): boolean {
    return this.starting || this.supervisor !== null;
  }

  private async hasRelayFeeds(): Promise<boolean> {
    const { feeds } = await this.deps.loadFeedsFile();
    return feeds.some((f) => f.source.kind === "pull" || f.source.kind === "push");
  }

  /** Resolves once the chain, every readiness tick in flight, and the
   *  publishes and settles they set off in the video service have all
   *  finished, including any of them started while waiting. Not covered: a
   *  retry or readiness timer not yet fired, and the status poll a successful
   *  reconcile starts (polls are not tracked anywhere; video-service.ts only
   *  guards against two at once). Rejects only if the chain does, which
   *  takes stepFailed() itself throwing. For the caller that needs a step's
   *  effects to have landed: a start reads the feed file and a secrets key,
   *  and no count of event-loop turns covers how long that takes under load. */
  async whenIdle(): Promise<void> {
    for (;;) {
      const chain = this.chain;
      await chain;
      await this.readinessTicks.whenIdle();
      await videoService.whenBackgroundIdle();
      if (chain === this.chain && this.readinessTicks.isIdle()) return;
    }
  }

  /**
   * Appends `fn` to the internal chain and returns at once — see the file
   * header for why no public caller ever awaits the chain itself.
   *
   * A step can reject outside every try/catch startRelay() has: reading the
   * feed store to decide whether the relay is wanted at all. That is a
   * failed attempt like any other (stepFailed), so the relay says it is
   * failing and tries again — never silence, and never a "Next try at" that
   * has passed with nothing scheduled behind it.
   *
   * `.then(fn).catch(onRejected)`, not `.then(fn, onRejected)`: the second
   * argument to one `.then()` catches the PREVIOUS link's rejection, never
   * fn's own, so fn's throw would reach the next enqueue() instead and skip
   * that call's fn entirely. The same holds for stepSucceeded, chained after
   * fn and before the catch.
   */
  private enqueue(fn: () => Promise<void>): void {
    this.chain = this.chain
      .then(fn)
      .then(() => this.stepSucceeded())
      .catch((err: unknown) => this.stepFailed(err));
  }

  /** A step that ran to the end closes the run a step rejected while the
   *  relay was up opened (stepFailed), with one recovery line. */
  private stepSucceeded(): void {
    const recovered = this.prelaunchOutage.ok("relay-step", Date.now());
    if (recovered.log) console.log(`[video] the relay's start and stop steps are working again${recovered.note}`);
  }

  /** A rejected step (see enqueue): failing with why while the relay is not
   *  up, and in every case the wanted-state check tried again on the backoff. */
  private stepFailed(err: unknown): void {
    const reason = `could not start the relay: ${errorMessage(err)}`;
    if (!this.isUp()) {
      this.failPreSupervisor(reason, "spawn", undefined, undefined);
      return;
    }
    const decision = this.prelaunchOutage.fail("relay-step", reason, Date.now());
    if (decision.log) console.warn(`[video] ${scrubCause(reason)}${scrub(decision.note)}`);
    const delay = restartDelayMs(this.attempt);
    this.attempt++;
    this.retryTimer = cleared(this.retryTimer);
    this.retryTimer = armTimeout(() => this.enqueue(() => this.reconcileWanted()), delay);
    this.retryTimer.unref?.();
  }

  /** integration-manager.ts's applyVideo(): video's own enabled flag. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.enqueue(() => this.reconcileWanted());
  }

  /** video-service.ts's feedsChangedListener — a feed was added, changed or
   *  removed. */
  feedsChanged(): void {
    this.enqueue(() => this.reconcileWanted());
  }

  /**
   * video-service.ts's portsChangedListener — PATCH /api/video/ports just
   * saved a DIFFERENT set (video-service.ts's own setPorts() already skips
   * calling this when nothing changed). Restarts an already-running relay on
   * them; retries at once, rather than waiting out whatever backoff was
   * already scheduled, when the relay was mid pre-supervisor failure (a busy
   * port, most usefully — the operator just changed the ports to fix
   * exactly that); does nothing at all when the relay is simply off, since
   * a future start reads the new ports fresh from the store anyway.
   */
  portsChanged(): void {
    this.enqueue(() => this.restartRelay("[video] relay restarting on new ports"));
  }

  /**
   * video-service.ts's listenCapabilityListener — the ffmpeg this server uses was
   * found, lost or replaced. The relay listens for RTSP (for the `-listen`
   * paths) only while ffmpeg is usable, decided when it starts, so a running
   * relay is restarted when that answer has changed since. A relay that is not
   * running reads it fresh at its next start.
   */
  listenCapabilityChanged(): void {
    this.enqueue(async () => {
      if (!this.isUp() || this.currentCapable === null) return;
      const capable = await this.deps.listenCapable();
      if (capable === this.currentCapable) return;
      await this.restartRelay(
        capable
          ? "[video] relay restarting to turn on audio conversion (ffmpeg is usable now)"
          : "[video] relay restarting to turn off audio conversion (ffmpeg is not usable)",
      );
    });
  }

  /** Restart a running relay, or retry one that is failing before it starts,
   *  right now. Nothing for a relay that is simply off. */
  private async restartRelay(logLine: string): Promise<void> {
    const failingBackoff = !this.isUp() && this.retryTimer !== null;
    if (!this.isUp() && !failingBackoff) return;

    const stillWanted = this.enabled && (await this.hasRelayFeeds());
    if (!stillWanted) {
      // Not actually about the restart's cause — video was switched off or the
      // last feed removed at the same moment. The ordinary path names the
      // real reason.
      await this.reconcileWanted();
      return;
    }

    console.log(logLine);
    if (this.isUp()) {
      if (!(await this.stopRelay())) return;
    } else {
      this.retryTimer = cleared(this.retryTimer);
      videoService.setPreAttachStatus(null);
    }
    this.attempt = 0;
    await this.startRelay();
  }

  private async reconcileWanted(): Promise<void> {
    const wantRunning = this.enabled && (await this.hasRelayFeeds());
    if (wantRunning) {
      if (this.stopFailed && !(await this.stopRelay())) return;
      if (!this.isUp()) await this.startRelay();
      return;
    }
    // Always run, whether or not isUp() is true: a pre-supervisor failure's
    // own backoff wait (a busy port, say) already has `starting` false and
    // no supervisor, so isUp() alone would miss it entirely — switching off,
    // or removing the last feed, during exactly that wait used to leave the
    // failing status and its retry timer running forever. stopRelay() is
    // safe to call unconditionally; it is a no-op past its own cleanup when
    // there is truly nothing to stop.
    const wasActive = this.isUp() || this.retryTimer !== null;
    if (!(await this.stopRelay())) return;
    this.attempt = 0;
    // The relay is no longer wanted at all — forget any pre-supervisor
    // outage in progress. Without this, switching off mid-outage (a busy
    // port, say) and back on into the SAME busy port read as one
    // continuing run to prelaunchOutage, which had already spoken its one
    // "first failure" line for the FIRST switch-on and stayed quiet
    // (`spokenAt` still holds this exact reason) for the second — an
    // operator retrying after "fixing" the port, or just flipping the
    // switch again, got total silence on a second, freshly-relevant
    // failure. `forget()` is a no-op when nothing was failing.
    this.prelaunchOutage.forget();
    if (wasActive) console.log(`[video] relay stopped (${this.enabled ? "no relay feeds" : "video switched off"})`);
  }

  private stopReadinessPoll(): void {
    this.readinessRun++;
    this.readinessPolling = false;
    this.readinessTimer = cleared(this.readinessTimer);
  }

  /**
   * A failure before any supervisor exists — nothing to hand a "failing"
   * SupervisorStatus, so relayStatus() is told directly through
   * setPreAttachStatus(). Routed through prelaunchOutage so a port conflict
   * or a download failure logs once per outage — first failure, a reminder
   * past its own floor, one recovery line — never once per retry.
   *
   * `kind: "unsupported"` never retries: no pinned asset exists for this
   * platform/arch, full stop, so a backoff timer here would retry forever
   * against a fact that cannot change. Every other kind retries on the same
   * backoff schedule the supervisor itself uses (restartDelayMs) once one is
   * running.
   */
  private failPreSupervisor(
    reason: string,
    kind: RelayFailureKind,
    placeArchiveAt: string | undefined,
    assetName: string | undefined,
    logReason: string = reason,
  ): void {
    this.starting = false;
    const decision = this.prelaunchOutage.fail("relay-prelaunch", reason, Date.now());
    // The full hand-place path goes here, to the server log; the status
    // every LAN client reads names it relative to the data folder
    // (video-service.ts's relayStatus()).
    const byHand = placeArchiveAt && assetName ? ` (to place it by hand: ${assetName} in ${placeArchiveAt})` : "";
    // Wider than scrub()'s default: a checksum failure alone carries a path
    // and two 64-character hashes, and the hand-place folder follows it.
    if (decision.log) console.warn(`[video] ${scrub(logReason, LOG_REASON_MAX)}${scrub(byHand, LOG_REASON_MAX)}${scrub(decision.note)}`);
    if (kind === "unsupported") {
      videoService.setPreAttachStatus({ state: "failing", reason, kind, retryAt: null, placeArchiveAt, assetName });
      return;
    }
    const delay = restartDelayMs(this.attempt);
    this.attempt++;
    videoService.setPreAttachStatus({
      state: "failing",
      reason,
      kind,
      retryAt: Date.now() + delay,
      placeArchiveAt,
      assetName,
    });
    this.retryTimer = cleared(this.retryTimer);
    this.retryTimer = armTimeout(() => this.enqueue(() => this.reconcileWanted()), delay);
    this.retryTimer.unref?.();
  }

  /**
   * The start sequence, in order: ensureBinary -> busyPorts -> the config
   * file -> supervisor.start() -> attachRelay() -> the readiness poll.
   *
   * The WHOLE body is one try/catch: a throw from busyPorts, from
   * hasRelayFeeds()'s own feed-store read, or from anywhere else that is not
   * one of the three steps with their own more specific catch below, used to
   * leave `starting` stuck true forever — no supervisor was ever created to
   * undo it, and nothing else resets the flag. That wedged the whole
   * lifecycle: every later setEnabled()/feedsChanged() saw isUp() already
   * true and never tried again.
   */
  private async startRelay(): Promise<void> {
    this.starting = true;
    this.loggedStartedThisRun = false;
    // The one moment nothing else has anything to say yet: no supervisor,
    // no download in progress. Reusing "starting" (rather than a new wire
    // state) is deliberate — a real supervisor's own "starting" status
    // (below, once one exists) means the same thing to an operator, and
    // relayConnectionState() already renders both the same way.
    videoService.setPreAttachStatus({ state: "starting", version: null });

    try {
      let lastProgressAt = 0;
      const onProgress = (received: number, total: number) => {
        const now = Date.now();
        if (received < total && now - lastProgressAt < DOWNLOAD_PROGRESS_THROTTLE_MS) return;
        lastProgressAt = now;
        videoService.setPreAttachStatus({ state: "downloading", receivedBytes: received, totalBytes: total });
      };
      const onDownloadStart = () => {
        // Once per download STREAK, not once per retry: attempt is only
        // ever 0 on the first pre-supervisor try since the last success (or
        // the last time the desire to run went away entirely).
        if (this.attempt === 0) console.log(`[video] downloading MediaMTX ${MEDIAMTX_VERSION}`);
      };

      const ensured = await this.deps.ensureBinary({ onProgress, onDownloadStart });
      if (!ensured.ok) {
        // ensureBinary's own assetName is null for exactly one case — no
        // pinned asset exists for this platform/arch at all — and that is
        // also the one kind that never retries.
        const kind: RelayFailureKind = ensured.assetName === null ? "unsupported" : "download";
        this.failPreSupervisor(ensured.reason, kind, ensured.placeArchiveAt, ensured.assetName ?? undefined);
        return;
      }

      // Video may have been switched off, or the last relay feed removed,
      // while the download (or an already-cached binary check) ran —
      // recheck before spawning anything.
      if (!(this.enabled && (await this.hasRelayFeeds()))) {
        this.starting = false;
        videoService.setPreAttachStatus(null);
        return;
      }

      // Before the port check: a relay left running when this server was
      // killed holds every relay port, and the check would otherwise fail
      // every retry on the relay's own ports, never reaching the
      // supervisor that stops it.
      const leftover = await this.deps.stopLeftover(ensured.path);
      if (leftover.kind === "would-not-stop") {
        this.failPreSupervisor(
          "A relay left over from the last run would not stop, and may still hold the relay's ports.",
          "port-conflict",
          undefined,
          undefined,
          `A relay left over from the last run (pid ${leftover.pid}) would not stop: ${leftover.error}; it may still hold the relay's ports.`,
        );
        return;
      }

      const { ports } = await this.deps.loadFeedsFile();
      // Decided once per start, like the ports: a relay either listens for RTSP
      // or it does not for as long as it runs, and a change in whether ffmpeg is
      // usable restarts it (listenCapabilityChanged).
      let rtsp = await this.deps.listenCapable();
      // What this start saw of ffmpeg, kept apart from whether RTSP ended up bound: a
      // port something else holds leaves RTSP off with ffmpeg perfectly usable.
      const capableAtStart = rtsp;
      const all = await this.deps.busyPorts(ports, rtsp);
      // The RTSP listener is for audio, which is optional: a port something else
      // holds turns audio off for this run, and never stops the video.
      const rtspBusy = rtsp ? all.find((b) => b.port === ports.rtsp) : undefined;
      const busy = all.filter((b) => b !== rtspBusy);
      let rtspAttach: RelayRtsp = rtsp ? { on: true } : RTSP_OFF;
      if (rtspBusy) {
        rtsp = false;
        const log = `the RTSP port ${ports.rtsp} is in use by ${holderPhrase(rtspBusy.holder, "log")}`;
        rtspAttach = { on: false, why: `the RTSP port ${ports.rtsp} is in use by ${holderPhrase(rtspBusy.holder, "lan")}: change it in Advanced` };
        if (this.loggedRtspBlock !== log) {
          this.loggedRtspBlock = log;
          console.warn(`[video] audio conversion is off: ${scrub(log)}. The relay started without it; change the port in Advanced.`);
        }
      } else {
        this.loggedRtspBlock = null;
      }
      if (busy.length > 0) {
        const { reason, logReason } = busyPortReason(busy);
        this.failPreSupervisor(reason, "port-conflict", undefined, undefined, logReason);
        return;
      }

      // Made fresh for every start: the relay's API accepts this server's
      // own client and nothing else (mediamtx-config.ts's apiUser).
      const apiPassword = randomBytes(24).toString("base64url");
      const configPath = path.join(relayDir(), "mediamtx.yml");
      const writeConfig = () => writeRelayConfig(configPath, ports, apiPassword, rtsp);
      try {
        await writeConfig();
      } catch (err) {
        this.failPreSupervisor(`could not write the relay's config: ${errorMessage(err)}`, "config-write", undefined, undefined);
        return;
      }

      const supervisor = this.deps.makeSupervisor();
      try {
        // The same write before every respawn: this start's ports and API
        // password, and the feeds and push passwords as they are by then.
        await supervisor.start(ensured.path, configPath, writeConfig);
      } catch (err) {
        this.failPreSupervisor(`could not start the relay: ${errorMessage(err)}`, "spawn", undefined, undefined);
        return;
      }

      this.currentPorts = ports;
      this.currentCapable = capableAtStart;
      this.starting = false;
      const recovered = this.prelaunchOutage.ok("relay-prelaunch", Date.now());
      if (recovered.log) console.log(`[video] the relay's pre-launch checks are passing again${recovered.note}`);
      try {
        // this.supervisor is set ONLY once attachRelay() has
        // actually taken it — not the moment supervisor.start() itself
        // succeeds. Setting it earlier (before this try) made isUp() true
        // the instant this line ran, so a throw from makeRelay()/
        // attachRelay() below left this.supervisor pointing at a
        // supervisor with a real, running, UNATTACHED child — isUp() true
        // forever, and every later setEnabled()/feedsChanged() believed the
        // relay was already up and never tried again.
        this.supervisor = supervisor;
        videoService.attachRelay(this.deps.makeRelay(ports.api, apiPassword), supervisor, ports, rtspAttach);
        this.startReadinessPoll();
        // Reset ONLY here, once attach has
        // genuinely succeeded — resetting it before this try (as it used
        // to) made a makeRelay/attachRelay that keeps throwing retry on
        // the SAME 1 s floor forever (restartDelayMs(0) every time,
        // confirmed empirically: 31 supervisors created and orphaned in
        // 30 s of mocked time), rather than backing off like every other
        // repeated pre-supervisor failure.
        this.attempt = 0;
      } catch (err) {
        this.supervisor = null;
        this.currentPorts = null;
        this.currentCapable = null;
        let reason = `could not start the relay: ${errorMessage(err)}`;
        try {
          await supervisor.stop();
        } catch (stopErr) {
          // A supervisor whose own stop() also fails (a kill it may not
          // make) is part of the same failure: folded into the reason the
          // status, the connection row and the one log line below carry.
          // Kept, so the retry stops it before starting another.
          reason = `${reason}; could not stop the orphaned relay process: ${errorMessage(stopErr)}`;
          this.supervisor = supervisor;
          this.stopFailed = true;
        }
        this.failPreSupervisor(reason, "spawn", undefined, undefined);
      }
    } catch (err) {
      this.failPreSupervisor(`could not start the relay: ${errorMessage(err)}`, "spawn", undefined, undefined);
    }
  }

  /** video-service.ts's setRelayProcessListener hook: the attached
   *  supervisor's status changing — crash-and-respawn, or a stop. Manages the
   *  readiness poll only; the connection row is handleRelayStatus()'s.
   *
   *  Heard through the service rather than as a second "status" listener on
   *  the supervisor, so it always runs after the service has forgotten the
   *  previous process. Called first, a respawn's reconcile captured the old
   *  process's generation, and its success was discarded as stale: every
   *  feed refused playback until something else reconciled. The service
   *  attaches only after supervisor.start(), so the first "running" never
   *  arrives here — startRelay() starts that poll itself. Public because it
   *  is wired from outside this class, as handleRelayStatus() is. */
  handleSupervisorStatus(status: SupervisorStatus): void {
    if (status.state === "running") {
      // A relay this lifecycle did not start (one a test attaches to the
      // service directly) is not its to reconcile.
      if (!this.supervisor) return;
      // A respawn is a new process: the log says it came up, as it did the
      // first one.
      this.loggedStartedThisRun = false;
      this.startReadinessPoll();
    } else {
      this.stopReadinessPoll();
    }
  }

  /**
   * Retries reconcileRelay() (video-service.ts, public) until it genuinely
   * applies — the relay's API is not necessarily open the moment the
   * supervisor reports "running" (the supervisor marks a process running the
   * instant it spawns, well before MediaMTX has opened anything), and there
   * is nothing else that would ever call reconcile at all if nobody has the
   * Video feeds page open: video-service's own status poll is gated on a
   * subscriber, but a push feed must still become reachable with nobody
   * watching. The FIRST attempt runs immediately; every one after backs off
   * with restartDelayMs, the same schedule the supervisor's own crash loop
   * uses, rather than hammering a relay that is simply slow to open its API.
   * Stops on a successful reconcile ALONE — not gated on the "started" log
   * line below, which is a separate concern that piggybacks on the same
   * tick. In practice the two are never in tension: MediaMTX's own startup
   * banner (which sets the supervisor's version()) is the FIRST line it
   * ever prints, always before "[API] started with listener",
   * so the version is already known by the time reconcile can possibly
   * succeed.
   */
  private startReadinessPoll(): void {
    if (this.readinessPolling) return;
    this.readinessPolling = true;
    const run = this.readinessRun;
    let attempt = 0;
    const tick = async () => {
      this.readinessTimer = null;
      if (run !== this.readinessRun) return;
      const applied = await videoService.reconcileRelay();
      if (run !== this.readinessRun) return; // stopped while this tick waited
      if (applied) {
        this.readinessPolling = false; // the API has answered — nothing left to retry
        this.announceStarted();
        return;
      }
      attempt++;
      this.readinessTimer = armTimeout(runTick, restartDelayMs(attempt));
      this.readinessTimer.unref?.();
    };
    const runTick = () => void this.readinessTicks.track(tick());
    runTick();
  }

  /** "relay started", once per process, once its API has answered: a
   *  process that exits before it ever does (a crash loop) is the exit
   *  line's to report, not this one's. */
  private announceStarted(): void {
    const ports = this.currentPorts;
    if (this.loggedStartedThisRun || !ports) return;
    this.loggedStartedThisRun = true;
    const version = this.supervisor?.version();
    console.log(
      `[video] relay started: MediaMTX${version ? ` ${version}` : ""}, RTMP ${ports.rtmp}, SRT ${ports.srt}, ` +
        `video to screens UDP ${ports.webrtcUdp}`,
    );
  }

  /** supervisor.stop(), then await videoService.detachRelay() — in that
   *  order. Idempotent: safe to call with nothing running (reconcileWanted()'s
   *  own !wantRunning branch always calls this, whether or not isUp() is true
   *  — see its comment).
   *
   *  False when stop() rejected. The child may still be running, so the
   *  supervisor is kept (isUp() stays true, and nothing starts on top of it),
   *  the service is detached from it, the relay reads failing, and the stop is
   *  tried again on the backoff. The caller does nothing further.
   *
   *  Leaves `attempt` to the caller: a stop retried ahead of a start is part
   *  of that start's backoff, and resetting it here put a start that keeps
   *  failing on a flat 1 s floor. */
  private async stopRelay(): Promise<boolean> {
    this.stopReadinessPoll();
    this.retryTimer = cleared(this.retryTimer);
    const supervisor = this.supervisor;
    this.currentPorts = null;
    this.currentCapable = null;
    this.starting = false;
    if (supervisor) {
      try {
        await supervisor.stop();
      } catch (err) {
        const reason = `could not stop the relay: ${errorMessage(err)}`;
        const decision = this.prelaunchOutage.fail("relay-stop", reason, Date.now());
        if (decision.log) console.warn(`[video] ${scrubCause(reason)}${scrub(decision.note)}`);
        this.stopFailed = true;
        await videoService.detachRelay();
        const delay = restartDelayMs(this.attempt);
        this.attempt++;
        videoService.setPreAttachStatus({ state: "failing", reason, kind: "spawn", retryAt: Date.now() + delay });
        this.retryTimer = armTimeout(() => this.enqueue(() => this.reconcileWanted()), delay);
        this.retryTimer.unref?.();
        return false;
      }
      const recovered = this.prelaunchOutage.ok("relay-stop", Date.now());
      if (recovered.log) console.log(`[video] stopping the relay is working again${recovered.note}`);
    }
    this.supervisor = null;
    this.stopFailed = false;
    await videoService.detachRelay();
    videoService.setPreAttachStatus(null);
    return true;
  }
}

export const relayLifecycle = new RelayLifecycle();
videoService.setFeedsChangedListener(() => relayLifecycle.feedsChanged());
videoService.setPortsChangedListener(() => relayLifecycle.portsChanged());
videoService.setListenCapabilityListener(() => relayLifecycle.listenCapabilityChanged());
videoService.setRelayStatusListener((relay) => relayLifecycle.handleRelayStatus(relay));
videoService.setRelayProcessListener((status) => relayLifecycle.handleSupervisorStatus(status));
