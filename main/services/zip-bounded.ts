// zip-bounded.ts — inflating an uploaded zip without letting it grow past what a real one could be.
//
// A zip's sizes are the uploader's claim, written twice: once in the central directory at the end,
// once in each entry's local header. A reader that trusts either can be lied to: a 152-byte upload
// whose directory said 4 bytes and whose local header said 1000 MB once had a streaming reader
// allocate the gigabyte, and an entry the directory does not list at all is invisible to a check
// that only reads the directory. So inflateBounded counts what actually comes out.
//
// The data archive import (archive/archive-unzip.ts) writes the entries to scratch files; the patch
// importer's .xlsx (patch-xlsx.ts) holds them in memory, under a cap small enough to.

import { Unzip, UnzipInflate, unzipSync } from "fflate";

export interface UnzipLimits {
  /** Every entry together, unpacked. */
  total: number;
  /** Any one entry, unpacked. */
  entry: number;
  /** Any one entry, unpacked, per byte it takes in the zip. Deflate cannot pass about 1032 to 1, so a ratio above that never refuses. */
  ratio: number;
  /** Entries in the zip, files and directories alike. */
  entries: number;
}

/** Unpacked bytes any entry may have beyond its ratio, so a small file that
 *  happens to pack well is not refused for it. */
const RATIO_SLACK = 4 * 1024;

/** Compressed bytes handed to the inflater at a time. Deflate's best ratio is
 *  about 1032 to 1, so a cap is overrun by at most about 16 MB before the count
 *  sees it. */
const SLICE = 16 * 1024;

/** Which limit a zip ran into. The caller words it for its own operator. */
export type ZipLimit = "entries" | "unlisted" | "entry" | "total" | "ratio";

/** A zip refused for what it holds, as opposed to one that is not a zip. `entry` names the entry when one limit is that entry's. */
export class ZipLimitError extends Error {
  constructor(
    readonly limit: ZipLimit,
    readonly entry: string | null = null,
  ) {
    super(`the zip passes its ${limit} limit${entry === null ? "" : ` at ${entry}`}`);
    this.name = "ZipLimitError";
  }
}

/** Where one entry's bytes go, a chunk at a time. `close` runs once: at the entry's end, or when the pass stops early. */
export interface EntryWriter {
  write(chunk: Uint8Array): void;
  close(): void;
}

/**
 * Every entry of `zip`, inflated a slice at a time into the writer `open` gives
 * it for that entry's name, refusing one that would unpack past `limits`.
 *
 * Two passes. The first reads the sizes the zip declares and inflates nothing,
 * so an honest bomb is refused at once; it is also what throws on a file that is
 * not a zip. The second inflates for real and counts what comes out: a declared
 * size is the uploader's claim, and an entry that lies about it is stopped at the
 * cap rather than after. So is one that unpacks to more than `limits.ratio` times
 * the bytes it takes in the zip, counted the same way.
 *
 * Throws ZipLimitError for a refusal, whatever `open` or a writer throws as its
 * own failure, and fflate's own error for a file that is not a readable zip.
 */
export function inflateBounded(zip: Uint8Array, limits: UnzipLimits, open: (name: string) => EntryWriter): void {
  let declared = 0;
  let packed = 0;
  let count = 0;
  // Each entry's size in the zip, by name, for one written with its sizes after
  // its data (the stream reads those only at the end). Their sum cannot pass
  // the zip's own length, so a lie here cannot buy a bigger ratio allowance.
  const packedSizes = new Map<string, { sizes: number[]; next: number }>();
  unzipSync(zip, {
    filter: ({ name, size, originalSize, compression }) => {
      if (++count > limits.entries) throw new ZipLimitError("entries");
      const unpacked = compression === 0 ? size : originalSize;
      if (unpacked > limits.entry) throw new ZipLimitError("entry", name);
      declared += unpacked;
      if (declared > limits.total) throw new ZipLimitError("total");
      packed += size;
      const listed = packedSizes.get(name);
      if (listed) listed.sizes.push(size);
      else packedSizes.set(name, { sizes: [size], next: 0 });
      return false;
    },
  });
  if (packed > zip.length) throw new Error("the entries claim more bytes than the zip holds");

  // Writers of entries still inflating, closed however the pass ends.
  const writing = new Map<number, EntryWriter>();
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
      failure = new ZipLimitError("unlisted");
      return;
    }
    let writer: EntryWriter;
    try {
      writer = open(file.name);
    } catch (err) {
      failure = err;
      return;
    }
    const token = streamed;
    writing.set(token, writer);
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
        failure = size > limits.entry ? new ZipLimitError("entry", file.name) : new ZipLimitError("total");
        file.terminate();
        return;
      }
      if (size > allowed) {
        failure = new ZipLimitError("ratio", file.name);
        file.terminate();
        return;
      }
      try {
        if (chunk.length > 0) writer.write(chunk);
        if (!final) return;
        writing.delete(token);
        writer.close();
      } catch (e) {
        failure = e;
        file.terminate();
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  try {
    for (let at = 0; at < zip.length && !failure; at += SLICE) {
      unzip.push(zip.subarray(at, at + SLICE), at + SLICE >= zip.length);
    }
  } finally {
    // An entry cut short leaves its writer open.
    for (const writer of writing.values()) writer.close();
  }
  if (failure) throw failure;
  if (writing.size > 0) throw new Error("an entry ends before its data does");
}

/**
 * The same, held in memory: each entry `keep` accepts, by name. An entry it does
 * not is still inflated and counted, and its bytes dropped. One name listed twice
 * answers with its last copy, as an unzip does. Only for limits small enough to hold.
 */
export function unzipToMemory(zip: Uint8Array, limits: UnzipLimits, keep: (name: string) => boolean = () => true): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  inflateBounded(zip, limits, (name) => {
    const chunks: Uint8Array[] = [];
    const held = keep(name);
    return {
      write: (chunk) => void (held && chunks.push(chunk)),
      close: () => void (held && out.set(name, Buffer.concat(chunks))),
    };
  });
  return out;
}
