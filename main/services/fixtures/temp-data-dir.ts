// temp-data-dir.ts — an empty data dir for a test file, removed when it ends.

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { scratchDir } from "./scratch-dir.js";

/** Point STAGE_UTILITY_DATA at a fresh folder, `prefix` inside a scratchDir() of its own,
 *  which goes when the test file's process exits, after every after() hook the file
 *  registers. Call it at the top of the file, before any service
 *  module loads: the stores read the variable when they are imported, so the
 *  service imports after it must be dynamic (`await import(...)`).
 *  `home: true` also sets HOME to `<dir>/home`, for code that reads ~. */
export function tempDataDir(prefix: string, opts: { home?: boolean } = {}): string {
  const dir = join(scratchDir(), prefix);
  mkdirSync(dir);
  process.env.STAGE_UTILITY_DATA = dir;
  if (opts.home) process.env.HOME = join(dir, "home");
  return dir;
}
