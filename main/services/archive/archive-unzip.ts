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
// 104 MB zipped, still under TOTAL. Four times that, 2.9 GB, is past what the
// import can hold, since it keeps every entry in memory.
//
// The largest single entry is stores/spl-history.json, at most about 56 KB a
// service, 26 MB; ENTRY is four times that, rounded up.
//
// RATIO stops the cheapest bomb the byte caps allow: eight 127 MB entries of
// zeros zip to 1 MB and pass both, then fill a gigabyte. It covers only data
// that packs past 100 to 1: a 53 to 1 bomb of eight 127 MB entries passes it and
// still peaks near 1.4 GB. Holding that down needs entries streamed to disk. Measured on that heavy archive,
// deflate level 6 as the export writes it: spl.csv 6.5 to 1 (19 for a meter
// reading one constant metric), attendance.csv 7 (15 in an empty room),
// events.csv 12, baptism.csv 10, manifest.json 12, the spl, attendance and
// baptism stores 12 to 14, and service-timeline.json 34, the highest. Zeros
// pack about 1000 to 1. 100 is three times the highest real file.

import { strFromU8, Unzip, UnzipInflate, unzipSync } from "fflate";

import { formatBytes } from "../bytes-format.js";
import { scrub } from "../scrub.js";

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

interface ZipEntryClaim {
  name: string;
  /** Bytes the entry takes in the zip, as the directory says. */
  size: number;
  /** Bytes it unpacks to, as the directory says. */
  originalSize: number;
  compression: number;
}

/**
 * What the zip's central directory claims, read without checking the claims.
 * fflate 0.8.4 refuses a directory whose sizes cannot be true (a packed size past
 * the end of the zip, an unpacked size past deflate's 1032 to 1 limit) with a bare
 * "invalid zip data", before any filter runs. That is a refusal too, but one that
 * cannot say which cap the archive broke, and an operator reading /log needs that.
 *
 * Returns null for anything this does not parse exactly (no end record, Zip64
 * markers, a directory that runs past the end), so fflate decides those.
 */
function readDirectory(zip: Uint8Array): ZipEntryClaim[] | null {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (end >= 0 && zip.length - end <= 65_558 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0 || zip.length - end > 65_558) return null;
  const count = view.getUint16(end + 8, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || at === 0xffffffff) return null;
  const claims: ZipEntryClaim[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > zip.length || view.getUint32(at, true) !== 0x02014b50) return null;
    const size = view.getUint32(at + 20, true);
    const originalSize = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const next = at + 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (size === 0xffffffff || originalSize === 0xffffffff || view.getUint32(at + 42, true) === 0xffffffff || next > zip.length) return null;
    claims.push({
      // As fflate names it, so the streaming pass finds the same entry: UTF-8 when the
      // entry says so, Latin-1 when it does not.
      name: strFromU8(zip.subarray(at + 46, at + 46 + nameLength), (view.getUint16(at + 8, true) & 2048) === 0),
      size,
      originalSize,
      compression: view.getUint16(at + 10, true),
    });
    at = next;
  }
  return claims;
}

/**
 * Every entry of `zip`, refusing one that would unpack past `limits`.
 *
 * Two passes. The first reads the sizes the zip declares and inflates nothing,
 * so an honest bomb is refused at once; it is also what throws on a file that is
 * not a zip. The second inflates for real, a slice at a time, and counts what
 * comes out: a declared size is the uploader's claim, and an entry that lies
 * about it is stopped at the cap rather than after. So is one that unpacks to
 * more than `limits.ratio` times the bytes it takes in the zip, counted the
 * same way.
 *
 * Throws ArchiveRefusedError for a refusal and fflate's own error for a file
 * that is not a readable zip.
 */
export function unzipBounded(zip: Uint8Array, limits: UnzipLimits = ARCHIVE_UNZIP_LIMITS): Map<string, Uint8Array> {
  let declared = 0;
  let packed = 0;
  let count = 0;
  // Each entry's size in the zip, by name, for one written with its sizes after
  // its data (the stream reads those only at the end). Their sum cannot pass
  // the zip's own length, so a lie here cannot buy a bigger ratio allowance.
  const packedSizes = new Map<string, { sizes: number[]; next: number }>();
  const declare = ({ name, size, originalSize, compression }: ZipEntryClaim): void => {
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
  };
  const claims = readDirectory(zip);
  if (claims) claims.forEach(declare);
  else {
    // Zip64, or a directory this reader will not guess at: fflate reads it, and
    // throws on a file that is not a zip.
    unzipSync(zip, {
      filter: (entry) => {
        declare({ name: entry.name, size: entry.size, originalSize: entry.originalSize, compression: entry.compression });
        return false;
      },
    });
  }
  if (packed > zip.length) throw new Error("the entries claim more bytes than the zip holds");

  // A Map: entry names are the uploader's, and one may be __proto__.
  const files = new Map<string, Uint8Array>();
  const open = new Set<string>();
  let total = 0;
  let failure: unknown = null;
  let streamed = 0;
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
    open.add(file.name);
    const chunks: Uint8Array[] = [];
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
      chunks.push(chunk);
      if (!final) return;
      const out = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.length;
      }
      files.set(file.name, out);
      open.delete(file.name);
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for (let at = 0; at < zip.length && !failure; at += SLICE) {
    unzip.push(zip.subarray(at, at + SLICE), at + SLICE >= zip.length);
  }
  if (failure) throw failure;
  if (open.size > 0) throw new Error("an entry ends before its data does");
  return files;
}
