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

import { Unzip, UnzipInflate, unzipSync } from "fflate";

import { getUserDataPath } from "../app-paths.js";
import { formatBytes } from "../bytes-format.js";
import { errorMessage } from "../errors.js";
import { scrub, scrubCause } from "../scrub.js";

const MB = 1024 * 1024;

export interface UnzipLimits {
  /** Every entry together, unpacked. */
  total: number;
  /** Any one entry, unpacked. */
  entry: number;
  /** Any one entry, unpacked, per byte it takes in the zip. */
  ratio: number;
  /** Entries in the zip, files and directories alike. */
  entries: number;
}

/**
 * ENTRIES because the streaming pass costs more than linear in how many there
 * are: 300,000 empty entries, a 27 MB zip, held the server 69 s at 859 MB. A
 * heavy install's archive holds about 3,000 (468 services, four or five raw
 * files each, rolled files included, and the stores); 10,000 is three times that.
 */
export const ARCHIVE_UNZIP_LIMITS: UnzipLimits = { total: 1024 * MB, entry: 128 * MB, ratio: 100, entries: 10_000 };

/** Unpacked bytes any entry may have beyond its ratio, so a small file that
 *  happens to pack well is not refused for it. */
const RATIO_SLACK = 4 * 1024;

/** Compressed bytes handed to the inflater at a time. Deflate's best ratio is
 *  about 1032 to 1, so a cap is overrun by at most about 16 MB before the count
 *  sees it. */
const SLICE = 16 * 1024;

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

/**
 * Every entry of `zip`, unpacked into `dir` (which must exist and be empty),
 * refusing one that would unpack past `limits`. Each chunk is written as it
 * inflates, so no entry is ever held whole.
 *
 * Two passes. The first reads the sizes the zip declares and inflates nothing,
 * so an honest bomb is refused at once; it is also what throws on a file that is
 * not a zip. The second inflates for real, a slice at a time, and counts what
 * comes out: a declared size is the uploader's claim, and an entry that lies
 * about it is stopped at the cap rather than after. So is one that unpacks to
 * more than `limits.ratio` times the bytes it takes in the zip, counted the
 * same way.
 *
 * Throws ArchiveRefusedError for a refusal, ArchiveScratchError when `dir`
 * would not take a write, and fflate's own error for a file that is not a
 * readable zip. What it wrote to `dir` before a throw is the caller's to remove.
 */
