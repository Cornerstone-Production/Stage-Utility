// main/services/video/relay-lifecycle.ts — getting a MediaMTX relay running and taking it away again.
// video-service.ts owns the relay once it exists (attach/detach, polling, reconcile); this module owns
// getting it there. Public entry points return at once; the work runs in the background on one chain.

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

/** RelayStatus -> connection state, in one place. `running` shows no version until one is known. */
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

/** Throttles download progress so a 27 MB download is not a broadcast per chunk. */
const DOWNLOAD_PROGRESS_THROTTLE_MS = 500;

const LOG_REASON_MAX = 1_000;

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

/** The one busy port named in a failing reason. The status names the program only; the log adds its pid. */
function busyPortReason(busy: BusyPort[]): { reason: string; logReason: string } {
  const first = busy[0]!;
  return {
    reason: `Port ${first.port} is in use by ${holderPhrase(first.holder, "lan")}.`,
    logReason: `Port ${first.port} is in use by ${holderPhrase(first.holder, "log")}.`,
  };
}

/** mediamtx.yml, 0o600: it holds live publish and API passwords in the clear. */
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
  private starting = false;
  private supervisor: RelayLifecycleSupervisor | null = null;
  /** The last stop() rejected; stopped again before anything else starts. */
  private stopFailed = false;
  private currentPorts: VideoPorts | null = null;
  /** Whether ffmpeg was usable when the CURRENT supervisor started (not whether RTSP is bound: see startRelay). */
  private currentCapable: boolean | null = null;
  /** The busy-RTSP-port reason last logged, so a retry does not repeat it. */
  private loggedRtspBlock: string | null = null;
  /** Pre-supervisor failure backoff; the supervisor has its own. */
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private readinessTimer: NodeJS.Timeout | null = null;
  private readonly readinessTicks = new InFlight();
  /** Bumped on stop so a tick awaiting its reconcile neither re-arms nor blocks the next poll. */
  private readinessRun = 0;
  /** Whether a poll of the current run is armed or has a tick in flight. */
  private readinessPolling = false;
  private loggedStartedThisRun = false;
  /** One failure, one line, one recovery line; keys relay-prelaunch, relay-step, relay-stop. */
  private readonly prelaunchOutage = new OutageLog(0);
  /** Serializes setEnabled/feedsChanged/portsChanged/the retry timer; never awaited by a public caller. */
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

  /** The one place a published RelayStatus becomes the connection row. Public: wired from outside. */
  handleRelayStatus(relay: RelayStatus): void {
    const { state, message } = relayConnectionState(relay);
    this.report(state, message);
  }

  /** True while the relay is up, coming up, or a supervisor holds a failing state. Excludes a
   *  pre-supervisor backoff wait; callers that care check retryTimer. */
  private isUp(): boolean {
    return this.starting || this.supervisor !== null;
  }

  private async hasRelayFeeds(): Promise<boolean> {
    const { feeds } = await this.deps.loadFeedsFile();
    return feeds.some((f) => f.source.kind === "pull" || f.source.kind === "push");
  }

  /** Resolves once the chain, readiness ticks and their video-service work have settled. Timers not yet fired are not covered. */
  async whenIdle(): Promise<void> {
    for (;;) {
      const chain = this.chain;
      await chain;
      await this.readinessTicks.whenIdle();
      await videoService.whenBackgroundIdle();
      if (chain === this.chain && this.readinessTicks.isIdle()) return;
    }
  }

  /** Appends fn to the chain and returns at once; a rejection becomes stepFailed (retry), never silence.
   *  `.then(fn).catch(h)`, not `.then(fn, h)`: the latter misses fn's own throw, which would skip the next call. */
  private enqueue(fn: () => Promise<void>): void {
    this.chain = this.chain
      .then(fn)
      .then(() => this.stepSucceeded())
      .catch((err: unknown) => this.stepFailed(err));
  }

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

  feedsChanged(): void {
    this.enqueue(() => this.reconcileWanted());
  }

  /** PATCH /api/video/ports saved a different set: restart a running relay, retry a failing one now, nothing if off. */
  portsChanged(): void {
    this.enqueue(() => this.restartRelay("[video] relay restarting on new ports"));
  }

  /** The ffmpeg this server uses was found, lost or replaced: restart the relay if RTSP capability changed. */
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
    // Runs even when !isUp(): a pre-supervisor backoff wait has no supervisor, only a retryTimer.
    const wasActive = this.isUp() || this.retryTimer !== null;
    if (!(await this.stopRelay())) return;
    this.attempt = 0;
    // Forget any pre-supervisor outage so a later switch-on into the same failure logs again.
    this.prelaunchOutage.forget();
    if (wasActive) console.log(`[video] relay stopped (${this.enabled ? "no relay feeds" : "video switched off"})`);
  }

  private stopReadinessPoll(): void {
    this.readinessRun++;
    this.readinessPolling = false;
    this.readinessTimer = cleared(this.readinessTimer);
  }

  /** A failure before any supervisor exists; logs once per outage. kind "unsupported" never retries:
   *  no pinned asset exists for this platform, and that cannot change. */
  private failPreSupervisor(
    reason: string,
    kind: RelayFailureKind,
    placeArchiveAt: string | undefined,
    assetName: string | undefined,
    logReason: string = reason,
  ): void {
    this.starting = false;
    const decision = this.prelaunchOutage.fail("relay-prelaunch", reason, Date.now());
    // The full hand-place path goes to the log; the LAN status names it relative to the data folder.
    const byHand = placeArchiveAt && assetName ? ` (to place it by hand: ${assetName} in ${placeArchiveAt})` : "";
    // Wider than scrub()'s default: a checksum failure carries a path and two 64-char hashes.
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

  /** ensureBinary -> busyPorts -> config -> supervisor.start() -> attachRelay() -> readiness poll.
   *  One try/catch around the whole body so a throw never leaves `starting` stuck true. */
  private async startRelay(): Promise<void> {
    this.starting = true;
    this.loggedStartedThisRun = false;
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
        if (this.attempt === 0) console.log(`[video] downloading MediaMTX ${MEDIAMTX_VERSION}`);
      };

      const ensured = await this.deps.ensureBinary({ onProgress, onDownloadStart });
      if (!ensured.ok) {
        // assetName null = no pinned asset for this platform: the one kind that never retries.
        const kind: RelayFailureKind = ensured.assetName === null ? "unsupported" : "download";
        this.failPreSupervisor(ensured.reason, kind, ensured.placeArchiveAt, ensured.assetName ?? undefined);
        return;
      }

      // Video may have been switched off during the download.
      if (!(this.enabled && (await this.hasRelayFeeds()))) {
        this.starting = false;
        videoService.setPreAttachStatus(null);
        return;
      }

      // Before the port check: a leftover relay holds the relay ports and would fail every retry.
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
      // Decided once per start; a change in ffmpeg usability restarts the relay (listenCapabilityChanged).
      let rtsp = await this.deps.listenCapable();
      // Apart from whether RTSP got bound: a port something else holds leaves RTSP off with ffmpeg usable.
      const capableAtStart = rtsp;
      const all = await this.deps.busyPorts(ports, rtsp);
      // Audio is optional: a busy RTSP port turns it off for this run, never the video.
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
        // Set only once attachRelay() has taken it: earlier, a throw below leaves isUp() true
        // with an unattached running child, and nothing ever retries.
        this.supervisor = supervisor;
        videoService.attachRelay(this.deps.makeRelay(ports.api, apiPassword), supervisor, ports, rtspAttach);
        this.startReadinessPoll();
        // Reset only after attach succeeded; earlier, a failing attach retried on the 1 s floor forever.
        this.attempt = 0;
      } catch (err) {
        this.supervisor = null;
        this.currentPorts = null;
        this.currentCapable = null;
        let reason = `could not start the relay: ${errorMessage(err)}`;
        try {
          await supervisor.stop();
        } catch (stopErr) {
          // A failed stop is part of the same failure; the supervisor is kept so the retry stops it first.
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

  /** setRelayProcessListener hook: manages the readiness poll only. Heard through the service so it runs
   *  after the service forgot the previous process. Public: wired from outside. */
  handleSupervisorStatus(status: SupervisorStatus): void {
    if (status.state === "running") {
      // A relay this lifecycle did not start (one a test attaches to the
      // service directly) is not its to reconcile.
      if (!this.supervisor) return;
      this.loggedStartedThisRun = false;
      this.startReadinessPoll();
    } else {
      this.stopReadinessPoll();
    }
  }

  /** Retries reconcileRelay() until it applies: the supervisor marks a process running at spawn, before
   *  MediaMTX opens its API, and with nobody on the Video page nothing else would reconcile. First attempt
   *  at once, then restartDelayMs backoff. Stops on a successful reconcile alone. */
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

  /** "relay started", once per process, once its API answered; a crash loop is the exit line's to report. */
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

  /** supervisor.stop(), then videoService.detachRelay(). False when stop() rejected: the supervisor is kept
   *  (nothing starts on top of a possibly live child) and the stop is retried on backoff. Leaves `attempt`
   *  to the caller; resetting it here put a failing start on a flat 1 s floor. */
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
