// timers.ts — arming a timer whose delay is not a constant, clearing a timer held
// in a nullable field, and how long to wait before the next try.
//
// Node keeps a timer's delay in a signed 32-bit integer. Anything over
// MAX_TIMER_MS (about 24.8 days) is quietly replaced by 1 ms, with only a
// process warning: a one-shot fires at once and, if its callback re-arms from
// the same far deadline, loops every millisecond; an interval runs every
// millisecond for good. A delay that is stored, configured or computed goes
// through `armTimeout` or `armInterval` below, which cannot be handed that.
// timers.test.ts holds every raw setTimeout and setInterval in main/ to a
// delay the source proves is a constant.

import { clamp, type Range } from "./clamp.js";
import { scrub } from "./scrub.js";

/** The longest delay Node keeps as given. */
export const MAX_TIMER_MS = 2_147_483_647; // 2 ** 31 - 1

/**
 * `setTimeout(fn, ms)` for a delay that is not a constant. Returns a handle
 * `cleared`, `clearTimeout` and `.unref()` take as they take any timer's.
 *
 * - Past MAX_TIMER_MS: waits the whole delay in equal steps and calls `fn` once,
 *   never early. The handle is an interval, so a test mocking only `setTimeout`
 *   must also mock `setInterval` to drive one.
 * - Negative (a deadline already past): runs on the next turn.
 * - Infinity or NaN: never calls `fn` (the handle is inert and does not keep the
 *   process alive), and logs a `[timers]` error naming the
 *   caller's file and line. Not thrown: these are armed from timer callbacks and
 *   a Ticker's re-arm, where a throw restarts the server or stops the poller.
 */
export function armTimeout(fn: () => void, ms: number): NodeJS.Timeout {
  if (Number.isNaN(ms) || ms === Infinity) {
    console.error(`[timers] a timeout was asked to wait ${scrub(String(ms))} ms; it will never fire (${scrub(callerLine())})`);
    // Inert, and unref'd: a handle that holds the event loop open would keep the process alive for a timer that never fires.
    return setInterval(() => {}, MAX_TIMER_MS).unref();
  }
  const wait = Math.max(0, ms);
  if (wait <= MAX_TIMER_MS) return setTimeout(fn, wait);
  const steps = Math.ceil(wait / MAX_TIMER_MS);
  let left = steps;
  const handle = setInterval(() => {
    if (--left > 0) return;
    clearInterval(handle);
    fn();
  }, Math.ceil(wait / steps));
  return handle;
}

/** `file.ts:line` of whoever called armTimeout: the file name, not its path, so
 *  a long install path cannot push the line number past scrub()'s cap. */
function callerLine(): string {
  const frame = new Error().stack?.split("\n")[3] ?? "";
  return /([^/\\\s(]+:\d+):\d+\)?\s*$/.exec(frame)?.[1] ?? "unknown";
}

/** The range a repeating timer may run in, and what the log line calls it. */
export interface IntervalRange extends Range {
  /** Fixed text naming the timer, for the `[timers]` line a clamp writes. */
  what: string;
}

/**
 * `setInterval(fn, ms)` for a cadence that is not a constant, held to `range`
 * (and to 1 ms..MAX_TIMER_MS whatever the range says). A cadence outside it is
 * clamped to the nearer end, Infinity and NaN to `max` (the slowest the
 * caller allows), and the clamp is logged on a `[timers]` line.
 */
export function armInterval(fn: () => void, ms: number, range: IntervalRange): NodeJS.Timeout {
  const lo = Math.max(1, range.min);
  const hi = Math.min(MAX_TIMER_MS, range.max);
  const every = Number.isNaN(ms) ? hi : clamp(ms, lo, hi);
  if (every !== ms) {
    console.warn(`[timers] ${scrub(range.what)}: every ${scrub(String(ms))} ms is outside ${scrub(lo)}..${scrub(hi)} ms; running every ${scrub(every)} ms`);
  }
  return setInterval(fn, every);
}

/** Clears the `setTimeout` (or `timeout`) handle `timer` if one is set, and returns null to store in its place:
 *  `this.retryTimer = cleared(this.retryTimer)`. */
export function cleared(timer: NodeJS.Timeout | null): null {
  if (timer) clearTimeout(timer);
  return null;
}

/** `cleared` for a `setInterval` handle. Node accepts either clear on either handle, but a
 *  test that mocks `setTimeout` alone leaves a real interval running if it is cleared through
 *  the mocked `clearTimeout`, so each kind is cleared by its own function. */
export function clearedInterval(timer: NodeJS.Timeout | null): null {
  if (timer) clearInterval(timer);
  return null;
}

/**
 * How long to wait after `failures` failures in a row: `minMs`, doubling per
 * failure, never past `maxMs`.
 *
 * The one doubling formula. Each caller keeps its own policy (the first wait,
 * the ceiling, any jitter, a window-aware clamp on top) and passes it in; what
 * used to drift was the arithmetic itself, written out nine ways with the index
 * starting at 0 in some and 1 in others. This one counts failures from 1, so a
 * caller holding a 0-based attempt passes `attempt + 1`.
 *
 * `maxMs` defaults to no ceiling, for a caller whose clamp is applied after.
 */
export function backoffMs(failures: number, minMs: number, maxMs = Infinity): number {
  return Math.min(maxMs, minMs * 2 ** Math.max(0, failures - 1));
}

/** A trailing throttle: `schedule()` marks work pending and, if no wait is running,
 *  starts one; when it ends, `flush` runs once for however many `schedule()` calls
 *  came in. `cancel()` drops the wait and the pending mark (a caller that publishes
 *  at once has nothing left to flush). */
export interface Trailing {
  /** Marks work pending. Returns true when it started the wait, false when one was already running. */
  schedule(): boolean;
  cancel(): void;
}

/** A burst of readings becomes one `flush` every `ms` at most, carrying the last. */
export function trailing(ms: number, flush: () => void): Trailing {
  let timer: NodeJS.Timeout | null = null;
  let dirty = false;
  return {
    schedule(): boolean {
      dirty = true;
      if (timer) return false;
      timer = armTimeout(() => {
        timer = null;
        if (!dirty) return;
        dirty = false;
        flush();
      }, ms);
      return true;
    },
    cancel(): void {
      timer = cleared(timer);
      dirty = false;
    },
  };
}

/**
 * Whether `p` settles within `ms`: true when it resolves in time, false when
 * the time runs out first. Rejects when `p` rejects in time, so a caller tells
 * a failure from a wait that ran out. The timer is cleared either way.
 */
export async function settles(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | null = null;
  const late = new Promise<false>((resolve) => (timer = armTimeout(() => resolve(false), Math.max(0, ms))));
  try {
    return await Promise.race([p.then(() => true as const), late]);
  } finally {
    cleared(timer);
  }
}

/** One turn of the event loop's I/O phase: callbacks of writes that finished while it was busy run
 *  before this resolves. Long work gives the server its turn with it. */
export function ioTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
