// backup-scheduler.ts — unattended backups on an interval the operator picks.
//
// Writes a config snapshot and, optionally, a data archive into a destination
// directory, keeping the most recent N of each and deleting the rest.
//
// The destination is a plain path, which is what makes off-box storage possible
// without this file knowing anything about it: point it at a mounted SMB or NFS
// share and the backups land on the NAS. No credentials here, no protocol
// implementation, nothing to keep maintained.
//
// Three safeguards worth naming. What a run is due by is persisted, so a box that is
// off for a week runs one backup on the next boot rather than none — and equally not
// one per missed interval. A run that fails leaves the previous backups untouched:
// pruning happens after a successful write, never before. And a scheduled run keeps
// out of a service, for a bounded time (held).

import { clampSchedule } from "./settings-rules.js";
import { errorMessage, isNotFound } from "./errors.js";
import { replyText } from "./reply-error.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { buildArchive } from "./archive/archive-bundle.js";
import { getUserDataPath } from "./app-paths.js";
import { addZonedDays, clockWithDayOf } from "./app-timezone.js";
import { configSnapshot, RestoreBusyError } from "./config-snapshot.js";
import { restartLock } from "./service-activity.js";
import { serviceWindow } from "./service-window.js";
import { settingsStore } from "./settings-store.js";
import { plural } from "./plural.js";
import { atomicWrite } from "./write-queue.js";
import { scrub, scrubCause } from "./scrub.js";
import { backoffMs, clearedInterval } from "./timers.js";

export interface BackupSchedule {
  enabled: boolean;
  /** How often to run, in days. */
  intervalDays: number;
  /** How many of each kind to keep. */
  keep: number;
  /** Also write the (much larger) data archive. */
  includeArchive: boolean;
  /** Where to write. Blank = `<data>/backups`. A mounted share puts them off-box. */
  destination: string;
  /** ISO time of the last successful run, for the UI and for scheduling. */
  lastRunAt?: string | null;
  /** ISO time the interval is counted from: the last run by hand, else the first run. Absent on a schedule an older build saved: lastRunAt. */
  countedFrom?: string | null;
  /** Why the last run failed, or null when it succeeded. */
  lastError?: string | null;
}

export const DEFAULT_BACKUP_SCHEDULE: BackupSchedule = {
  enabled: false,
  intervalDays: 7,
  keep: 10,
  includeArchive: true,
  destination: "",
  lastRunAt: null,
  lastError: null,
};

/** How often to check whether a backup is due. Coarse on purpose — the interval
 *  is measured in days, so a missed minute never matters. */
const TICK_MS = 15 * 60_000;

const DAY_MS = 24 * 60 * 60_000;
/** How far past due a scheduled run goes ahead with a service live. Outside one, a day. */
const LIVE_HOLD_MS = 2 * DAY_MS;

const CONFIG_PREFIX = "config-";
const ARCHIVE_PREFIX = "archive-";

/** A filename-safe stamp, so the newest sorts last and a name never collides. */
function stamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-").replace("Z", "");
}

class BackupScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The run in flight, or null. */
  private running: Promise<BackupSchedule> | null = null;
  /** Set by a config restore while it lands (pause). */
  private paused = false;
  /** When start() last ran: what a schedule that has never run is due from. */
  private since = 0;
  /** Scheduled runs failed in a row, and when the next may start. */
  private failures = 0;
  private retryAt = 0;
  /** What held() has said, by the due time it said it of. */
  private readonly said = new Set<string>();

  async getSchedule(): Promise<BackupSchedule> {
    const s = await settingsStore.load();
    return { ...DEFAULT_BACKUP_SCHEDULE, ...(s.backupSchedule ?? {}) };
  }

  async setSchedule(partial: Partial<BackupSchedule>): Promise<BackupSchedule> {
    const next = await this.patchSchedule(clampSchedule(partial));
    this.start(); // pick up a changed interval without waiting for the old one
    return next;
  }

  /**
   * Merge `patch` into the schedule as it is when the write runs, not as it was
   * read earlier: a run reads it before building an archive that can take
   * minutes, and saving that copy back put a schedule changed meanwhile back
   * the way it was (backups turned off came back on).
   */
  private async patchSchedule(patch: Partial<BackupSchedule>): Promise<BackupSchedule> {
    const saved = await settingsStore.updateKey("backupSchedule", (current) => ({ ...DEFAULT_BACKUP_SCHEDULE, ...(current ?? {}), ...patch }));
    return { ...DEFAULT_BACKUP_SCHEDULE, ...saved };
  }

  /** Where backups are written. Blank destination keeps them in the data dir. */
  async destinationDir(): Promise<string> {
    const { destination } = await this.getSchedule();
    return destination || path.join(getUserDataPath(), "backups");
  }

  start(): void {
    this.stop();
    this.since = Date.now();
    this.failures = this.retryAt = 0; // a changed destination is tried at once
    this.said.clear();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    void this.tick(); // catch up on a boot that missed one
  }

  stop(): void {
    this.timer = clearedInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running || this.paused) return;
    const sched = await this.getSchedule();
    const now = Date.now();
    if (!sched.enabled || now < this.retryAt) return;
    const due = nextDue(sched, this.since);
    // Both again, after the await above: a restore may have paused runs meanwhile, or another run begun.
    if (due > now || this.running || this.paused || this.held(due, now)) return;
    try {
      if (!(await this.runNow(true)).lastError) return;
    } catch (err) {
      if (err instanceof RestoreBusyError) {
        console.log("[backup] the scheduled backup waits: a config restore is landing. It runs on the next check if the server does not restart first");
        return;
      }
      // Its result could not be saved in settings.json: a failed run too, or every check would write one more copy.
      console.error("[backup] what the scheduled backup came to could not be saved, so Settings does not show it:", scrubCause(errorMessage(err)));
    }
    const wait = backoffMs(++this.failures, TICK_MS, DAY_MS);
    this.retryAt = now + wait - TICK_MS / 2; // half a check early, so the check at that time takes it
    console.log(`[backup] the scheduled backup is tried again at ${scrub(clockWithDayOf(now + wait, now))}`);
  }

  /**
   * Does the scheduled run due at `due` wait? For a service that is live, or may be
   * (restartLock, as an update asks), and for the window around one. Never for good:
   * a day past due the window stops holding it, and at LIVE_HOLD_MS so does a live
   * service, since one left live would stop backups with nothing to show for it.
   * Each decision is said once for each due time.
   */
  private held(due: number, now: number): boolean {
    const say = (what: string, line: string) => {
      if (this.said.has(`${what} ${due}`)) return;
      this.said.add(`${what} ${due}`);
      console.log(`[backup] the scheduled backup due at ${scrub(clockWithDayOf(due, now))} ${scrub(line, 600)}`);
    };
    const late = now - due;
    const lock = restartLock();
    const live = lock.reasons.join("; ");
    if (lock.active && late < LIVE_HOLD_MS) {
      say("live", `waits: ${live}`);
      if (late >= DAY_MS) say("day", `is a day late and still waits: ${live}. It runs from ${clockWithDayOf(due + LIVE_HOLD_MS, now)} whatever is live`);
      return true;
    }
    const inWindow = serviceWindow.activeUntil(now) !== null;
    if (inWindow && late < DAY_MS) {
      say("window", "waits for the service window open now to close");
      return true;
    }
    if (lock.active || inWindow) say("anyway", `is ${plural(Math.floor(late / DAY_MS), "day")} late, so it runs now: ${lock.active ? live : "a service window is open"}`);
    return false;
  }

  /**
   * Write one backup set. Also the "Back up now" button, which nothing holds and
   * which sets the time of day the next ones run at.
   *
   * `lastRunAt` advances only on success, so a failing destination — an unmounted
   * share, a full disk — is retried (tick) instead of being silently
   * skipped for a whole interval. A second call while one runs answers that
   * run's result, not the schedule from before it.
   */
  async runNow(scheduled = false): Promise<BackupSchedule> {
    if (this.paused) throw configSnapshot.busy("backup");
    if (this.running) return this.running;
    this.running = this.run(scheduled);
    try {
      return await this.running;
    } finally {
      this.running = null;
    }
  }

  /**
   * Hold every run until the returned resume, for a config restore: a run's last
   * step saves settings.json from the store's cache, which would land over the
   * restored file. Refused, never waited for, while a run is in flight: its
   * destination may be a share or a stick whose write never returns, and a
   * restore waiting on it held every other writer paused until a restart.
   * Synchronous, so no run can start between the check and the hold. A restore
   * that lands restarts the server and never resumes.
   */
  pause(): () => void {
    if (this.running) {
      throw new RestoreBusyError("A backup is being written; nothing was changed. Try the restore again when it finishes. If it never does, check the backup destination, or restart the server.");
    }
    this.paused = true;
    return () => {
      this.paused = false;
    };
  }

  /**
   * Prune after a backup landed. A failure is said here and does not fail the
   * run: the backup is good, and a failed run leaves lastRunAt alone, so every
   * tick would write one more copy the same prune cannot remove.
   */
  private async pruneOrSay(dir: string, prefix: string, keep: number, ext: string): Promise<void> {
    try {
      await prune(dir, prefix, keep, ext);
    } catch (err) {
      console.warn(
        `[backup] the backup was written, but older ${scrub(prefix)}*${scrub(ext)} copies in ${scrub(dir)} could not be removed, so more than ${scrub(keep)} are kept: ${scrubCause(errorMessage(err))}`,
      );
    }
  }

  private async run(scheduled: boolean): Promise<BackupSchedule> {
    try {
      const sched = await this.getSchedule();
      const dir = await this.destinationDir();
      await fs.mkdir(dir, { recursive: true });
      const started = new Date();
      const at = stamp(started);
      const from = scheduled ? countedFrom(sched) : NaN;

      // Both built before either is written. The archive refuses while a
      // recorded file cannot be read, and a run that had written its config
      // first left one more unpruned copy behind on every retry.
      const bundle = await configSnapshot.build(`Automatic ${at}`);
      const archive = sched.includeArchive ? await buildArchive() : null;
      await atomicWrite(path.join(dir, `${CONFIG_PREFIX}${at}.json`), JSON.stringify(bundle, null, 2));
      if (archive) await atomicWrite(path.join(dir, `${ARCHIVE_PREFIX}${at}.zip`), archive);

      console.log(`[backup] wrote ${scrub(at)} to ${scrub(dir)}`);
      const saved = await this.patchSchedule({ lastRunAt: new Date().toISOString(), lastError: null, countedFrom: new Date(from || started).toISOString() });

      // Only after a write that landed and was saved as run: a run that fails is
      // made again, and each one would remove a copy that is still good.
      await this.pruneOrSay(dir, CONFIG_PREFIX, sched.keep, ".json");
      if (sched.includeArchive) await this.pruneOrSay(dir, ARCHIVE_PREFIX, sched.keep, ".zip");

      this.failures = this.retryAt = 0;
      return saved;
    } catch (err) {
      // A restore began while this run was starting: refused whole, with nothing
      // saved, since saving lastError would write settings.json under the restore.
      if (err instanceof RestoreBusyError) throw err;
      const msg = errorMessage(err);
      console.error("[backup] failed:", scrubCause(msg));
      // Kept in settings and in every backup: no file named. The line above has the full text.
      return this.patchSchedule({ lastError: replyText(msg) });
    }
  }
}

