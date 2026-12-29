// Periodic disk-cache maintenance. Runs an initial prune shortly after startup
// (kept off the critical boot path) and then once a day, so the photo + plan-
// attachment caches can't grow without bound on a long-running host. A history kept
// for a set number of days goes the same way.

import { prunePhotoCache } from "./photo-cache.js";
import { pruneAttachmentCache } from "./pco-attachment-cache.js";
import { pruneLayoutImages } from "./layout-image-store.js";
import { getUserDataPath } from "./app-paths.js";
import { pruneOutputHelperCache } from "./output-helper-download.js";
import { pruneResiHistory } from "./resi-history-store.js";
import { pkgVersion } from "./updater.js";
import { tidyStagePlotFiles } from "./stageplots-files.js";
import { stageplotsStore } from "./stageplots-store.js";
import { scrub, scrubError } from "./scrub.js";
import { cleared, clearedInterval } from "./timers.js";

const INITIAL_DELAY_MS = 30_000; // let startup settle first
const INTERVAL_MS = 24 * 60 * 60 * 1000; // daily

class CacheMaintenance {
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;

  start(): void {
    this.stop();
    this.initialTimer = setTimeout(() => {
      void this.runOnce();
      this.intervalTimer = setInterval(() => void this.runOnce(), INTERVAL_MS);
      this.intervalTimer.unref();
    }, INITIAL_DELAY_MS);
    // A housekeeping prune is never what keeps the process alive.
    this.initialTimer.unref();
  }

  stop(): void {
    this.initialTimer = cleared(this.initialTimer);
    this.intervalTimer = clearedInterval(this.intervalTimer);
  }

  /** Runs every prune, each on its own so one failing cannot skip the rest.
   *  Returns the names of the ones that threw; each is on the log. */
  async runOnce(): Promise<string[]> {
    const prunes: [string, () => Promise<unknown>][] = [
      ["photos", prunePhotoCache],
      ["attachments", pruneAttachmentCache],
      ["layout images", pruneLayoutImages],
      // Stage-plot files a background stopped naming: a deleted upload, an old
      // clean-up result, a PDF whose page never arrived. Deletes and clean-up
      // tidy as they go, but skip anything under an hour old. Logs for itself.
      ["stage plot files", () => tidyStagePlotFiles(stageplotsStore)],
      // The Mac output helper's zips, about 290 MB a version: an update leaves the
      // old version's behind, and a server that is never asked for it again would
      // keep them for good.
      ["output helper", () => pruneOutputHelperCache(getUserDataPath(), pkgVersion())],
      ["Resi history", pruneResiHistory],
    ];
    const failed: string[] = [];
    for (const [name, prune] of prunes) {
      try {
        await prune();
      } catch (err) {
        failed.push(name);
        console.error("[cache-maintenance] a prune failed, the others still ran:", scrub(name), scrubError(err));
      }
    }
    return failed;
  }
}

export const cacheMaintenance = new CacheMaintenance();
