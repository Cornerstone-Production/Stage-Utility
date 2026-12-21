// Use one descriptor for fstat, read and truncate so all three address the
// same file even if the path is rotated or replaced between operations.

import fs from "node:fs";

/**
 * Keep only the last `maxBytes` of `path`, cut at a line boundary.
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

    const buf = Buffer.allocUnsafe(maxBytes);
    const read = fs.readSync(fd, buf, 0, maxBytes, size - maxBytes);
    const slice = buf.subarray(0, read);

    // Start at the next line so a partial first line never survives.
    const nl = slice.indexOf(0x0a);
    const keep = nl >= 0 ? slice.subarray(nl + 1) : slice;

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