export function unzipBounded(zip: Uint8Array, dir: string, limits: UnzipLimits = ARCHIVE_UNZIP_LIMITS): UnpackedArchive {
  let declared = 0;
  let packed = 0;
  let count = 0;
  // Each entry's size in the zip, by name, for one written with its sizes after
  // its data (the stream reads those only at the end). Their sum cannot pass
  // the zip's own length, so a lie here cannot buy a bigger ratio allowance.
  const packedSizes = new Map<string, { sizes: number[]; next: number }>();
  unzipSync(zip, {
    filter: ({ name, size, originalSize, compression }) => {
      if (++count > limits.entries) {
        throw refuseArchive(`That archive holds more than ${limits.entries} files, more than any real one. Nothing was imported.`);
      }
      const unpacked = compression === 0 ? size : originalSize;
      if (unpacked > limits.entry) throw tooBig(name, limits);
      declared += unpacked;
      if (declared > limits.total) throw tooBig(null, limits);
      packed += size;
      const listed = packedSizes.get(name);
      if (listed) listed.sizes.push(size);
      else packedSizes.set(name, { sizes: [size], next: 0 });
      return false;
    },
  });
  if (packed > zip.length) throw new Error("the entries claim more bytes than the zip holds");

  const files = new UnpackedArchive(dir);
  // Descriptors of entries still inflating, closed however the pass ends.
  const open = new Map<string, number>();
  let total = 0;
  let failure: unknown = null;
  let streamed = 0;
  const write = (fd: number, chunk: Uint8Array): boolean => {
    try {
      fs.writeSync(fd, chunk);
      return true;
    } catch (err) {
      failure = scratchFailed(err);
      return false;
    }
  };
  const unzip = new Unzip((file) => {
    if (failure) return;
    // The stream reads local headers and never the directory the counts above
    // came from: an entry the directory does not list (one listed, 300,000 in
    // the body) would make the entry cap a claim instead of a limit.
    const byName = packedSizes.get(file.name);
    if (++streamed > count || !byName || byName.next >= byName.sizes.length) {
      failure = refuseArchive("That archive holds entries its directory does not list. Nothing was imported.");
      return;
    }
    let fd: number;
    try {
      fd = fs.openSync(files.place(file.name), "wx");
    } catch (err) {
      failure = scratchFailed(err);
      return;
    }
    const token = `${streamed}`;
    open.set(token, fd);
    let size = 0;
    // The stream's own count where the header gives it, else the directory's.
    const listed = byName.sizes[byName.next++] ?? 0;
    const inZip = typeof file.size === "number" && file.size >= 0 ? Math.min(file.size, listed || file.size) : listed;
    const allowed = inZip * limits.ratio + RATIO_SLACK;
    file.ondata = (err, chunk, final) => {
      if (failure) return;
      if (err) {
        failure = err;
        return;
      }
      size += chunk.length;
      total += chunk.length;
      if (size > limits.entry || total > limits.total) {
        failure = tooBig(size > limits.entry ? file.name : null, limits);
        file.terminate();
        return;
      }
      if (size > allowed) {
        failure = tooTight(file.name, limits);
        file.terminate();
        return;
      }
      if (chunk.length > 0 && !write(fd, chunk)) {
        file.terminate();
        return;
      }
      if (!final) return;
      fs.closeSync(fd);
      open.delete(token);
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  try {
    for (let at = 0; at < zip.length && !failure; at += SLICE) {
      unzip.push(zip.subarray(at, at + SLICE), at + SLICE >= zip.length);
    }
  } finally {
    // An entry cut short leaves its descriptor open; the files go with `dir`.
    for (const fd of open.values()) fs.closeSync(fd);
  }
  if (failure) throw failure;
  if (open.size > 0) throw new Error("an entry ends before its data does");
  return files;
}

/** Scratch folders are named so; one older than STALE_MS was left by a run the
 *  process did not outlive (a power cut, a kill), since an import takes minutes. */
const SCRATCH_PREFIX = "archive-import-";
const STALE_MS = 60 * 60 * 1000;

/** The data dir's scratch area: on the same disk as the data, which a heavy
 *  archive needs room on anyway, and outside the archive folder an export reads. */
export function scratchRoot(): string {
  return path.join(getUserDataPath(), "tmp");
}

/**
 * A new, empty scratch folder for one archive's entries. Removes any left
 * behind by an earlier run first, on an [archive] line: a finally does not run
 * through a power cut, and a heavy archive's leftovers are most of a gigabyte.
 */
export async function makeScratch(): Promise<string> {
  const root = scratchRoot();
  await fs.promises.mkdir(root, { recursive: true });
  for (const name of await fs.promises.readdir(root)) {
    if (!name.startsWith(SCRATCH_PREFIX)) continue;
    const dir = path.join(root, name);
    const stat = await fs.promises.stat(dir).catch(() => null);
    if (!stat || Date.now() - stat.mtimeMs < STALE_MS) continue;
    if (await dropScratch(dir)) console.log(`[archive] removed ${scrub(name)}, an earlier import's scratch folder left behind`);
  }
  return fs.promises.mkdtemp(path.join(root, SCRATCH_PREFIX));
}

/**
 * Remove a scratch folder; false when it could not be. A failure is logged
 * and returned rather than thrown: it comes after the import has landed or
 * been refused, and must not turn either into an error. The next import's
 * makeScratch removes the folder once it is stale.
 */
export async function dropScratch(dir: string): Promise<boolean> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
    return true;
  } catch (err) {
    console.warn(`[archive] could not remove the import's scratch folder ${scrub(path.basename(dir))}, so the next import tries again: ${scrubCause(errorMessage(err))}`);
    return false;
  }
}
