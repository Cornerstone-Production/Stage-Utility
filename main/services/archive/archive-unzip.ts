// archive-unzip.ts — unpacking an uploaded data archive without letting it grow
// past what a real one could be.
//
// The upload is capped at 128 MB compressed (MAX_UPLOAD_BODY_BYTES), but deflate
// packs about a thousand to one: a 400 KB zip once expanded to 419 MB in 3.6 s,
// all of it held in memory, before anything looked at it. These caps bound what
// an archive may unpack to.
//
// Sized from a heavy install, three services a week for three years (468). At
// the typical 0.45 MB a service (docs/data-archive.md) that is 210 MB unpacked,
// and four times it, 840 MB, rounds to TOTAL. A long service, with both CSVs at
// the live poller's 1 Hz tick (spl.csv 2.5 h x 8 metrics 0.96 MB, attendance.csv
// 3.5 h 0.48 MB, the rest 0.12 MB), is 1.56 MB: 730 MB for the same install,
// 104 MB zipped, still under TOTAL. Four times that, 2.9 GB, is past what a
// Pi's card should take for a moment's scratch.
//
// Entries are inflated straight to files in a scratch folder (UnpackedArchive),
// never held: a Pi has 1 to 4 GB of memory, and a heavy archive unpacks to more
// than that. Only the zip itself, as uploaded, stays in memory.
//
// The largest single entry is stores/spl-history.json, at most about 56 KB a
// service, 26 MB; ENTRY is four times that, rounded up.
//
// RATIO stops the cheapest bomb the byte caps allow: eight 127 MB entries of
// zeros zip to 1 MB and pass both, then fill a gigabyte. It covers only data
// that packs past 100 to 1: a 53 to 1 bomb of eight 127 MB entries passes it and
// every other cap, and fills 1016 MB of scratch on disk. Measured on that heavy archive,
// deflate level 6 as the export writes it: spl.csv 6.5 to 1 (19 for a meter
// reading one constant metric), attendance.csv 7 (15 in an empty room),
// events.csv 12, baptism.csv 10, manifest.json 12, the spl, attendance and
// baptism stores 12 to 14, and service-timeline.json 34, the highest. Zeros
// pack about 1000 to 1. 100 is three times the highest real file.

import * as fs from "node:fs";
import * as path from "node:path";

import { getUserDataPath } from "../app-paths.js";
import { formatBytes } from "../bytes-format.js";
import { errorMessage } from "../errors.js";
import { scrub, scrubCause } from "../scrub.js";
import { type UnzipLimits, ZipLimitError, inflateBounded } from "../zip-bounded.js";

export type { UnzipLimits };

const MB = 1024 * 1024;

/**
 * ENTRIES because the streaming pass costs more than linear in how many there
 * are: 300,000 empty entries, a 27 MB zip, held the server 69 s at 859 MB. A
 * heavy install's archive holds about 3,000 (468 services, four or five raw
 * files each, rolled files included, and the stores); 10,000 is three times that.
 */
export const ARCHIVE_UNZIP_LIMITS: UnzipLimits = { total: 1024 * MB, entry: 128 * MB, ratio: 100, entries: 10_000 };

/** An archive refused for what it holds, as opposed to one that is not a zip. */
export class ArchiveRefusedError extends Error {
  readonly status = 400;
  constructor(reason: string) {
    super(reason);
    this.name = "ArchiveRefusedError";
  }
}

/** The one place a refusal is made, so every one is on an [archive] line. */
export function refuseArchive(reason: string): ArchiveRefusedError {
  console.warn(`[archive] refused an archive: ${scrub(reason, 400)}`);
  return new ArchiveRefusedError(reason);
}

function tooTight(name: string, limits: UnzipLimits): ArchiveRefusedError {
  return refuseArchive(
    `${scrub(name, 120)} in that archive packs more tightly than any real one (over ${limits.ratio} to 1). Nothing was imported.`,
  );
}

function tooBig(name: string | null, limits: UnzipLimits): ArchiveRefusedError {
  return refuseArchive(
    name === null
      ? `That archive unpacks to more than ${formatBytes(limits.total, { whole: true })}, more than any real one. Nothing was imported.`
      : `${scrub(name, 120)} in that archive unpacks to more than ${formatBytes(limits.entry, { whole: true })}, more than any real one. Nothing was imported.`,
  );
}

/**
 * An archive's entries, unpacked to files in `dir` under names of their own
 * (an entry's name is the uploader's, and may be `..`, `__proto__` or anything
 * else), read back one at a time. A Map underneath: one name listed twice
 * answers with its last copy, as an unzip does.
 */
export class UnpackedArchive {
  private readonly paths = new Map<string, string>();
  private placed = 0;
  constructor(readonly dir: string) {}

  /** Where the next entry's bytes go. */
  place(name: string): string {
    const file = path.join(this.dir, String(++this.placed));
    this.paths.set(name, file);
    return file;
  }

  get size(): number {
    return this.paths.size;
  }

  names(): IterableIterator<string> {
    return this.paths.keys();
  }

  /** The entry's bytes, read now; undefined when the archive has none by that name. */
  get(name: string): Uint8Array | undefined {
    const file = this.paths.get(name);
    return file === undefined ? undefined : new Uint8Array(fs.readFileSync(file));
  }

