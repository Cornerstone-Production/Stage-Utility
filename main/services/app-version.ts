// app-version.ts — the version of the build that is running.

import * as fs from "node:fs";
import * as path from "node:path";

import { APP_ROOT } from "./app-root.js";

/**
 * The version installed in `root` now, read from disk on every call.
 *
 * A checkout carries package.json; a packaged install ships a VERSION file
 * instead, because the artifact contains no manifest. Without the second source a
 * packaged server reports 0.0.0 — which the UI shows, makes every release look
 * older than the one before it, and is what a data archive or a config backup
 * from such an install used to record. `root` exists so tests can point it at a
 * fixture.
 *
 * Not the running version: an update moves these files before it builds, and one
 * that fails leaves them moved under a server still running the old code. Ask
 * `pkgVersion` what is running.
 */
export function installedVersion(root: string = APP_ROOT): string {
  try {
    return readInstalledVersion(root).version;
  } catch {
    return "0.0.0"; // neither
  }
}

/**
 * The same, and the file it came from, or a throw saying why neither file gives a
 * version: package.json's version when it has one, else VERSION, whose read error (or
 * emptiness) is the one thrown. The updater asks it whether the release a packaged
 * install runs is the one its folder holds, and when that file was written there.
 */
export function readInstalledVersion(root: string = APP_ROOT): { version: string; file: string } {
  const manifest = path.join(root, "package.json");
  try {
    const v = JSON.parse(fs.readFileSync(manifest, "utf8")).version;
    // A string: {"version": 1} is a manifest with no usable version, not "1".
    if (typeof v === "string" && v) return { version: v, file: manifest };
  } catch {
    // no manifest — packaged install
  }
  const file = path.join(root, "VERSION");
  const v = fs.readFileSync(file, "utf8").trim();
  if (!v) throw new Error("VERSION is empty");
  return { version: v, file };
}

/** Read as this module loads, which is start-up: the files on disk can move after it. */
const RUNNING_VERSION = installedVersion();

/** The version this process is running: what was installed when it started. */
export function pkgVersion(): string {
  return RUNNING_VERSION;
}
