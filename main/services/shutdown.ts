// shutdown.ts — the end of a graceful shutdown (SIGTERM, SIGINT).
//
// server.ts hands over what stops its services; this writes what is still
// waiting to be written, then exits. Here rather than in server.ts so a test
// can send the signal to a child process and read the disk after it is gone
// (shutdown.test.ts): nothing can boot server.ts on a port of its own.

import { baptismTimerService } from "./baptism-timer-service.js";
import { sampleArchive } from "./archive/sample-archive.js";
import { scrub, scrubError } from "./scrub.js";

/**
 * On SIGTERM or SIGINT: run `stop`, then, however it ends, write what the
 * baptism timer and the raw archive still hold, then exit 0. A `stop` that
 * throws is said on /log and the process does not exit, as before.
 */
export function exitOnSignals(stop: () => Promise<void>): void {
  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[server] received ${scrub(signal)}, shutting down...`);
    try {
      await stop();
    } finally {
      // A press in the last 800ms is still waiting on the timer's debounced save.
      // Last, once nothing can press anything, and even if a stop above threw. A
      // deliberate exception to the catch-rethrows-or-returns rule, like the
      // timer's own emitRaw(): shutdown has to reach process.exit, so the failure
      // is said on /log and shutdown carries on.
      await baptismTimerService.flush().catch((err) => {
        console.error("[baptism-timer] state not saved before shutdown:", scrubError(err));
      });
      // Rows still queued, or held by a merge or an import that will not finish.
      // Bounded, never rejects, and says on [archive] lines what it could not write.
      await sampleArchive.settleForExit();
    }
    console.log("[server] shutdown complete");
    process.exit(0);
  };
  const failed = (err: unknown): void => console.error("[server] shutdown failed:", scrubError(err));
  process.on("SIGTERM", () => {
    shutdown("SIGTERM").catch(failed);
  });
  process.on("SIGINT", () => {
    shutdown("SIGINT").catch(failed);
  });
}
