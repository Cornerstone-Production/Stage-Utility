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
import { EXIT_BOUND_MS } from "./exit-bound.js";

export { EXIT_BOUND_MS };

/**
 * The way out's steps and their bounds. EXIT_BOUND_MS (exit-bound.ts, 15.5 s)
 * is the longest the whole way out takes, from its start to the exit. Anything
 * that stops this server and then force-kills it (a supervisor's stop timeout,
 * an update script) waits at least that long first, plus exitForRestart's
 * delay when it goes that way (1.2 s at most): the waiters in this repo wait
 * EXIT_WAIT_SEC (22 s). Kept under 20 s, the figure usually given for launchd's
 * default ExitTimeOut (launchd.plist(5) says only that it is system-defined);
 * systemd's default stop timeout is 90 s.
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
 * shutdown.test.ts holds the steps' bounds inside EXIT_BOUND_MS.
 */
export const wayLimits = { stopByMs: 14_000, baptismSaveMs: 1_500 };

/** What the way out did, for its caller to exit on. */
export interface WayOut {
  /** What the archive wrote; null when writing its rows threw. */
  wrote: ExitWrite | null;
  /** Recorded rows not on disk at the exit, and whether they were kept for the next start (sampleArchive.keepUnwritten). */
  unwrittenRows: number;
  kept: boolean;
  /** Steps that failed or did not finish within their bound, each said on its own line. */
  unfinished: string[];
  /** A step of the archive's way out threw, or a reader it told of written rows did (said on [archive] lines). */
  failed: boolean;
}

let stopServices: (() => Promise<void>) | null = null;
let leaving: Promise<WayOut> | null = null;

/**
 * Run the way out. A second call while it runs (a signal during a restart's
 * way out) gets the same answer rather than a second run. A throw in one of
 * the archive's steps is said and counted in `failed`, one in another step is
 * named in `unfinished`, and rows not on disk are kept whatever threw.
 * exitAfterWayOut exits even if this rejects.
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
  let wrote: ExitWrite | null = null;
  let failed: boolean;
  let unwritten = { rows: 0, kept: false };
  // Rows still queued, or held by a merge or an import that will not finish.
  // Bounded, and says on [archive] lines what it could not write. A throw in
  // it is said, and the steps after it still run: the rows it did not write
  // are kept at the end. Neither step after it can throw (step() catches, and
  // a synchronous throw from flush() becomes a rejection step() reads), so the
  // keeping is reached whatever threw.
  try {
    wrote = await sampleArchive.settleForExit();
    failed = wrote.listenerFailures > 0;
  } catch (err) {
    console.error(`[archive] on the way out: writing the rows failed: ${scrubError(err)}`);
    unfinished.push("writing the archive's rows");
    failed = true;
  }
  if (stopping) await step("[server]", "stopping the services", stopping, started + wayLimits.stopByMs - Date.now(), unfinished);
  // A press in the last 800 ms is still waiting on the timer's debounced save:
  // last, once nothing can press anything.
  await step("[baptism-timer]", "saving its state", (async () => baptismTimerService.flush())(), wayLimits.baptismSaveMs, unfinished);
  // Last: rows the archive still has not written (some may have landed during
  // the steps above) go to a file the next start writes from. Synchronous, so
  // it is the one step without a bound of its own.
  try {
    unwritten = sampleArchive.keepUnwritten();
  } catch (err) {
    console.error(`[archive] on the way out: keeping the rows not written failed: ${scrubError(err)}`);
    unfinished.push("keeping the archive's rows");
    failed = true;
  }
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  console.log(`[server] shutdown complete in ${scrub(seconds)} s` + (unfinished.length > 0 ? `; not finished: ${scrub(unfinished.join(", "))}` : ""));
  return { wrote, unwrittenRows: unwritten.rows, kept: unwritten.kept, unfinished, failed };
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

/** The highest exit code any caller of the way out has asked for. */
let askedCode = 0;
/** A stop (exitOnSignals) is among the callers: only a stop exits 1 for what the way out found. */
let stopAsked = false;

/**
 * After `delayMs`, the way out, then `exit` with `code`. When recorded rows
 * were not confirmed written or a step of the archive's failed, a [server]
 * line says so, and a stop (`isStop`) exits 1, so a supervisor's own log shows
 * an unclean stop. A restart or a crash exits with the code it asked for
 * whatever the way out found: nothing in the repo shows every service manager
 * relaunching after a self-exit of 1, and a server left down is worse than a
 * quiet exit code; the rows are in the spill file and written at the next
 * start either way. Exits from both arms: a way out that rejects is said too.
 *
 * Two exits sharing one way out (a crash during a stop's, or a stop during a
 * crash's) exit with the highest code either asks for, whichever runs first:
 * `code` is taken as this is called, not after the delay, so a stop's way out
 * ending inside a crash's delay exits 1.
 */
function exitAfterWayOut(code: number, delayMs: number, exit: (code: number) => void, isStop = false): void {
  askedCode = Math.max(askedCode, code);
  stopAsked ||= isStop;
  armTimeout(() => {
    wayOut().then(
      ({ unwrittenRows, kept, failed }) => {
        const why: string[] = [];
        if (unwrittenRows > 0) why.push(`${scrub(unwrittenRows)} recorded row(s) were not confirmed written` + (kept ? "; kept for the next start" : ""));
        if (failed) why.push("a step of the archive's way out failed, as the [archive] lines above say");
        const exitCode = Math.max(askedCode, stopAsked && why.length > 0 ? 1 : 0);
        if (why.length > 0) console.error(`[server] exiting ${scrub(exitCode)}: ${why.join("; ")}`);
        exit(exitCode);
      },
      (err: unknown) => {
        const exitCode = Math.max(askedCode, stopAsked ? 1 : 0);
        console.error(`[server] the way out failed: ${scrubError(err)}; exiting ${scrub(exitCode)}`);
        exit(exitCode);
      },
    );
  }, delayMs);
}

/** On SIGTERM or SIGINT: the way out, then exit 0, or 1 when it did not write everything (exitAfterWayOut). */
export function exitOnSignals(stop: () => Promise<void>): void {
  stopServices = stop;
  const shutdown = (signal: string): void => {
    console.log(`[server] received ${scrub(signal)}, shutting down...`);
    exitAfterWayOut(0, 0, (code) => process.exit(code), true);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

// A restart or a crash (exitForRestart) leaves the same way, after its delay,
// with the code it asked for.
setWayOut((code, delayMs, exit) => exitAfterWayOut(code, delayMs, exit));
