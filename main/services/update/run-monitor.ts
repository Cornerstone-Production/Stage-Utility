// Watches the detached update script from spawn to exit: its progress file, its
// live log and its result. Stalled means silence, not elapsed time, because a slow
// download is not a failure: a silent script is marked stalled at the stall
// timeout and stopped, with everything it started, only at the hard ceiling.

import { execFile, type spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { isRecord } from "../../types/is-record.js";
import type { UpdateStatus } from "../../types/stage.js";
import { getUserDataPath } from "../app-paths.js";
import { RESTART_BOUND_MS } from "../exit-bound.js";
import { parseJson } from "../parse-json.js";
import { plural } from "../plural.js";
import { replyText } from "../reply-error.js";
import { scrub, scrubError, withoutSeveredFirstLine } from "../scrub.js";
import { armTimeout, clearedInterval } from "../timers.js";
import { logUpdateEvent } from "../update-log.js";
import { updateNoticesStore, type JustUpdated } from "../update-notices-store.js";

/** How much of a run's log the update scripts keep in its result (update.sh and
 *  update.ps1 cut it to the last 4000 characters). */
export const RESULT_LOG_TAIL = 4000;

/** No progress file change, no log growth, no result, for this long → marked
 *  stalled: the UI leaves "updating" and the log says so. Nothing is killed. */
export const STALL_TIMEOUT_MS = 10 * 60 * 1000;

/** Silent this long → the script and everything it started are stopped. Far
 *  past any quiet-but-healthy step (npm ci prints nothing until it is done). */
export const HARD_STALL_MS = 60 * 60 * 1000;

/**
 * Is a result stamped `finishedAt` this run's, for a run started at `startedAt`?
 *
 * The shell writers stamp whole seconds (`date -u +%Y-%m-%dT%H:%M:%SZ`), so a
 * script that fails inside the second it was spawned in (a download refused at
 * once) stamps a time before `startedAt` to the millisecond, and its verdict was
 * thrown away for the ten-minute stall. Compared to the second, it counts. For a
 * spawned run, a result from an earlier one cannot land in that second: prepare()
 * deletes the file first. For a script adopted at boot (watchAdopted), nothing is
 * deleted, so a verdict it wrote in the second of adoption counts; it is that
 * live script's own verdict, so acting on it is right.
 */
export function isThisRunsResult(finishedAt: string, startedAt: number): boolean {
  return Date.parse(finishedAt || "") >= Math.floor(startedAt / 1000) * 1000;
}

export class ApplyWatchdog {
  private lastActivityAt = 0;

  /** Called when an apply starts, and on any sign of life: a new step, or the log growing. */
  touch(now: number): void {
    this.lastActivityAt = now;
  }

  /** True once the run has been silent long enough to call it dead. */
  stalled(now: number, timeoutMs: number = STALL_TIMEOUT_MS): boolean {
    if (this.lastActivityAt === 0) return false; // no apply in flight
    return now - this.lastActivityAt >= timeoutMs;
  }

  /** Stop watching (the run ended, one way or another). */
  end(): void {
    this.lastActivityAt = 0;
  }

  /** How long the current silence has lasted, for the operator-facing message. */
  silentFor(now: number): string {
    const min = Math.round((now - this.lastActivityAt) / 60000);
    return plural(min, "minute");
  }
}

/** A stalled script's process group gets this long to exit after SIGTERM (git
 *  removes its lock files on TERM) before it is sent SIGKILL. */
const STOP_GRACE_MS = 5_000;

/** The detached update script this process spawned, until it exits. */
interface ApplyChild {
  pid: number;
  exited: boolean;
  /** Recorded by an earlier run of the server: no exit event will come, so
   *  whether it lives is asked of the OS each time. */
  adopted?: boolean;
}

/** Two boot times further apart than this are two boots: a recorded script
 *  cannot have survived a reboot, whatever now holds its pid. */
const SAME_BOOT_MS = 2 * 60 * 1000;

/** The machine's boot time, epoch ms. */
const osBootAt = (): number => Date.now() - os.uptime() * 1000;

/** A file the update scripts wrote. Windows PowerShell 5.1's `Set-Content
 *  -Encoding utf8` starts it with a byte-order mark, which JSON.parse rejects. */
function readPowerShellText(file: string): string {
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

/** A run's step as the scripts write it. "pages" reaches a client as step "pull" and `pages`
 *  (UpdateStatus). A server too old to know it keeps the step it was at. */
export type RunStep = UpdateStatus["step"] | "pages";

/** What the monitor needs from the updater that owns the run. */
export interface RunHost {
  run(): { phase: UpdateStatus["phase"]; step: RunStep };
  /** Set the run's phase and step, and tell every client. */
  set(phase: UpdateStatus["phase"], step: RunStep): void;
  /** Tell every client, when only the result file changed. */
  broadcast(): void;
  restartPending(): boolean;
}

/** Seams, all tests only. */
export interface RunDeps {
  /** Production waits the full STALL_TIMEOUT_MS. */
  stallMs?: number;
  /** Production stops a silent script at HARD_STALL_MS. */
  hardStallMs?: number;
  /** When this machine booted, epoch ms. Production asks the OS. */
  bootAt?: () => number;
  /** Production uses STOP_GRACE_MS. */
  stopGraceMs?: number;
  /** Which way a stalled script is stopped (taskkill on win32, a process-group
   *  signal elsewhere), and the execFile taskkill runs through. */
  platform?: NodeJS.Platform;
  execFile?: typeof execFile;
}

export class RunMonitor {
  constructor(
    private readonly host: RunHost,
    private readonly deps: RunDeps = {},
  ) {}

  private liveLogOffset = 0;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private applyStartedAt = 0;
  /** The UI must always be able to leave the "updating" phase. */
  private readonly watchdog = new ApplyWatchdog();
  /** The script the last apply spawned, held until it exits. A stall verdict
   *  drops the phase to idle, but a script that has not exited can still resume
   *  and restart the server, so a new apply is refused until it is gone. */
  private applyChild: ApplyChild | null = null;
  /** The finishedAt of the result the stall mark wrote, so the poller does not
   *  read its own mark as the script's verdict. */
  private stallMark: string | null = null;
  /** The step the run was at when it was marked stalled. */
  private lastStep: RunStep = null;
  /** The hard ceiling's stop went out for this run. */
  private stopSent = false;
  /** Why the stop did not take, while the script it could not stop lives:
   *  the refusal of a new update says it, with the way out. */
  private stopFailure: string | null = null;
  /** A stall mark or a stop took back the "Updated to" notice, and it is put back if
   *  the run carries on after all (heldNotice is filled in the store's queue). */
  private holdingNotice = false;
  private heldNotice: JustUpdated | null = null;
  /** A notice recorded before this, epoch ms, is an earlier update's (one a track
   *  switch, which records none, must not take back). 0 for an adopted script,
   *  whose notice an earlier run of the server recorded. */
  private noticeSince = 0;
  /** The script being watched was adopted at boot, not spawned by this process. */
  private adoptedRun = false;
  /** An update is installed and waits for a restart, with no marker file to say so: this
   *  process outlived the restart into it (RESTART_BOUND_MS), or a newer update has started
   *  since. In memory: whatever starts next runs the new build. */
  restartWaits = false;
  /** The script's last `[update]` line, for why a restart did not happen. */
  private lastSaid: string | null = null;
  /** The release this run installs, for its log lines; null when it pins none, or for an adopted script. */
  private target: string | null = null;

  private resultFile(): string {
    return path.join(getUserDataPath(), "update-result.json");
  }

  private previousResultFile(): string {
    return `${this.resultFile()}.prev`;
  }

  /** A launch that threw after prepare() and before its spawn: the last result goes
   *  back where it was, so the last failure keeps its reason. Returns what failed. */
  abandon(): string | null {
    this.watchdog.end();
    if (fs.existsSync(this.resultFile())) return null;
    try {
      fs.renameSync(this.previousResultFile(), this.resultFile());
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      return `the last update's result could not be put back: ${scrubError(err)}`;
    }
  }

  /** Whether the script the last apply spawned (or one adopted at boot) still runs. */
  running(): boolean {
    return this.applyChildAlive();
  }

  private progressFile(): string {
    return path.join(getUserDataPath(), "update-progress.json");
  }

  /** Read the detached updater's current step (written by scripts/update.*). */
  private readProgressStep(): RunStep {
    try {
      const r = JSON.parse(readPowerShellText(this.progressFile())) as { step?: string };
      const s = r.step;
      if (s === "pull" || s === "pages" || s === "install" || s === "build" || s === "restarting") return s;
      return null;
    } catch {
      return null;
    }
  }

  /** The last run's result file (written by scripts/update.*, install.*, the brew script).
   *  Every client gets it in the status, so each field is taken only as its own type, and
   *  the log (git's and npm's output, which name files on the server) as a reply may carry it. */
  readResult(): UpdateStatus["lastResult"] {
    return this.readResultFile(this.resultFile());
  }

  /** The result the latest run moved aside before it started (prepare). */
  readPreviousResult(): UpdateStatus["lastResult"] {
    return this.readResultFile(this.previousResultFile());
  }

  private readResultFile(file: string): UpdateStatus["lastResult"] {
    try {
      const r: unknown = JSON.parse(readPowerShellText(file));
      if (!isRecord(r) || typeof r.ok !== "boolean") return null;
      return {
        ok: r.ok,
        finishedAt: typeof r.finishedAt === "string" ? r.finishedAt : "",
        // A tail the script cut (it keeps the last RESULT_LOG_TAIL characters) can begin
        // inside a URL's userinfo: its first partial line is not served.
        log: typeof r.log === "string" ? replyText(withoutSeveredFirstLine(r.log, r.log.length >= RESULT_LOG_TAIL)) : null,
        ...(r.ok && r.unchanged === true ? { unchanged: true } : {}),
        ...(!r.ok && r.untried === true ? { untried: true } : {}),
      };
    } catch {
      return null;
    }
  }

  /** Refuse a new update while a script lives: after a stall mark too, since a
   *  script that has not exited can still resume and restart the server. */
  refuseWhileRunning(): void {
    const child = this.applyChild;
    if (child && this.applyChildAlive()) {
      logUpdateEvent(`refused a new update: the earlier update script (pid ${child.pid}) has not exited yet`);
      if (this.stopFailure) throw new Error(this.stopFailure);
      throw new Error("An earlier update is still running; wait for it to finish, then try again.");
    }
  }

  /**
   * Before a spawn: the files the script reports through, and the env keys that
   * name them. Stale progress and live log are cleared, so the poller only reacts
   * to this run.
   *
   * The last result is moved aside (update-result.json.prev), never deleted, and
   * before the spawn, so that any result there afterwards is this run's: a script
   * that reports before the server follows it keeps its verdict. A move that fails
   * throws, and nothing is started: an older result left in place could be read as
   * this run's. A launch that throws after this puts it back (abandon). Whether the
   * release is held does not hang on this file: it is derived from the attempt
   * record (Updater.failedUpdate), so a result that is lost cannot read as "nothing
   * failed".
   */
  prepare(target: string | null): Record<string, string> {
    this.target = target;
    this.adoptedRun = false;
    this.applyStartedAt = Date.now();
    this.watchdog.touch(this.applyStartedAt);
    this.stallMark = null;
    this.lastStep = null;
    this.lastSaid = null;
    this.stopSent = false;
    this.holdingNotice = false;
    this.heldNotice = null;
    this.noticeSince = this.applyStartedAt;
    try {
      fs.renameSync(this.resultFile(), this.previousResultFile());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`Could not move the last update's result aside, so this update was not started: ${scrubError(err)}`, { cause: err });
      }
    }
    try {
      fs.writeFileSync(this.progressFile(), JSON.stringify({ step: "pull", at: new Date().toISOString() }));
    } catch {
      /* best-effort */
    }
    try {
      fs.writeFileSync(this.liveLogFile(), ""); // start each run from empty
    } catch {
      /* best effort */
    }
    this.liveLogOffset = 0;
    return {
      STAGE_UPDATE_RESULT: this.resultFile(),
      STAGE_UPDATE_PROGRESS: this.progressFile(),
      // Tailed into /log, so it narrates the update as it happens.
      STAGE_UPDATE_LIVE_LOG: this.liveLogFile(),
    };
  }

  /** After a spawn: hold the script until it exits, and poll what it writes. */
  follow(child: ReturnType<typeof spawn>): void {
    this.trackApplyChild(child);
    this.startProgressPolling();
  }

  private liveLogFile(): string {
    return path.join(getUserDataPath(), "update-live.log");
  }

  /** Forward the script's own `[update]` lines from its live log to /log. npm
   *  and vite's raw output stays in update.log, not flooding /log. */
  private drainLiveLog(): boolean {
    let text: string;
    try {
      text = fs.readFileSync(this.liveLogFile(), "utf8");
    } catch {
      return false; // not created yet
    }
    if (text.length <= this.liveLogOffset) return false;
    const fresh = text.slice(this.liveLogOffset);
    this.liveLogOffset = text.length;
    for (const raw of fresh.split("\n")) {
      const line = raw.trimEnd();
      if (!line.startsWith("[update]")) continue;
      this.lastSaid = line.replace(/^\[update\]\s?/, "");
      logUpdateEvent(this.lastSaid);
    }
    return true;
  }

  /**
   * Every second: forward the live log, broadcast a new step, and act on a
   * result newer than this run's start. ok=false leaves the server running on
   * the current version; ok=true means the script restarts it next, unless the
   * restart was deferred, and a server still here RESTART_BOUND_MS later was not
   * restarted: the new build waits for the operator, as a deferred one does.
   * Silence is marked at the stall timeout and stopped at the hard ceiling.
   */
  private startProgressPolling(): void {
    if (this.progressTimer) clearInterval(this.progressTimer);
    this.progressTimer = setInterval(() => {
      // Past a stall mark the phase is idle, but the script is watched for as
      // long as it lives: it may finish after all, or reach the hard ceiling.
      const markedStalled = this.host.run().phase !== "updating";
      if (markedStalled && !this.applyChildAlive()) {
        this.stopProgressPolling();
        return;
      }
      const result = this.readResult();
      // A run this process spawned moved the last result aside first (prepare), so any
      // result there is its own whatever the clock says; one adopted at boot is judged by time.
      const mine = result && (this.adoptedRun ? isThisRunsResult(result.finishedAt, this.applyStartedAt) : true);
      if (result && mine && result.finishedAt !== this.stallMark) {
        this.drainLiveLog();
        if (markedStalled) logUpdateEvent(`the update marked stalled finished after all (${result.ok ? "ok" : "failed"})`);
        if (result.ok && result.unchanged) {
          // Nothing moved (a checkout already past the newest release): nothing is
          // coming to restart this process, and nothing needs to. The "Updated to"
          // notice this run recorded names a release it did not install.
          logUpdateEvent("the update finished with nothing to install; the server keeps running");
          this.withdrawNotice("a run that installed nothing", false);
          this.host.set("idle", null);
          this.stopProgressPolling();
        } else if (result.ok) {
          this.restoreNotice();
          if (this.host.restartPending()) {
            // Deferred: nothing is coming to kill this process, and restart()
            // refuses while the phase says "updating".
            logUpdateEvent("build applied — restart deferred until the operator takes it");
            this.host.set("idle", null);
            this.stopProgressPolling();
          } else if (this.host.run().step !== "restarting") {
            logUpdateEvent("build succeeded — restarting into the new version");
            this.watchdog.touch(Date.now());
            this.host.set("updating", "restarting");
          } else if (this.watchdog.stalled(Date.now(), RESTART_BOUND_MS)) {
            const script = this.applyChildAlive() ? "is still running" : "has exited";
            const last = this.lastSaid ? `; it last said: ${this.lastSaid}` : "; see update.log";
            logUpdateEvent(
              `the restart into the new version did not happen within ${scrub(plural(RESTART_BOUND_MS / 60_000, "minute"))}; ` +
                `this server keeps running the old one, and the new build waits for a restart from Settings (the update script ${scrub(script + last, 600)})`,
            );
            this.restartWaits = true;
            this.host.set("idle", null);
            this.stopProgressPolling();
          }
        } else {
          // Failed apply — server lives on. Drop back to idle and show why.
          logUpdateEvent(`update${this.target ? ` to ${this.target}` : ""} FAILED — server left running on the current version${result.log ? ` (see update.log)` : ""}`);
          this.withdrawNotice("a failed update", false);
          this.host.set("idle", null);
          this.stopProgressPolling();
        }
        return;
      }
      const grew = this.drainLiveLog();
      const step = this.readProgressStep();
      // Against the step it was marked stalled at: the mark clears status.step.
      const advanced = step !== null && step !== (markedStalled ? this.lastStep : this.host.run().step);
      if (advanced) {
        logUpdateEvent(`step: ${step}`);
        this.host.set(this.host.run().phase, step);
      }
      if (grew || advanced) {
        this.watchdog.touch(Date.now());
        if (markedStalled) {
          // Quiet, not dead: a slow npm ci on a Pi prints nothing until it is done.
          logUpdateEvent("the update marked stalled is writing again; following it");
          this.stallMark = null;
          this.restoreNotice();
          this.host.set("updating", step ?? this.lastStep);
        }
        return;
      }
      // Silent past the hard ceiling: stop it. Not at the stall mark, because a
      // healthy install can be quiet that long, and stopping one mid-install
      // leaves the checkout half-installed. What makes a late finish safe is
      // the script asking the server before it restarts (see update.sh).
      if (!this.stopSent && this.watchdog.stalled(Date.now(), this.deps.hardStallMs ?? HARD_STALL_MS)) {
        this.stopSent = true;
        const ceiling = plural(Math.round((this.deps.hardStallMs ?? HARD_STALL_MS) / 60_000), "minute");
        logUpdateEvent(`the update has written nothing for ${ceiling}, the hard ceiling; stopping it`);
        this.withdrawNotice("a stopped update", true);
        this.stopApplyChild();
        if (!this.applyChildAlive()) this.stopProgressPolling();
        return;
      }
      // A script cannot report a failure it did not survive (killed, a power
      // cut, its working directory deleted), so silence is marked here or the
      // page sits on "Downloading update…" forever. A mark, not a kill.
      if (!markedStalled && this.watchdog.stalled(Date.now(), this.deps.stallMs)) {
        const silence = this.watchdog.silentFor(Date.now());
        const step = this.host.run().step ?? "pull";
        this.lastStep = this.host.run().step;
        const watching = this.applyChildAlive();
        logUpdateEvent(
          `update STALLED at step ${step} — nothing written for ${silence}` +
            (watching
              ? `; still watching it, and it is stopped after ${plural(Math.round((this.deps.hardStallMs ?? HARD_STALL_MS) / 60_000), "minute")} of silence`
              : "; giving up (see update.log)"),
        );
        this.writeMark(
          `The update stopped responding at the ${step} step — nothing was written for ${silence}. The server is still running the current version; see update.log.`,
        );
        this.withdrawNotice("a stalled update", true);
        this.host.set("idle", null);
        if (!watching) this.stopProgressPolling();
      }
    }, 1000);
    // Don't keep the event loop alive solely for this timer.
    this.progressTimer.unref?.();
  }

  /** Report the server's own verdict on a run (a stall, a stop that did not
   *  take) through the same result file the scripts use, so it survives a
   *  reload instead of living only in this process. Marked, so the poller does
   *  not read it as the script's. */
  private writeMark(log: string): void {
    const finishedAt = new Date().toISOString();
    this.stallMark = finishedAt;
    try {
      fs.writeFileSync(this.resultFile(), JSON.stringify({ ok: false, finishedAt, log }));
    } catch (err) {
      // Not fatal: the phase still drops back to idle in this process. Say so,
      // because the operator's page will then disagree after a reload.
      logUpdateEvent(`could not record the update's state: ${String(err)}`);
    }
  }

  /**
   * Take back the "Updated to" notice the updater recorded as this run started: a run
   * that failed, stalled or was stopped did not install what it names, and the next
   * page load would say it had. One recorded before the run is an earlier update's,
   * and stays. `keep` holds it for restoreNotice, since a stalled or
   * stopped script can still finish. Nothing is left to tell, so a failure is logged.
   */
  private withdrawNotice(what: string, keep: boolean): void {
    this.holdingNotice = keep;
    updateNoticesStore
      .update((cur) => {
        if (!keep) this.heldNotice = null;
        if (!cur.justUpdated || Date.parse(cur.justUpdated.at) < this.noticeSince) return cur;
        if (keep) this.heldNotice = cur.justUpdated;
        return { ...cur, justUpdated: null };
      })
      .catch((err: unknown) => logUpdateEvent(`could not take back the update notice of ${what}: ${scrubError(err)}`));
  }

  /** Put back the notice a stall mark or a stop took back: the run carried on after all.
   *  Queued behind the take-back, so it finds what that held. */
  private restoreNotice(): void {
    if (!this.holdingNotice) return;
    this.holdingNotice = false;
    updateNoticesStore
      .update((cur) => {
        const held = this.heldNotice;
        this.heldNotice = null;
        return held && !cur.justUpdated ? { ...cur, justUpdated: held } : cur;
      })
      .catch((err: unknown) => logUpdateEvent(`could not put back the update notice of an update that carried on: ${scrubError(err)}`));
  }

  /** Is the script the last apply spawned still running? */
  private applyChildAlive(): boolean {
    this.recoverApplyRecord();
    const child = this.applyChild;
    if (child === null || child.exited) return false;
    if (child.adopted && !pidAlive(child.pid)) {
      child.exited = true;
      logUpdateEvent(`the update script from before this server started (pid ${child.pid}) has exited; updates may start again`);
      this.clearApplyRecord();
      return false;
    }
    return true;
  }

  private applyRecordFile(): string {
    return path.join(getUserDataPath(), "update-script.json");
  }

  private recordChecked = false;

  /**
   * At boot (and before the first apply, whichever is first): a script an
   * earlier run of this server spawned may still be running, and this run has
   * no handle on it. A live one is held as if this run had spawned it, so a new
   * update is refused until it exits; a dead one's record is cleared.
   */
  recoverApplyRecord(): void {
    if (this.recordChecked) return;
    this.recordChecked = true;
    let rec: { pid?: unknown; bootAt?: unknown };
    try {
      rec = parseJson(fs.readFileSync(this.applyRecordFile(), "utf8"), "update-script.json") as typeof rec;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logUpdateEvent(`could not read the record of the last update script (${scrubError(err)}); clearing it`);
        this.clearApplyRecord();
      }
      return;
    }
    const pid = rec.pid;
    if (!Number.isInteger(pid) || (pid as number) <= 1 || typeof rec.bootAt !== "number") {
      logUpdateEvent("the record of the last update script is not one this build can read; clearing it");
      this.clearApplyRecord();
      return;
    }
    const sameBoot = Math.abs((this.deps.bootAt ?? osBootAt)() - rec.bootAt) <= SAME_BOOT_MS;
    if (!sameBoot || !pidAlive(pid as number)) {
      logUpdateEvent(`cleared the record of an earlier update script (pid ${pid}): it is no longer running`);
      this.clearApplyRecord();
      return;
    }
    this.applyChild = { pid: pid as number, exited: false, adopted: true };
    logUpdateEvent(`an update script from before this server started (pid ${pid}) is still running; new updates are refused until it exits`);
    this.watchAdopted();
  }

  /**
   * Watch an adopted script as this run's own is watched past a stall mark:
   * followed if it writes, and stopped at the hard ceiling. Its silence is
   * counted from its last write, not from this boot, so a restart does not
   * reset the ceiling. What it wrote before this run, and its old verdict, are
   * not news. The pid was checked against this boot at adoption and is asked
   * of the OS every tick, so a reused pid has at most a tick to be mistaken
   * for it.
   */
  private watchAdopted(): void {
    const now = Date.now();
    this.applyStartedAt = now;
    this.noticeSince = 0;
    this.target = null;
    this.adoptedRun = true;
    this.stallMark = null;
    this.stopSent = false;
    this.lastStep = this.readProgressStep();
    let lastWrite = 0;
    for (const file of [this.liveLogFile(), this.progressFile()]) {
      try {
        lastWrite = Math.max(lastWrite, fs.statSync(file).mtimeMs);
      } catch {
        /* not written yet */
      }
    }
    this.watchdog.touch(lastWrite > 0 ? Math.min(lastWrite, now) : now);
    try {
      this.liveLogOffset = fs.readFileSync(this.liveLogFile(), "utf8").length;
    } catch {
      this.liveLogOffset = 0;
    }
    this.startProgressPolling();
  }

  private writeApplyRecord(pid: number): void {
    try {
      fs.writeFileSync(this.applyRecordFile(), JSON.stringify({ pid, bootAt: (this.deps.bootAt ?? osBootAt)() }));
    } catch (err) {
      logUpdateEvent(`could not record the update script's pid (${scrubError(err)}); a restart before it exits will not know it is running`);
    }
  }

  private clearApplyRecord(): void {
    try {
      fs.rmSync(this.applyRecordFile(), { force: true });
    } catch (err) {
      logUpdateEvent(`could not clear the record of the last update script (${scrubError(err)})`);
    }
  }

  /** Hold the spawned script until it exits. A spawn that failed has no pid
   *  and nothing to wait for. */
  private trackApplyChild(child: ReturnType<typeof spawn>): void {
    const pid = child.pid;
    if (!Number.isInteger(pid) || (pid as number) <= 1) {
      this.applyChild = null;
      return;
    }
    const held: ApplyChild = { pid: pid as number, exited: false };
    this.applyChild = held;
    this.stopFailure = null;
    this.recordChecked = true; // this run's own script supersedes any record
    this.writeApplyRecord(held.pid);
    const gone = () => {
      if (held.exited) return;
      held.exited = true;
      if (this.applyChild === held) this.clearApplyRecord();
    };
    child.once?.("exit", gone);
    child.once?.("error", gone);
  }

  /**
   * Stop a stalled script and everything it started.
   *
   * The script is spawned detached, so it leads its own process group (on
   * POSIX), and signalling the group reaches git, npm and the build under it.
   * SIGTERM first, so git can remove its lock files; SIGKILL for whatever is
   * left after the grace period. Windows has no process group: taskkill /T
   * walks the tree.
   */
  private stopApplyChild(): void {
    const child = this.applyChild;
    if (!child || child.exited) {
      logUpdateEvent("no update script is left to stop");
      return;
    }
    const pid = child.pid;
    if ((this.deps.platform ?? process.platform) === "win32") {
      logUpdateEvent(`stopping the update script (pid ${pid}) and everything it started`);
      (this.deps.execFile ?? execFile)("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
        if (err) this.stopFailed(pid, "taskkill", err);
      });
      return;
    }
    if (!this.signalApplyGroup(pid, "SIGTERM")) return;
    logUpdateEvent(`stopping the update script (pid ${pid}) and everything it started`);
    const graceMs = this.deps.stopGraceMs ?? STOP_GRACE_MS;
    armTimeout(() => {
      // The group, not the leader: a child that outlived its script still holds
      // the tree. A group id is not reused while any member lives.
      if (this.signalApplyGroup(pid, "SIGKILL")) {
        logUpdateEvent(`the update script (pid ${pid}) was still running ${graceMs / 1000} s after SIGTERM; sent SIGKILL`);
      }
    }, graceMs).unref?.();
  }

  /** Signal the script's process group. False when there is nothing left to
   *  signal, or the signal could not be sent (said on the log). */
  private signalApplyGroup(pid: number, signal: NodeJS.Signals): boolean {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
      this.stopFailed(pid, signal, err);
      return false;
    }
  }

  /**
   * A stop that did not take. The script still counts as running, so new
   * updates stay refused; say so on the log, in the update's result (what the
   * panel shows), and in the refusal, each with the way out: end the process by
   * hand (docs/ops/updates-and-logs.md), after which updates start again.
   */
  private stopFailed(pid: number, how: string, err: unknown): void {
    const why = `Could not stop the update script (pid ${pid}, ${how}): ${scrubError(err)}`;
    this.stopFailure =
      `${why}. New updates are refused until it exits. End process ${pid} by hand ` +
      `(Task Manager, or kill on Linux and macOS), and updates start again.`;
    logUpdateEvent(`could not stop the update script (pid ${pid}, ${how}): ${scrubError(err)}; new updates are refused until it exits`);
    this.writeMark(this.stopFailure);
    this.host.broadcast();
  }

  private stopProgressPolling(): void {
    this.watchdog.end();
    this.progressTimer = clearedInterval(this.progressTimer);
  }
}

/** Is there a process with this pid? EPERM means there is, owned by someone else. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
