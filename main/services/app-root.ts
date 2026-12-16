// app-root.ts — the directory the application was installed into.
//
// Found by marker, not by depth: the bundler collapses every file to one location.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** Files that only exist at the root of an install or a checkout. */
const MARKERS = ["package.json", "VERSION"];

/** Guards against walking to `/` on a filesystem where no marker exists. */
const MAX_DEPTH = 8;

/** Does this directory actually look like the app's own install? */
function looksLikeAppRoot(dir: string): boolean {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  return MARKERS.some((m) => fs.existsSync(path.join(dir, m)));
}

function resolveAppRoot(): string {
  // An explicit override wins (the packaged launcher sets it). It is validated:
  // it becomes the updater's spawn path and cwd. A bad one is ignored, not fatal.
  const override = process.env.STAGE_UTILITY_ROOT?.trim();
  if (override) {
    const resolved = path.resolve(override);
    if (looksLikeAppRoot(resolved)) return resolved;
    // Its value is not logged: this module has no scrub() (dependency-free,
    // copied verbatim by the bundler; app-root.test.ts reproduces that).
    console.warn(
      `[app-root] ignoring STAGE_UTILITY_ROOT: not a directory containing ${MARKERS.join(" or ")}`,
    );
  }

  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < MAX_DEPTH; i++) {
    if (MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break; // hit the filesystem root
    dir = up;
  }
  // Nothing found: the server already assumes the working directory elsewhere.
  return process.cwd();
}

/** Where the app's own files live — `build/`, `public/`, `scripts/`, `package.json`. */
export const APP_ROOT = resolveAppRoot();
