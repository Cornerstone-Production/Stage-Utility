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
// Two safeguards worth naming. The due-time is persisted, so a box that is off for
// a week runs one backup on the next boot rather than none — and equally not one
// per missed interval. And a run that fails leaves the previous backups untouched:
// pruning happens after a successful write, never before.

import { clampSchedule } from "./settings-rules.js";
import { errorMessage } from "./errors.js";
import { replyText } from "./reply-error.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { buildArchive } from "./archive/archive-bundle.js";
import { getUserDataPath } from "./app-paths.js";
import { configSnapshot, RestoreBusyError } from "./config-snapshot.js";
import { settingsStore } from "./settings-store.js";
import { atomicWrite } from "./write-queue.js";
import { scrub, scrubCause } from "./scrub.js";
import { clearedInterval } from "./timers.js";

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

  async getSchedule(): Promise<BackupSchedule> {
    const s = await settingsStore.load();
    return { ...DEFAULT_BACKUP_SCHEDULE, ...(s.backupSchedule ?? {}) };
  }

  async setSchedule(partial: Partial<BackupSchedule>): Promise<BackupSchedule> {
    const next = { ...(await this.getSchedule()), ...clampSchedule(partial) };
    await settingsStore.patch({ backupSchedule: next });
    this.start(); // pick up a changed interval without waiting for the old one
    return next;
  }

  /** Where backups are written. Blank destination keeps them in the data dir. */
  async destinationDir(): Promise<string> {
    const { destination } = await this.getSchedule();
    return destination || path.join(getUserDataPath(), "backups");
  }

  start(): void {
    this.stop();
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
    if (!sched.enabled) return;
    if (!isDue(sched, Date.now())) return;
    // Again after the awaits above: a restore may have paused runs meanwhile.
    if (this.paused) return;
    try {
      await this.runNow();
    } catch (err) {
      // Only a restore landing refuses a run (the rest is lastError); the next check runs it.
      if (!(err instanceof RestoreBusyError)) throw err;
      console.log("[backup] the scheduled backup waits: a config restore is landing. It runs on the next check if the server does not restart first");
    }
  }

  /**
   * Write one backup set. Also the "Back up now" button.
   *
   * `lastRunAt` advances only on success, so a failing destination — an unmounted
   * share, a full disk — is retried on the next tick instead of being silently
   * skipped for a whole interval.
   */
  async runNow(): Promise<BackupSchedule> {
    if (this.paused) throw configSnapshot.busy("backup");
    if (this.running) return this.getSchedule();
    this.running = this.run();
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

  private async run(): Promise<BackupSchedule> {
    try {
      const sched = await this.getSchedule();
      const dir = await this.destinationDir();
      await fs.mkdir(dir, { recursive: true });
      const at = stamp(new Date());

      // Both built before either is written. The archive refuses while a
      // recorded file cannot be read, and a run that had written its config
      // first left one more unpruned copy behind on every retry.
      const bundle = await configSnapshot.build(`Automatic ${at}`);
      const archive = sched.includeArchive ? await buildArchive() : null;
      await atomicWrite(path.join(dir, `${CONFIG_PREFIX}${at}.json`), JSON.stringify(bundle, null, 2));
      if (archive) await atomicWrite(path.join(dir, `${ARCHIVE_PREFIX}${at}.zip`), Buffer.from(archive));

      // Only after a successful write — a failed run must not delete the copies
      // that are still good.
      await prune(dir, CONFIG_PREFIX, sched.keep, ".json");
      if (sched.includeArchive) await prune(dir, ARCHIVE_PREFIX, sched.keep, ".zip");

      console.log(`[backup] wrote ${scrub(at)} to ${scrub(dir)}`);
      return this.persistResult(sched, { lastRunAt: new Date().toISOString(), lastError: null });
    } catch (err) {
      // A restore began while this run was starting: refused whole, with nothing
      // saved, since saving lastError would write settings.json under the restore.
      if (err instanceof RestoreBusyError) throw err;
      const msg = errorMessage(err);
      console.error("[backup] failed:", scrubCause(msg));
      // Kept in settings and in every backup: no file named. The line above has the full text.
      return this.persistResult(await this.getSchedule(), { lastError: replyText(msg) });
    }
  }

  private async persistResult(sched: BackupSchedule, patch: Partial<BackupSchedule>): Promise<BackupSchedule> {
    const next = { ...sched, ...patch };
    await settingsStore.patch({ backupSchedule: next });
    return next;
  }
}

/** Is a backup due? Never run means yes, so enabling it produces one promptly. */
export function isDue(sched: BackupSchedule, now: number): boolean {
  if (!sched.lastRunAt) return true;
  const last = Date.parse(sched.lastRunAt);
  if (!Number.isFinite(last)) return true; // unparseable — treat as never run
  return now - last >= sched.intervalDays * 24 * 60 * 60 * 1000;
}

/**
 * Files this scheduler itself wrote: prefix + the exact stamp + extension.
 *
 * A bare `startsWith(prefix)` was not good enough to delete by. The destination
 * is a plain path so it can point at a share, and an operator pointing it at an
 * existing backups folder on the NAS — which is the obvious thing to do — could
 * already hold `config-2024.json` or `archive-old.zip` from another tool. prune
 * would delete those on its first successful run, silently. The project's rule is
 * that an operator's data is never deleted to tidy something up, and a file this
 * app did not write is by definition theirs.
 */
export function ownBackupPattern(prefix: string, ext: string): RegExp {
  return new RegExp(`^${prefix}\\d{4}-\\d{2}-\\d{2}T[\\d-]+\\${ext}$`);
}

/** Delete all but the newest `keep` files this scheduler wrote with `prefix`. */
export async function prune(dir: string, prefix: string, keep: number, ext: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const pattern = ownBackupPattern(prefix, ext);
  // The stamp is lexicographically ordered, so a plain sort is newest-last.
  const mine = names.filter((n) => pattern.test(n)).sort();
  const doomed = mine.slice(0, Math.max(0, mine.length - Math.max(1, keep)));
  for (const n of doomed) await fs.rm(path.join(dir, n), { force: true });
  return doomed;
}

export const backupScheduler = new BackupScheduler();
