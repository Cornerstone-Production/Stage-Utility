// Adopt a store's legacy file when the new name is absent.
// If both names exist, the new file wins and the old one stays available for recovery.
//
// Boot adopts eagerly because snapshots read by the new names, even for untouched stores.
// DataStore also adopts before first use so scripts and tests can use a store directly.
// Boot returns per-file failures. Direct adoption throws.

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { getUserDataPath } from "./app-paths.js";
import { errnoCode, errorMessage } from "./errors.js";
import { fileExists } from "./file-exists.js";
import { renamedStores, type RenamedFrom } from "./store-registry.js";

export type AdoptOutcome = "moved" | "kept-current" | "none";

export interface AdoptionReport {
  current: string;
  legacy: string;
  outcome: AdoptOutcome;
}

export interface AdoptionFailure {
  logTag: string;
  current: string;
  legacy: string;
  error: string;
}

/** Outcomes already reached in this process, by directory and file. Memoised so a
 *  store's first read and the boot pass cannot both rename (the second would find
 *  nothing and throw ENOENT) or both report the same standoff. */
const settled = new Map<string, Promise<AdoptOutcome>>();

/** Forget what was settled. For tests that reuse a directory; production never calls it. */
export function resetStoreFileAdoptionForTests(): void {
  settled.clear();
}

async function adopt(dir: string, current: string, legacy: RenamedFrom): Promise<AdoptOutcome> {
  const from = path.join(dir, legacy.filename);
  const to = path.join(dir, current);
  if (!(await fileExists(from))) return "none";
  if (!(await fileExists(to)) && (await moveUnlessThere(from, to))) {
    console.log(`[${legacy.logTag}] moved ${legacy.filename} to ${current} (renamed in this version; contents unchanged)`);
    return "moved";
  }
  console.warn(
    `[${legacy.logTag}] ${legacy.filename} and ${current} both exist: using ${current} and leaving ` +
      `${legacy.filename} untouched. Nothing was deleted; remove ${legacy.filename} yourself once you are sure ${current} is the one to keep.`,
  );
  return "kept-current";
}

/**
 * Move `from` to `to` unless something is at `to` by the time it lands: false then, with `from`
 * untouched. A rename replaces what is there, and a writer outside this process (a restore, a
 * hand copy) can put the current file down between the caller's look and the move.
 * A hard link fails when `to` exists, so link and then unlink does not; a filesystem with
 * no hard links (FAT, some network shares) falls back to a rename after a second look.
 */
async function moveUnlessThere(from: string, to: string): Promise<boolean> {
  try {
    await fs.link(from, to);
  } catch (err) {
    const code = errnoCode(err);
    if (code === "EEXIST") return false;
    if (code === undefined || !["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code)) throw err;
    if (await fileExists(to)) return false;
    await fs.rename(from, to);
    return true;
  }
  await fs.unlink(from);
  return true;
}

/** Bring one store's old file forward, once per process. Throws if the move fails. */
export function adoptLegacyStoreFile(dir: string, current: string, legacy: RenamedFrom): Promise<AdoptOutcome> {
  const key = `${dir}\u0000${current}`;
  let pending = settled.get(key);
  if (!pending) {
    pending = adopt(dir, current, legacy);
    settled.set(key, pending);
    // A failed move is not remembered as settled: the next caller tries again
    // and sees the same error, rather than a store reading a file that was
    // never put in place.
    pending.catch(() => settled.delete(key));
  }
  return pending;
}

/**
 * Bring every registered store's old file forward. Run once at boot, before any
 * store is read.
 *
 * Returns what moved and what could not, and does not throw: the caller owns
 * what the operator is told, and one file that cannot move must not stop the
 * others being tried.
 */
export async function adoptLegacyStoreFiles(
  dir: string = getUserDataPath(),
): Promise<{ reports: AdoptionReport[]; failures: AdoptionFailure[] }> {
  const reports: AdoptionReport[] = [];
  const failures: AdoptionFailure[] = [];
  for (const s of renamedStores()) {
    try {
      reports.push({ current: s.filename, legacy: s.renamedFrom.filename, outcome: await adoptLegacyStoreFile(dir, s.filename, s.renamedFrom) });
    } catch (err) {
      failures.push({ logTag: s.renamedFrom.logTag, current: s.filename, legacy: s.renamedFrom.filename, error: errorMessage(err) });
    }
  }
  return { reports, failures };
}
