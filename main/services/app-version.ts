// app-version.ts — the version of the build that is running.

import * as fs from "node:fs";
import * as path from "node:path";

import { APP_ROOT } from "./app-root.js";

/**
 * The running version.
 *
 * A checkout carries package.json; a packaged install ships a VERSION file
 * instead, because the artifact contains no manifest. Without the second source a
 * packaged server reports 0.0.0 — which the UI shows, makes every release look
 * older than the one before it, and is what a data archive or a config backup
 * from such an install used to record. `root` exists so tests can point it at a
 * fixture.
 */
export function pkgVersion(root: string = APP_ROOT): string {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
    // A string: {"version": 1} is a manifest with no usable version, not "1".
    if (typeof v === "string" && v) return v;
  } catch {
    // no manifest — packaged install
  }
  try {
    const v = fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();
    if (v) return v;
  } catch {
    // neither — fall through
  }
  return "0.0.0";
}
