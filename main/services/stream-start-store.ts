// First observed start for platforms that report live status without a start time.
// Persisted so a mid-service restart keeps the clock.
// Runtime data so restores cannot attach a previous start to today's stream.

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
   * Call only after seeing the stream go live. A first sighting may be mid-broadcast.
   * Read from cache because the poll tick cannot wait on disk.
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

  /** For tests: a restart. Waits for the saves already queued, then drops every
   *  copy in memory (this module's and the store's), so the next init() reads
   *  stream-starts.json as a fresh process would. _reset() alone leaves the
   *  store's own copy, which init() would answer from without touching the file. */
  async _restart(): Promise<void> {
    cache = {};
    loaded = false;
    await store.reload();
  },
};
