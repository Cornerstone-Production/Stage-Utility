// update-log.ts — Persistent, size-capped log of update activity.
//
// The in-memory /log ring buffer (log-buffer.ts) is wiped on every restart, and
// updates ALWAYS restart the server — so without this, the record of what an
// update did (and why it failed) vanishes the moment it finishes. This module
// persists update activity to a small on-disk file that survives restarts, and
// replays its tail back into the /log buffer at startup so it's visible there.
//
// Storage-safe by construction: the file is HARD-CAPPED at MAX_BYTES, cut back to
// three quarters of MAX_BYTES (at a line boundary) once over it, on an append and at startup. Each
// update run only appends a bounded tail (see scripts/update.sh), so it can
// never grow without limit — worst case it holds the most recent ~128 KB.

import * as fs from "node:fs";
import * as path from "node:path";

import { getUserDataPath } from "./app-paths.js";
import { errorMessage } from "./errors.js";
import { addLogLine } from "./log-buffer.js";
import { RepeatLog } from "./repeat-log.js";
import { scrubCause, withoutSeveredFirstLine } from "./scrub.js";
import { trimFileToLastBytes } from "./trim-file.js";

const MAX_BYTES = 128 * 1024; // hard cap on the on-disk update log (~128 KB)
const REPLAY_LINES = 150; // how much of the tail to surface in /log at startup

/** A write that fails keeps failing (a full or read-only disk): said once per outage. */
const writeErrors = new RepeatLog("[update-log] could not write update.log:");

export function updateLogPath(): string {
  return path.join(getUserDataPath(), "update.log");
}

/** An update lifecycle line, on the console (captured live in /log) and in
 *  update.log, which survives the post-update restart. */
export function logUpdateEvent(msg: string): void {
  console.log(`[updater] ${msg}`);
  appendUpdateLog(`[updater] ${msg}`);
}

/** Append `line`, one timestamped file line for each line of it, then trim the file
 *  back under the cap. Never throws: a failed write is reported on the console (the
 *  line itself is already there, from logUpdateEvent) once per outage, and the line
 *  is not kept. */
function appendUpdateLog(line: string): void {
  try {
    const at = new Date().toISOString();
    fs.appendFileSync(updateLogPath(), `${line.split(/\r?\n/).map((part) => `${at} ${part}`).join("\n")}\n`);
  } catch (err) {
    const failed = writeErrors.fail(`${scrubCause(errorMessage(err))} — the update will not be readable after the restart`, Date.now());
    if (failed.line) console.error(failed.line);
    return;
  }
  const healed = writeErrors.ok(Date.now());
  if (healed.line) console.log(healed.line);
  trimUpdateLog();
}

/** Keep only the last MAX_BYTES of the file, cut at a line boundary. */
function trimUpdateLog(): void {
  trimFileToLastBytes(updateLogPath(), MAX_BYTES);
}

/** Last `maxLines` lines of the persisted log, oldest → newest. */
export function readUpdateLogTail(maxLines = REPLAY_LINES): string[] {
  try {
    return fs
      .readFileSync(updateLogPath(), "utf8")
      .split("\n")
      .filter(Boolean)
      .slice(-maxLines);
  } catch {
    return [];
  }
}

/** On startup: trim the file, then surface its tail in the in-memory /log buffer
 *  (tagged [last-update]) so the last update's activity survives the restart. */
export function initUpdateLog(): void {
  trimUpdateLog();
  const tail = readUpdateLogTail();
  if (!tail.length) return;
  addLogLine("info", "[last-update] ---- recent update activity (persisted across restart) ----");
  let lastT: string | undefined;
  // Each run's log follows its header as `tail -c` cut it, so the first line after a
  // header can begin inside a URL's userinfo: dropped when it does not start whole. The
  // window's own first line is read the same way, header or not: the header of the run
  // it belongs to may be just outside the window, and the file is trimmed by bytes.
  let afterHeader = true;
  for (const line of tail) {
    const raw = afterHeader ? withoutSeveredFirstLine(line, true) : line;
    afterHeader = /\[update\.(?:sh|ps1)\] ==== /.test(line);
    if (!raw) continue;
    // Lines are "<ISO> <message>" — split the leading timestamp back out so the
    // replayed line keeps its original time rather than "now". A line with none
    // (the update script appends its output's tail as it is) is all message, and
    // takes the time of the line before it.
    const m = /^(\d{4}-\d\d-\d\dT\S*) (.*)$/.exec(raw);
    if (m) lastT = m[1];
    addLogLine("info", `[last-update] ${m ? m[2] : raw}`, lastT);
  }
}
