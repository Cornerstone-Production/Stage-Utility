// server.ts — Server entry point.
//
// Runs the Stage Utility backend: the LAN HTTP/SSE server, device polling, and
// the Planning Center integration. Suitable for a headless host (Proxmox,
// Docker, Raspberry Pi) or a local machine driving the kiosk display.
//
// Usage:
//   npx tsx server.ts
//   STAGE_UTILITY_DATA=/custom/path npx tsx server.ts
//
// Data directory (persists config, secrets, photo cache, encryption key):
//   $STAGE_UTILITY_DATA  — if set
//   ~/.stage-utility     — default

import * as fs from "fs/promises";
import { existsSync } from "fs";
import * as path from "path";

import { initLogCapture } from "./main/services/log-buffer.js";
// Capture logs into the ring buffer (exposed at /log) as early as possible.
initLogCapture();

import { initLogPersistence } from "./main/services/log-persist.js";
// Replay the previous run's log tail, then start mirroring new lines to disk, so
// /log spans restarts instead of starting blank after every one.
initLogPersistence();

import { initUpdateLog } from "./main/services/update-log.js";
import { exitForRestart } from "./main/services/update/relaunch.js";
// Replay the last update's persisted activity into the /log buffer (and trim the
// on-disk log) so an update that just restarted us is still visible at /log.
initUpdateLog();

// ── Crash handling ────────────────────────────────────────────────────────────
//
// Registered HERE, above every top-level await below, and not at the foot of the
// module where they started. Module evaluation suspends at each await, so
// handlers declared after them do not exist yet while the whole startup sequence
// runs — the one stretch where a failure is least diagnosable, because the box
// dies before it serves and keeps dying on every supervisor restart. Node's own
// printer writes past the log capture installed above, so /log showed nothing.
//
// The two are deliberately different trades:
//
//   unhandledRejection — keep serving. For an appliance driving live displays,
//   exiting over a failed sample write costs every screen in the building to save
//   one data point. Callers that must not swallow a failure handle it themselves.
//
//   uncaughtException — exit. A synchronous throw can leave a lock held or a
//   socket unpaused, so resuming risks a process that is alive and quietly wrong,
//   and it would stop the supervisor restarting something genuinely wedged. This
//   exists only so the crash reaches /log first.
process.on("unhandledRejection", (reason) => {
  console.error("[server] unhandled rejection (kept running):", scrubError(reason));
});
process.on("uncaughtException", (err) => {
  console.error("[server] uncaught exception — exiting so the supervisor restarts us:", scrubError(err));
  // Through exitForRestart, not a bare exit: "the supervisor restarts us" is not
  // true on launchd, which parks the respawn of a background job that exits
  // ("pended nondemand spawn = inefficient") and leaves the box dark until a
  // human runs kickstart. Same pairing the update and restart paths use.
  //
  // The return value (RelaunchPrep) is ignored here on purpose: there is no
  // operator to tell and no reply to carry it, and a failure to arrange a
  // relaunch is already on the log as [relaunch] before the process goes.
  exitForRestart(100, 1);
});

