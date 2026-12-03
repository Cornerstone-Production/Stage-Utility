// stream-start-store.ts — when we first saw each platform go live.
//
// Only needed because a platform may report that it IS streaming without saying
// since when. Resi's encoder status is the case in hand: it carries a state, not
// a start time. The elapsed clock has to come from somewhere, and the only
// honest alternative to a real start time is the first moment this app observed
// the stream.
//
// Persisted, because the failure it prevents is specific and happens at the
// worst time: the server restarts mid-service — an update, a crash, a power
// blip — and an in-memory start would reset to zero. The number on the wall
// would then say the stream began seconds ago when it has been running for
// forty minutes.
//
// RUNTIME, not config. It is an observation about a stream that happened, not
// the operator's work, and restoring last month's backup must not tell today's
// service it went live in July.

import { DataStore } from "./data-store.js";
import { scrubError } from "./scrub.js";

/** Platform id -> ISO moment we first saw it live. */
type Starts = Record<string, string>;

const store = new DataStore<Starts>("stream-starts.json", {}, "runtime");

let cache: Starts = {};
let loaded = false;

export const streamStartStore = {
  /** Read from disk once, at startup. Safe to call more than once. */
  async init(): Promise<void> {
    if (loaded) return;
    cache = await store.load();
    loaded = true;
  },

  /** A start already established for this platform, or null. Never writes. */
  known(platform: string): string | null {
    return cache[platform] ?? null;
  },

  /**
   * Record NOW as the moment this stream started.
   *
   * ONLY CALL THIS HAVING WATCHED THE STREAM GO LIVE — the previous poll saw the
   * platform connected and off air, and this one sees it live. Calling it on any
   * first sighting is what produced a stream that claimed to have started the
   * moment the integration was configured: set Resi up mid-service and the wall
   * read 0:00 on a broadcast forty minutes old.
   *
   * "We do not know" is a real answer here and the widgets render it — LIVE with
   * no number under it. A number is worse than no number when it is wrong,
   * because nobody can tell.
   *
   * Reads through the cache rather than awaiting a load, because the caller is a
   * poll tick and must not block on disk.
   */
  observe(platform: string): string {
    const existing = cache[platform];
    if (existing) return existing;
    const now = new Date().toISOString();
    cache = { ...cache, [platform]: now };
    void store.save(cache).catch((err) => {
      // Reported rather than swallowed, but not thrown: losing the persisted
      // start costs an accurate clock after a restart, and taking the poll down
      // with it would cost the live indicator entirely.
      console.error("[stream-starts] could not persist the observed start:", scrubError(err));
    });
    return now;
  },

  /** A real start time from the platform. Stored so a restart keeps agreeing
   *  with it even if the platform stops reporting it. */
  remember(platform: string, startedAt: string): void {
    if (cache[platform] === startedAt) return;
    cache = { ...cache, [platform]: startedAt };
    void store.save(cache).catch((err) => {
      console.error("[stream-starts] could not persist the reported start:", scrubError(err));
    });
  },

  /** The stream ended. Forget it, so the next one times from its own start. */
  clear(platform: string): void {
    if (!(platform in cache)) return;
    const next = { ...cache };
    delete next[platform];
    cache = next;
    void store.save(cache).catch((err) => {
      console.error("[stream-starts] could not clear the observed start:", scrubError(err));
    });
  },

  /** For tests. */
  _reset(): void {
    cache = {};
    loaded = false;
  },
};
