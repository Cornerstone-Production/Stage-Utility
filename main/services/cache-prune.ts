// Shared disk-cache pruning. The photo + attachment caches are content-addressed
// and never overwrite, so without pruning they grow without bound — a real
// concern on a Raspberry Pi running for months. This evicts by age first, then
// enforces a total-size cap (oldest-first) as a backstop. Pruned cache files are
// re-fetched on demand, so eviction is always safe. The Resi history, which cannot be
// fetched again, is pruned here by age alone, with no cap.

import * as fs from "fs/promises";
import * as path from "path";
import { errorMessage, isNotFound } from "./errors.js";
import { scrub } from "./scrub.js";

export interface PruneOptions {
  /** What the cache is called in the log line a failed prune writes. */
  label: string;
  /** Delete files whose mtime is older than this many ms. */
  maxAgeMs: number;
  /** After the age pass, if the dir still exceeds this, delete oldest-first. */
  maxBytes: number;
  /** After the age pass, if the dir still holds more files than this, delete oldest-first. */
  maxFiles?: number;
}

export interface PruneResult {
  removed: number;
  freedBytes: number;
  /** Entries that could not be read or deleted. A file that vanished is not one. */
  failed: number;
  /** Files left in the directory, and their bytes. */
  keptFiles: number;
  keptBytes: number;
}

/**
 * Prune one cache directory. A missing directory or a file that vanished is
 * nothing to do; any other failure is counted in `failed` and said once on the
 * log, not once per file.
 */
export async function pruneCacheDir(dir: string, opts: PruneOptions): Promise<PruneResult> {
  let entries: string[];
  const errors: unknown[] = [];
  const report = (): void => {
    if (errors.length === 0) return;
    console.warn(
      `[cache-maintenance] could not prune ${errors.length} file(s) in the ${scrub(opts.label)} cache, it may be growing: ${scrub(errorMessage(errors[0]))}`,
    );
  };
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    if (isNotFound(err)) return { removed: 0, freedBytes: 0, failed: 0, keptFiles: 0, keptBytes: 0 };
    errors.push(err);
    report();
    return { removed: 0, freedBytes: 0, failed: 1, keptFiles: 0, keptBytes: 0 };
  }

  const now = Date.now();
  const files: { file: string; mtime: number; size: number }[] = [];
  for (const name of entries) {
    const fp = path.join(dir, name);
    try {
      const st = await fs.stat(fp);
      if (st.isFile()) files.push({ file: fp, mtime: st.mtimeMs, size: st.size });
    } catch (err) {
      if (!isNotFound(err)) errors.push(err);
    }
  }

  let removed = 0;
  let freedBytes = 0;

  // 1. Age-based eviction.
  const survivors: typeof files = [];
  for (const f of files) {
    if (now - f.mtime > opts.maxAgeMs) {
      try {
        await fs.unlink(f.file);
        removed++;
        freedBytes += f.size;
      } catch (err) {
        if (!isNotFound(err)) errors.push(err);
      }
    } else {
      survivors.push(f);
    }
  }

  // 2. Size and count caps — delete oldest until under both.
  const maxFiles = opts.maxFiles ?? Infinity;
  let total = survivors.reduce((n, f) => n + f.size, 0);
  let count = survivors.length;
  if (total > opts.maxBytes || count > maxFiles) {
    survivors.sort((a, b) => a.mtime - b.mtime);
    for (const f of survivors) {
      if (total <= opts.maxBytes && count <= maxFiles) break;
      try {
        await fs.unlink(f.file);
        removed++;
        freedBytes += f.size;
        total -= f.size;
        count--;
      } catch (err) {
        if (isNotFound(err)) {
          total -= f.size;
          count--;
        } else errors.push(err);
      }
    }
  }

  report();
  return { removed, freedBytes, failed: errors.length, keptFiles: count, keptBytes: total };
}
