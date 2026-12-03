// boot-reconcile.ts — the boot step that closes history records a prior run left
// open, split out of server.ts so what it logs can be tested.
//
// server.ts is a script: importing it starts the whole server, so a log line in
// it can only be checked by reading its source. This runs the real thing.

import { reconcileOpenRecords } from "./reconcile-records.js";
import { scrubError } from "./scrub.js";

/**
 * Run the boot-time record repair. A failure is said on /log and boot carries
 * on: reconcileOpenRecords rethrows only after it has closed what it could, and
 * writes a marker so the repair runs again next boot, so stopping the server
 * here would blank every screen to save a repair that retries by itself.
 */
export async function reconcileAtBoot(run: () => Promise<unknown> = reconcileOpenRecords): Promise<void> {
  try {
    await run();
  } catch (err) {
    console.error("[server] reconcile failed:", scrubError(err));
  }
}