import { getUserDataPath } from "./main/services/app-paths.js";
import { EncryptionKeyUnavailable, ensureEncryptionKey } from "./main/services/encryption.js";
import { SYSTEM_DATA_DIRS, wrongDataDirWarning } from "./main/services/port-holder.js";
import { deviceManager } from "./main/services/device-manager.js";
import { baptismTimerService } from "./main/services/baptism-timer-service.js";
import { sampleArchive } from "./main/services/archive/sample-archive.js";
import { messagesService } from "./main/services/messages-service.js";
import { homeSnoozes } from "./main/services/home-snoozes.js";
import { trendsPrefs } from "./main/services/trends-prefs.js";
import { scrub, scrubError } from "./main/services/scrub.js";
import { backupScheduler } from "./main/services/backup-scheduler.js";
import { configSnapshot } from "./main/services/config-snapshot.js";
import { integrationManager } from "./main/services/integration-manager.js";
import { resiService } from "./main/services/resi-service.js";
import { youtubeService } from "./main/services/youtube-service.js";
import { streamStartStore } from "./main/services/stream-start-store.js";
import { livePoller } from "./main/services/live-poller.js";
import { prodcomService } from "./main/services/prodcom-service.js";
import { propresenterService } from "./main/services/propresenter-service.js";
import { sensourceService } from "./main/services/sensource-service.js";
import { tslService } from "./main/services/tsl-service.js";
import { oscManager } from "./main/services/osc-manager.js";
import { remoteServer } from "./main/services/remote-server.js";
import { stageController } from "./main/services/stage-controller.js";
// Hands the controller's auto-update the same "is a service under way" check the
// update lock and the ServiceCue deploy read. It wires itself when loaded.
import "./main/services/service-activity.js";
import { cacheMaintenance } from "./main/services/cache-maintenance.js";
import { calendarBroadcaster } from "./main/services/calendar-broadcaster.js";
import { reconcileAtBoot } from "./main/services/boot-reconcile.js";
import { updater } from "./main/services/updater.js";
import { videoService } from "./main/services/video/video-service.js";
import { servicecuePublisher } from "./main/services/servicecue-publisher-instance.js";
import { stageplotsPublisher } from "./main/services/stageplots-publish-instance.js";

// ── Data directory ────────────────────────────────────────────────────────────
//
// Secrets are encrypted with AES-256-GCM via main/services/encryption.ts, using
// a key file generated in this directory on a fresh install.

const DATA_DIR = getUserDataPath();
await fs.mkdir(DATA_DIR, { recursive: true });
console.log(`[server] data directory: ${scrub(DATA_DIR)}`);

// Before anything reads secrets, so a key that cannot be used is said on /log. The
// server runs on: saved secrets stay unset, and a save that needs one fails with
// the reason. Nothing is written under a new key while secrets.bin is there.
try {
  await ensureEncryptionKey();
} catch (err) {
  // The path whole (scrub's default cap cut it to `…/encryption.k…`): naming the
  // file is what the line is for. A path and a sentence; no key material.
  if (err instanceof EncryptionKeyUnavailable) console.error(`[encryption] ${scrub(err.source, 4096)}: ${scrub(err.message, 2000)}`);
  else console.error("[encryption] the key could not be loaded, so saved secrets are unavailable:", scrubError(err));
}

// A second copy started by hand (or a leftover service unit) from the home-dir
// default, alongside a real install that already has one, has silently raced
// the real service for the port before — see port-holder.ts. This process is
// the one currently serving /log, so it is the one that can say so.
{
  const systemDir = SYSTEM_DATA_DIRS[process.platform];
  const systemDirHasSettings = !!systemDir && existsSync(path.join(systemDir, "settings.json"));
  const warning = wrongDataDirWarning(DATA_DIR, process.env, process.platform, systemDirHasSettings);
  if (warning) console.warn(scrub(warning, 1000));
}

// ── Init services ─────────────────────────────────────────────────────────────

// Say on [config-snapshot] which config files on disk a save would refuse (a
// hand edit, or a file an older build wrote), before anything reads them, so a
// file that then trips a service's start-up is already named in /log. Changes
// nothing; see checkOnDisk. A failure of the check itself must not stop the
// server coming up, so it is logged here, the same exception
// reconcileOpenRecords below makes.
await configSnapshot.checkOnDisk().catch((err) => console.error("[config-snapshot] the start-up check of the config files failed:", scrubError(err)));

