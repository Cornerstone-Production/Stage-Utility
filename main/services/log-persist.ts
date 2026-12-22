// log-persist.ts — mirrors /log to a size-capped server.log and replays its tail
// on boot. Writes are batched off the hot path (console.* is patched).

import * as fs from "node:fs";
import * as path from "node:path";

import { getUserDataPath } from "./app-paths.js";
import { errorMessage } from "./errors.js";
import { addLogLine, setLogSink, type StoredLogLine } from "./log-buffer.js";
import { RepeatLog } from "./repeat-log.js";
import { scrubCause } from "./scrub.js";
import { trimFileToLastBytes } from "./trim-file.js";

/** Roughly 10k lines at typical length, hard-capped by bytes rather than count so
 *  a burst of long lines cannot blow past it. */
const MAX_BYTES = 4 * 1024 * 1024;
/** How many lines to restore into the buffer on boot. */
export const REPLAY_LINES = 10_000;
/** Batch window — long enough to coalesce a burst, short enough that a crash
 *  loses at most this much. */
const FLUSH_MS = 2000;

/** Marks a line whose backslashes are escaped (every line written since). A level
 *  never contains a colon, so an older line cannot carry it. */
const ESCAPED = ":e";

/** Lines held for a retry while the disk will not take them. A dead disk would
 *  otherwise grow the queue for as long as the server runs; the oldest go first. */
const MAX_QUEUED = REPLAY_LINES;

let queue: string[] = [];
/** A write that fails keeps failing (a full or read-only disk): said once per outage. */
const writeErrors = new RepeatLog("[log-persist] could not write server.log:");
let flushTimer: ReturnType<typeof setInterval> | null = null;

export function serverLogPath(): string {
  return path.join(getUserDataPath(), "server.log");
}

/** Queue only; seq is per-process and not written. */
export function persistLogLine(line: StoredLogLine): void {
  // A tab-separated head keeps the parse on replay unambiguous even when the
  // message itself contains spaces or colons. Backslashes are escaped as well as
  // newlines, so a literal \n (a scrubbed stack, a Windows path) replays as
  // written; the level carries ESCAPED so the reader can tell these lines from
  // older ones, which escaped newlines only.
  queue.push(`${line.t}\t${line.level}${ESCAPED}\t${line.msg.replace(/\\/g, "\\\\").replace(/\n/g, "\\n")}`);
}

export function flushLogQueue(): void {
  if (queue.length === 0) return;
  const batch = queue;
  queue = [];
  try {
    fs.appendFileSync(serverLogPath(), batch.join("\n") + "\n");
  } catch (err) {
    // Keep the lines for the next flush, oldest dropped past the bound. The
    // report is a console line: stderr, /log, and (queued behind the held lines)
    // server.log once the disk takes writes again. It is said once per outage,
    // so it cannot refill the queue it is reporting on. Nothing throws: logging
    // must never break the app.
    queue = batch.concat(queue).slice(-MAX_QUEUED);
    const failed = writeErrors.fail(`${scrubCause(errorMessage(err))} — the lines are held and retried at each flush`, Date.now());
    if (failed.line) console.error(failed.line);
    return;
  }
  const healed = writeErrors.ok(Date.now());
  if (healed.line) console.log(healed.line);
  trim();
}

/** Keep only the last MAX_BYTES, cut at a line boundary so no partial line survives. */
function trim(): void {
  trimFileToLastBytes(serverLogPath(), MAX_BYTES);
}

/** Last `maxLines` persisted lines, oldest → newest. */
export function readServerLogTail(maxLines = REPLAY_LINES): StoredLogLine[] {
  let raw: string;
  try {
    raw = fs.readFileSync(serverLogPath(), "utf8");
  } catch {
    return []; // nothing persisted yet
  }
  const out: StoredLogLine[] = [];
  for (const l of raw.split("\n").filter(Boolean).slice(-maxLines)) {
    const a = l.indexOf("\t");
    const b = a >= 0 ? l.indexOf("\t", a + 1) : -1;
    if (a < 0 || b < 0) {
      out.push({ t: "", level: "log", msg: l }); // pre-format or hand-edited line
      continue;
    }
    const head = l.slice(a + 1, b);
    const escaped = head.endsWith(ESCAPED);
    const level = (escaped ? head.slice(0, -ESCAPED.length) : head) as StoredLogLine["level"];
    const body = l.slice(b + 1);
    out.push({
      t: l.slice(0, a),
      level: ["log", "info", "warn", "error"].includes(level) ? level : "log",
      // A line written before backslashes were escaped is read as it always was.
      msg: escaped ? body.replace(/\\(\\|n)/g, (_, c: string) => (c === "n" ? "\n" : "\\")) : body.replace(/\\n/g, "\n"),
    });
  }
  return out;
}

/**
 * Replay the previous run's tail into the buffer, then start batching new lines.
 *
 * Call after initLogCapture() so the patch is already in place, and after the
 * data directory is known.
 */
export function initLogPersistence(): void {
  const tail = readServerLogTail();
  if (tail.length) {
    addLogLine("info", `---- ${tail.length} line(s) from before the last restart ----`);
    for (const l of tail) addLogLine(l.level, l.msg, l.t || undefined);
    addLogLine("info", "---- restarted ----");
  }
  // Only start mirroring AFTER the replay, so replayed lines are not written back.
  setLogSink(persistLogLine);
  if (!flushTimer) {
    flushTimer = setInterval(flushLogQueue, FLUSH_MS);
    flushTimer.unref?.();
  }
  // Best-effort flush on the way out so the last seconds before a restart or a
  // deliberate shutdown are not the ones that go missing.
  for (const sig of ["exit", "SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => flushLogQueue());
  }
}
