// main/services/video/seen-store.ts — when each feed was last confirmed live.
//
// Runtime store (an observation, never restored). The Map is kept so feedState()
// reads synchronously; the disk write is throttled to once a minute per feed
// because the status poll runs every 3 s.

import { DataStore } from "../data-store.js";

/** `{ [feedId]: epoch ms last confirmed live }`. */
export const videoSeenStore = new DataStore<Record<string, number>>("video-seen.json", {}, "runtime");

/** How often any one feed's entry may reach disk; memory updates on every call. */
export const SEEN_WRITE_INTERVAL_MS = 60_000;

const seen = new Map<string, number>();
const lastWrittenAt = new Map<string, number>();

/** Populate the in-memory Map from disk. Call once at startup. */
export async function loadSeen(): Promise<void> {
  const raw = await videoSeenStore.load();
  for (const [id, at] of Object.entries(raw)) seen.set(id, at);
}

/** Epoch ms `feedId` was last confirmed live, or null if never. */
export function lastSeenAt(feedId: string): number | null {
  return seen.get(feedId) ?? null;
}

/**
 * Record `feedId` live at `at`: immediate in memory, on disk at most once a
 * minute per feed. `lastWrittenAt` is set only after the write lands, so a
 * failed write is retried on the next poll; the caller handles the throw.
 */
export async function noteSeen(feedId: string, at: number): Promise<void> {
  seen.set(feedId, at);
  const last = lastWrittenAt.get(feedId);
  // `undefined` (never written) always writes; a `?? 0` default would suppress a first write.
  if (last !== undefined && at - last < SEEN_WRITE_INTERVAL_MS) return;
  await videoSeenStore.update((current) => ({ ...current, [feedId]: at }));
  lastWrittenAt.set(feedId, at);
}

/** Force the in-memory value to disk now, ignoring the throttle. Called when a feed leaves ready, so its last-seen is not lost. */
export async function flushSeen(feedId: string): Promise<void> {
  const at = seen.get(feedId);
  if (at === undefined) return; // nothing has ever been recorded for this feed
  await videoSeenStore.update((current) => ({ ...current, [feedId]: at }));
  lastWrittenAt.set(feedId, at);
}

/**
 * Forget everything about `feedId`, memory and disk. A new feed can mint the
 * same id again and has no history. Memory is deleted only after the disk
 * delete, so a restart cannot resurrect it.
 */
export async function forgetSeen(feedId: string): Promise<void> {
  await videoSeenStore.update((current) => {
    if (!(feedId in current)) return current; // nothing to remove — no write
    const { [feedId]: _removed, ...rest } = current;
    return rest;
  });
  seen.delete(feedId);
  lastWrittenAt.delete(feedId);
}