/** When the interval is counted from (epoch ms); NaN with no run yet, or a time that does not parse. */
const countedFrom = (sched: BackupSchedule): number => Date.parse(sched.countedFrom ?? sched.lastRunAt ?? "");

/**
 * When the next scheduled run is due (epoch ms): the first whole number of
 * intervals from countedFrom that is after the last run, at the same time of day in
 * the app's zone. Counted from there and not from the last run, whose time is when
 * it finished, or was let through, so the time of day would creep; and not from one
 * due time to the next, where an hour a clock change skips would move it for good.
 * With no run yet, `neverRun`: enabling a schedule produces one promptly.
 */
export function nextDue(sched: BackupSchedule, neverRun: number): number {
  const from = countedFrom(sched);
  const last = Date.parse(sched.lastRunAt ?? "");
  if (Number.isNaN(from) || Number.isNaN(last)) return neverRun;
  for (let n = Math.floor((last - from) / (sched.intervalDays * DAY_MS)); ; n++) {
    const due = addZonedDays(from, n * sched.intervalDays);
    if (due > last) return due;
  }
}

/** Match only names this scheduler writes. A shared destination may hold
 *  another tool's backups or other operator files that pruning must preserve. */
export function ownBackupPattern(prefix: string, ext: string): RegExp {
  return new RegExp(`^${prefix}\\d{4}-\\d{2}-\\d{2}T[\\d-]+\\${ext}$`);
}

/** Delete all but the newest `keep` files this scheduler wrote with `prefix`.
 *  A folder that is not there holds nothing to delete; any other failure to
 *  list or delete throws. */
export async function prune(dir: string, prefix: string, keep: number, ext: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  const pattern = ownBackupPattern(prefix, ext);
  // The stamp is lexicographically ordered, so a plain sort is newest-last.
  const mine = names.filter((n) => pattern.test(n)).sort();
  const doomed = mine.slice(0, Math.max(0, mine.length - Math.max(1, keep)));
  for (const n of doomed) await fs.rm(path.join(dir, n), { force: true });
  return doomed;
}

export const backupScheduler = new BackupScheduler();
