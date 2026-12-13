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

import { Unzip, UnzipInflate, unzipSync } from "fflate";

import { formatBytes } from "../bytes-format.js";
import { scrub } from "../scrub.js";

const MB = 1024 * 1024;

export interface UnzipLimits {
  /** Every entry together, unpacked. */
  total: number;
  /** Any one entry, unpacked. */
  entry: number;
}

export const ARCHIVE_UNZIP_LIMITS: UnzipLimits = { total: 1024 * MB, entry: 128 * MB };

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

function tooBig(name: string | null, limits: UnzipLimits): ArchiveRefusedError {
  return refuseArchive(
    name === null
      ? `That archive unpacks to more than ${formatBytes(limits.total, { whole: true })}, more than any real one. Nothing was imported.`
      : `${scrub(name, 120)} in that archive unpacks to more than ${formatBytes(limits.entry, { whole: true })}, more than any real one. Nothing was imported.`,
  );
}

/**
 * Every entry of `zip`, refusing one that would unpack past `limits`.
 *
 * Two passes. The first reads the sizes the zip declares and inflates nothing,
 * so an honest bomb is refused at once; it is also what throws on a file that is
 * not a zip. The second inflates for real, a slice at a time, and counts what
 * comes out: a declared size is the uploader's claim, and an entry that lies
 * about it is stopped at the cap rather than after.
 *
 * Throws ArchiveRefusedError for a refusal and fflate's own error for a file
 * that is not a readable zip.
 */
export function unzipBounded(zip: Uint8Array, limits: UnzipLimits = ARCHIVE_UNZIP_LIMITS): Record<string, Uint8Array> {
  let declared = 0;
  unzipSync(zip, {
    filter: ({ name, size, originalSize, compression }) => {
      const unpacked = compression === 0 ? size : originalSize;
      if (unpacked > limits.entry) throw tooBig(name, limits);
      declared += unpacked;
      if (declared > limits.total) throw tooBig(null, limits);
      return false;
    },
  });

  const files: Record<string, Uint8Array> = {};
  const open = new Set<string>();
  let total = 0;
  let failure: unknown = null;
  const unzip = new Unzip((file) => {
    if (failure) return;
    open.add(file.name);
    const chunks: Uint8Array[] = [];
    let size = 0;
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
      chunks.push(chunk);
      if (!final) return;
      const out = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.length;
      }
      files[file.name] = out;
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
