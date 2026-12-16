// log-buffer.ts — In-memory ring buffer of recent server log lines, exposed at
// /log for remote debugging without SSH. Patches console.* so all existing logs
// are captured; bounded (last MAX lines) so it can never grow without limit.
//
// initLogCapture() must run BEFORE other modules log, so call it first in server.ts.
//
// Every record is one line: push() escapes control characters, and the console
// write, the buffer and the disk sink all get that one escaped string. A newline,
// carriage return or terminal escape in anything logged, from any file, shows as
// `\n`, `\r`, `\x1b` rather than forging a second line on /log, in server.log or
// on stdout.

import { escapeControl } from "./scrub.js";

// Held in memory and mirrored to disk by log-persist.ts, which replays this many
// lines back on boot — so /log shows the run-up to a restart, not just what has
// happened since. ~10k lines is a couple of MB at typical length.
const MAX = 10_000;

/** Set by log-persist to mirror each line to disk. Kept as a hook rather than a
 *  direct import so log-buffer stays safe to load first: its one import, scrub.ts,
 *  logs nothing and touches no disk. */
let sink: ((line: LogLine) => void) | null = null;
export function setLogSink(fn: (line: LogLine) => void): void {
  sink = fn;
}

export type LogLevel = "log" | "info" | "warn" | "error";

/** A line as it is stored on disk and replayed back — no sequence number,
 *  because a sequence number only means anything within one process. */
export interface StoredLogLine {
  /** ISO timestamp. */
  t: string;
  level: LogLevel;
  msg: string;
}

export interface LogLine extends StoredLogLine {
  /** Per-process, never persisted: lets /log poll with ?since=. Replayed lines get fresh numbers. */
  seq: number;
}

const lines: LogLine[] = [];
let nextSeq = 1;
let installed = false;

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** The one place a line enters the buffer, so seq assignment and the cap cannot
 *  drift between the console patch and the direct-append path. */
function push(level: LogLevel, msg: string, t: string): LogLine {
  const line: LogLine = { seq: nextSeq++, t, level, msg: escapeControl(msg) };
  lines.push(line);
  if (lines.length > MAX) lines.splice(0, lines.length - MAX);
  return line;
}

/** A console call's arguments as one string, joined as /log has always shown
 *  them: no format-string substitution, an Error as its stack. */
function render(args: unknown[]): string {
  try {
    return args
      .map((a) =>
        typeof a === "string" ? a : a instanceof Error ? (a.stack ?? a.message) : safeStringify(a),
      )
      .join(" ");
  } catch {
    // A throwing `stack` getter or `toString`: say so rather than drop the line.
    return `[log-buffer] a console line could not be rendered (${args.length} argument(s))`;
  }
}

/** Push first, unconditionally: the buffer is what /log reads, and it must fill
 *  even when log-persist never got as far as installing its disk sink. Returns
 *  the escaped text, which is what the console writes too. */
function record(level: LogLevel, args: unknown[]): string {
  const line = push(level, render(args), new Date().toISOString());
  try {
    sink?.(line);
  } catch {
    /* the line is in the buffer; a failed disk mirror must not break the caller */
  }
  return line.msg;
}

/** Patch console.{log,info,warn,error} to capture into the ring buffer and write
 *  the same escaped line to stdout/stderr; capture never throws. Idempotent. */
export function initLogCapture(): void {
  if (installed) return;
  installed = true;
  (["log", "info", "warn", "error"] as const).forEach((level) => {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      orig(record(level, args));
    };
  });
}

/** Snapshot of the buffered lines, oldest → newest. */
export function getLogLines(): LogLine[] {
  return lines.slice();
}

/** Warnings and errors held. Counted in place, not by copying the buffer: asked on every poll. */
export function getLevelCounts(): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const l of lines) {
    if (l.level === "error") errors++;
    else if (l.level === "warn") warnings++;
  }
  return { errors, warnings };
}

/** What a client polling /api/log gets back. */
export interface LogSlice {
  lines: LogLine[];
  /**
   * Replace, do not append. True when the caller asked for everything, or when
   * the buffer has rolled past what they last saw — in which case appending
   * would silently leave a hole where the dropped lines were.
   */
  reset: boolean;
  /** Highest seq now in the buffer; 0 when it is empty. Pass back as `since`. */
  latestSeq: number;
}

/**
 * Lines newer than `since`, or everything when `since` is null, has already been
 * evicted, or belongs to a different process.
 *
 * The eviction test compares against the OLDEST retained seq rather than
 * counting: a client that has seen seq N is only safe to append to if seq N+1 is
 * still here to prove nothing between them was dropped.
 */
export function getLogSince(since: number | null): LogSlice {
  const latestSeq = lines.length ? lines[lines.length - 1].seq : 0;
  const oldest = lines.length ? lines[0].seq : 0;
  const everything = (): LogSlice => ({ lines: lines.slice(), reset: true, latestSeq });

  if (since === null || !Number.isFinite(since) || since < 0) return everything();

  // A cursor above the newest seq is from before a restart: answer with a reset.
  if (since > latestSeq) return everything();

  if (lines.length > 0 && since + 1 < oldest) return everything();
  return { lines: lines.filter((l) => l.seq > since), reset: false, latestSeq };
}

/** Push a line directly into the buffer (bypassing console). Used to seed the
 *  buffer at startup with logs that pre-date this process — e.g. replaying the
 *  last update's activity from the persisted update.log so it survives the
 *  restart. `t` preserves the original timestamp when known. */
export function addLogLine(level: LogLevel, msg: string, t?: string): void {
  push(level, msg, t ?? new Date().toISOString());
}