console.log("[server] initialising services...");
await streamStartStore.init();
await stageController.init();
// Before integrationManager: its own init() calls applyVideo() (fire-and-
// forget, but still synchronous up to that call), which reads
// videoService.current() for the "configured" badge's feed count — that
// must already be the real snapshot, not the pre-init default, and
// loadSeen() must have already run before anything can attach a relay.
await videoService.init();
await integrationManager.init();
await baptismTimerService.init();
// Stage messages: load the day's thread, clear it if the date has moved on while
// the server was off, take unknown groups off the screens, and start the
// once-a-minute check. Failures come back rather than being thrown: a data
// directory that cannot be written must not stop the server coming up and blank
// every screen.
for (const { what, error } of await messagesService.start()) {
  console.error("[messages] start-up step failed:", scrub(what), "-", scrubError(error));
}
// Home's snoozed problems: load them, and watch pco:live for a service starting.
await homeSnoozes.start();
// The History Trends card's chosen sound metric: loaded so the hello burst can serve it.
await trendsPrefs.start();
// Unattended backups, if the operator has turned them on.
backupScheduler.start();

// Close any history record left open by a prior run (crash / restart mid/after a
// service) before the poller starts — a genuinely-live service reopens on the next tick.
await reconcileAtBoot();
// An update script an earlier run spawned may still be running: hold it, so a
// new update is refused until it exits, or clear its record if it is gone.
updater.recoverApplyRecord();

// Wire the remote URL into stage state so clients can see it.
stageController.setRemoteUrl(remoteServer.getLanUrl());

// Fetch current plan on startup if PCO is already configured.
if (stageController.getState().pcoConfigured) {
  try {
    await stageController.refresh();
  } catch (err) {
    console.error("[server] startup PCO refresh failed:", scrubError(err));
  }
}

// Start the LAN HTTP server (also wires SSE broadcast listener internally).
await remoteServer.start();
await deviceManager.start();

// Start the PCO Services Live poller (dashboard countdown). Self-idles when no
// plan is selected / PCO isn't configured.
livePoller.start();

// Push ServiceCue out to the public page, if the operator switched that on. This waits
// for the settings and the token, which are files, and for no request: a page that is
// down must not hold the server back, and its first request is a timer away.
await servicecuePublisher.start();
// A venue's published stage plots follow its changes, and the plan, from here on. It makes no request until one changes.
stageplotsPublisher.start();

// Keep the photo + attachment disk caches from growing unbounded over months.
cacheMaintenance.start();
calendarBroadcaster.start();

console.log(`[server] ready — control panel at ${scrub(remoteServer.getLanUrl())}`);

// ── Graceful shutdown ─────────────────────────────────────────────────────────

async function shutdown(signal: string): Promise<void> {
  console.log(`[server] received ${scrub(signal)}, shutting down...`);
  stageController.stopAutoRefresh();
  stageController.stopUpdateChecks();
  stageController.stopDeviceStatusUpdates();
  livePoller.stop();
  // The public page keeps what it holds: a restart is not a reason to blank it.
  servicecuePublisher.stop();
  void stageplotsPublisher.stop();
  cacheMaintenance.stop();
  propresenterService.stop();
  resiService.stop();
  youtubeService.stop();
  prodcomService.stop();
  sensourceService.stop();
  tslService.stop();
  oscManager.stop();
  messagesService.stop();
  try {
    await remoteServer.stop();
    await deviceManager.stop();
  } finally {
    // A press in the last 800ms is still waiting on the timer's debounced save.
    // Last, once nothing can press anything, and even if a stop above threw. A
    // deliberate exception to the catch-rethrows-or-returns rule, like the
    // timer's own emitRaw(): shutdown has to reach process.exit, so the failure
    // is said on /log and shutdown carries on.
    await baptismTimerService.flush().catch((err) => {
      console.error("[baptism-timer] state not saved before shutdown:", scrubError(err));
    });
    // Rows still queued, or held by a merge or an import that will not finish.
    // Bounded, never rejects, and says on [archive] lines what it could not write.
    await sampleArchive.settleForExit();
  }
  console.log("[server] shutdown complete");
  process.exit(0);
}

const shutdownFailed = (err: unknown): void => console.error("[server] shutdown failed:", scrubError(err));
process.on("SIGTERM", () => { shutdown("SIGTERM").catch(shutdownFailed); });
process.on("SIGINT",  () => { shutdown("SIGINT").catch(shutdownFailed); });

// Crash handlers are registered at the top of this file, above the awaits.
