// The watchdog measures silence.
// A slow download can keep making progress past the stall timeout.

import { plural } from "../plural.js";

/** No progress file change, no log growth, no result, for this long → marked
 *  stalled: the UI leaves "updating" and the log says so. Nothing is killed. */
export const STALL_TIMEOUT_MS = 10 * 60 * 1000;

/** Silent this long → the script and everything it started are stopped. Far
 *  past any quiet-but-healthy step (npm ci prints nothing until it is done). */
export const HARD_STALL_MS = 60 * 60 * 1000;

export class ApplyWatchdog {
  private lastActivityAt = 0;

  /** Called when an apply starts. */
  begin(now: number): void {
    this.lastActivityAt = now;
  }

  /** Called on any sign of life: a new step, or the log growing. */
  progress(now: number): void {
    this.lastActivityAt = now;
  }

  /** True once the run has been silent long enough to call it dead. */
  stalled(now: number, timeoutMs: number = STALL_TIMEOUT_MS): boolean {
    if (this.lastActivityAt === 0) return false; // no apply in flight
    return now - this.lastActivityAt >= timeoutMs;
  }

  /** Stop watching (the run ended, one way or another). */
  end(): void {
    this.lastActivityAt = 0;
  }

  /** How long the current silence has lasted, for the operator-facing message. */
  silentFor(now: number): string {
    const min = Math.round((now - this.lastActivityAt) / 60000);
    return plural(min, "minute");
  }
}
