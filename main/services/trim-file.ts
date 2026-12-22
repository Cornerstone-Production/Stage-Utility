// Use one descriptor for fstat, read and truncate so all three address the
// same file even if the path is rotated or replaced between operations.

import fs from "node:fs";

/** Where a trim lands, as a share of the cap. A file trimmed to exactly its cap is
 *  over it again at the next append, so every flush rewrote the whole 4 MB. */
const TRIM_TO = 0.75;

/**
 * Once `path` is over `maxBytes`, keep only its last 75% of that, cut at a line
 * boundary, so the next rewrite is a quarter of the cap's worth of appends away.
 * A single line longer than that is cut rather than dropped: the file is never
 * left empty for one long line.
 *
 * Returns true if the file was trimmed, false if it was already small enough or
 * could not be opened. Never throws — trimming is housekeeping, and a failure to
 * tidy a log must not take down the thing doing the logging.
 */
export function trimFileToLastBytes(path: string, maxBytes: number): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(path, "r+");
    const size = fs.fstatSync(fd).size;
    if (size <= maxBytes) return false;

    const keepBytes = Math.floor(maxBytes * TRIM_TO);
    const buf = Buffer.allocUnsafe(keepBytes);
    const read = fs.readSync(fd, buf, 0, keepBytes, size - keepBytes);
    const slice = buf.subarray(0, read);

    // Start at the next line so a partial first line never survives, unless that
    // leaves nothing: the slice is then the tail of one long line, kept cut.
    const nl = slice.indexOf(0x0a);
    const whole = nl >= 0 ? slice.subarray(nl + 1) : slice;
    const keep = whole.length > 0 ? whole : slice;

    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, keep, 0, keep.length, 0);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already gone */
      }
    }
  }
}
