// shutdown.ts — the way out: what runs between deciding to exit and the exit,
// for a signal (SIGTERM, SIGINT; exitOnSignals), and for a restart or a crash
// (exitForRestart and exitOnCrash in update/relaunch.ts).
//
// server.ts hands over what stops its services; this writes what is still
// waiting to be written, then exits. Here rather than in server.ts so a test
// can send the signal to a child process and read the disk after it is gone
// (shutdown.test.ts): nothing can boot server.ts on a port of its own.

import { baptismTimerService } from "./baptism-timer-service.js";
import { sampleArchive, type ExitWrite } from "./archive/sample-archive.js";
import { armTimeout, settles } from "./timers.js";
import { scrub, scrubError } from "./scrub.js";
import { setWayOut } from "./update/relaunch.js";

/**
 * The longest the way out takes, from its start to the exit. Anything that
 * stops this server and then force-kills it (a supervisor's stop timeout, an
 * update script) waits at least this long first, plus exitForRestart's delay
 * when it goes that way (1.2 s at most). Kept under 20 s, the figure usually
 * given for launchd's default ExitTimeOut (launchd.plist(5) says only that it
 * is system-defined); systemd's default stop timeout is 90 s.
 *
 * Every step has its own bound inside it, so a step that does not finish is
 * named on a log line and the next one runs:
 *
 * 1. stop() is called. What it stops at once (pollers, integrations) stops
 *    before anything else runs; what it then waits on (closing the HTTP
 *    server, disconnecting devices) runs beside the archive.
 * 2. The archive writes what it holds, up to exitLimits.writeBudgetMs (12 s).
 * 3. stop() is waited for until wayLimits.stopByMs (14 s) from the start.
 * 4. The baptism timer's last save, up to wayLimits.baptismSaveMs (1.5 s).
 * 5. Rows the archive still has not written are kept for the next start: one
 *    synchronous append, normally milliseconds. It has no bound of its own; on
 *    a disk that hangs rather than refusing it hangs as the archive's own
 *    writes did, which a process cannot exit past anyway.
 *
 * shutdown.test.ts holds the steps' bounds inside this.
 */
export const EXIT_BOUND_MS = 15_500;

export const wayLimits = { stopByMs: 14_000, baptismSaveMs: 1_500 };

/** What the way out did, for its caller to exit on. */
export interface WayOut {
  wrote: ExitWrite;
  /** Recorded rows not on disk at the exit, and whether they were kept for the next start (sampleArchive.keepUnwritten). */
  unwrittenRows: number;
  kept: boolean;
  /** Steps that failed or did not finish within their bound, each said on its own line. */
  unfinished: string[];
}

let stopServices: (() => Promise<void>) | null = null;
let leaving: Promise<WayOut> | null = null;

/**
 * Run the way out. A second call while it runs (a signal during a restart's
 * way out) gets the same answer rather than a second run. Never rejects.
 */
export function wayOut(): Promise<WayOut> {
  leaving ??= leave().finally(() => (leaving = null));
  return leaving;
}

async function leave(): Promise<WayOut> {
  const started = Date.now();
  const unfinished: string[] = [];
  // Called now and not awaited: the recording data comes first, and nothing
  // stop() waits on may hold it back. Before server.ts has registered it (a
  // crash while starting) there is nothing to stop.
  const stop = stopServices;
  const stopping = stop ? (async () => stop())() : null;
  // A stop() that throws at once rejects before step() below is waiting on it:
  // marked handled now, so it is not an unhandled rejection meanwhile. step()
  // still reads the rejection and says it.
  stopping?.catch(() => undefined);
  // Rows still queued, or held by a merge or an import that will not finish.
  // Bounded, never rejects, and says on [archive] lines what it could not write.
  const wrote = await sampleArchive.settleForExit();
  if (stopping) await step("[server]", "stopping the services", stopping, started + wayLimits.stopByMs - Date.now(), unfinished);
  // A press in the last 800 ms is still waiting on the timer's debounced save:
  // last, once nothing can press anything.
  await step("[baptism-timer]", "saving its state", baptismTimerService.flush(), wayLimits.baptismSaveMs, unfinished);
  // Last, with nothing left to wait for: rows the archive still has not written
  // (some may have landed during the steps above) go to a file the next start
  // writes from. Synchronous, so it is the one step without a bound of its own.
  const { rows: unwrittenRows, kept } = sampleArchive.keepUnwritten();
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  console.log(`[server] shutdown complete in ${scrub(seconds)} s` + (unfinished.length > 0 ? `; not finished: ${scrub(unfinished.join(", "))}` : ""));
  return { wrote, unwrittenRows, kept, unfinished };
}

/**
 * Wait for one step of the way out, at most `ms`. One that throws or runs out
 * of time is said on its tagged line and added to `unfinished`, and the way
 * out carries on, since it has to reach the exit; the caller reads `unfinished`.
 */
async function step(tag: string, what: string, work: Promise<unknown>, ms: number, unfinished: string[]): Promise<void> {
  try {
    if (await settles(work, ms)) return;
    console.error(`${tag} ${what} did not finish within ${scrub(Math.round(ms / 100) / 10)} s; exiting without it`);
  } catch (err) {
    console.error(`${tag} ${what} failed on the way out: ${scrubError(err)}`);
  }
  unfinished.push(what);
}

/**
 * On SIGTERM or SIGINT: the way out, then exit 0, or 1 when recorded rows were
 * not confirmed written, so a supervisor's own log shows an unclean stop.
 */
export function exitOnSignals(stop: () => Promise<void>): void {
  stopServices = stop;
  const shutdown = (signal: string): void => {
    console.log(`[server] received ${scrub(signal)}, shutting down...`);
    void wayOut().then(({ unwrittenRows, kept }) => {
      if (unwrittenRows > 0) {
        console.error(`[server] exiting 1: ${scrub(unwrittenRows)} recorded row(s) were not confirmed written` + (kept ? "; kept for the next start" : ""));
      }
      process.exit(unwrittenRows > 0 ? 1 : 0);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

// A restart or a crash (exitForRestart) leaves the same way: after its delay,
// the way out, then its exit. Rows the way out could not write are said on its
// [archive] line; the restart goes ahead with `code` all the same, since a
// server left down records nothing.
setWayOut((code, delayMs, exit) => armTimeout(() => void wayOut().finally(() => exit(code)), delayMs));