  /** The same, without holding the event loop. */
  async read(name: string): Promise<Uint8Array | undefined> {
    const file = this.paths.get(name);
    return file === undefined ? undefined : new Uint8Array(await fs.promises.readFile(file));
  }
}

/** The scratch folder could not be made or take an entry: this box's failure,
 *  not the archive's, so a 503 rather than the 400 of a refusal. */
export class ArchiveScratchError extends Error {
  readonly status = 503;
  constructor(cause: unknown) {
    super(`could not unpack the archive to its scratch folder: ${errorMessage(cause)}`, { cause });
    this.name = "ArchiveScratchError";
  }
}

/** The one place a scratch failure is made, so every one is on an [archive] line. */
export function scratchFailed(cause: unknown): ArchiveScratchError {
  const err = new ArchiveScratchError(cause);
  console.warn(`[archive] ${scrubCause(err.message)}`);
  return err;
}

/** A ZipLimitError in the archive import's words, on an [archive] line. */
function archiveRefusal(err: ZipLimitError, limits: UnzipLimits): ArchiveRefusedError {
  switch (err.limit) {
    case "entries":
      return refuseArchive(`That archive holds more than ${limits.entries} files, more than any real one. Nothing was imported.`);
    case "unlisted":
      return refuseArchive("That archive holds entries its directory does not list. Nothing was imported.");
    case "ratio":
      return tooTight(err.entry ?? "", limits);
    default:
      return tooBig(err.limit === "entry" ? err.entry : null, limits);
  }
}

/**
 * Every entry of `zip`, unpacked into `dir` (which must exist and be empty) by
 * inflateBounded (zip-bounded.ts), refusing one that would unpack past `limits`.
 * Each chunk is written as it inflates, so no entry is ever held whole.
 *
 * Throws ArchiveRefusedError for a refusal, ArchiveScratchError when `dir`
 * would not take a write, and fflate's own error for a file that is not a
 * readable zip. What it wrote to `dir` before a throw is the caller's to remove.
 */
export function unzipBounded(zip: Uint8Array, dir: string, limits: UnzipLimits = ARCHIVE_UNZIP_LIMITS): UnpackedArchive {
  const files = new UnpackedArchive(dir);
  try {
    inflateBounded(zip, limits, (name) => {
      let fd: number;
      try {
        fd = fs.openSync(files.place(name), "wx");
      } catch (err) {
        throw scratchFailed(err);
      }
      return {
        write: (chunk) => {
          try {
            fs.writeSync(fd, chunk);
          } catch (err) {
            throw scratchFailed(err);
          }
        },
        close: () => fs.closeSync(fd),
      };
    });
  } catch (err) {
    throw err instanceof ZipLimitError ? archiveRefusal(err, limits) : err;
  }
  return files;
}

/** Scratch folders are named so. One this process does not own and that is older
 *  than STALE_MS was left by a run the process did not outlive (a power cut, a
 *  kill). Age cannot tell for one it does own: a folder's mtime does not move
 *  while files in its subfolders are written, and an import of a big archive on
 *  a Pi can run past an hour. */
const SCRATCH_PREFIX = "archive-import-";
const STALE_MS = 60 * 60 * 1000;

/** The folders makeScratch made that dropScratch has not yet finished with. */
const owned = new Set<string>();

/** The data dir's scratch area: on the same disk as the data, which a heavy
 *  archive needs room on anyway, and outside the archive folder an export reads. */
export function scratchRoot(): string {
  return path.join(getUserDataPath(), "tmp");
}

/**
 * A new, empty scratch folder for one archive's entries. Removes any left
 * behind by an earlier run first, on an [archive] line (never one an import in this
 * process is still using, whatever its age): a finally does not run
 * through a power cut, and a heavy archive's leftovers are most of a gigabyte.
 */
export async function makeScratch(): Promise<string> {
  const root = scratchRoot();
  await fs.promises.mkdir(root, { recursive: true });
  for (const name of await fs.promises.readdir(root)) {
    if (!name.startsWith(SCRATCH_PREFIX)) continue;
    const dir = path.join(root, name);
    const stat = await fs.promises.stat(dir).catch(() => null);
    if (!stat || Date.now() - stat.mtimeMs < STALE_MS || owned.has(dir)) continue;
    if (await dropScratch(dir)) console.log(`[archive] removed ${scrub(name)}, an earlier import's scratch folder left behind`);
  }
  const dir = await fs.promises.mkdtemp(path.join(root, SCRATCH_PREFIX));
  owned.add(dir);
  return dir;
}

/**
 * Remove a scratch folder; false when it could not be. A failure is logged
 * and returned rather than thrown: it comes after the import has landed or
 * been refused, and must not turn either into an error. The folder is released
 * either way, so the next import's makeScratch removes it once it is stale.
 */
export async function dropScratch(dir: string): Promise<boolean> {
  owned.delete(dir);
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
    return true;
  } catch (err) {
    console.warn(`[archive] could not remove the import's scratch folder ${scrub(path.basename(dir))}, so the next import tries again: ${scrubCause(errorMessage(err))}`);
    return false;
  }
}
