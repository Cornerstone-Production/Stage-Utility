// history-removed.ts — Tell open History pages that a record is gone from its
// store, so a list holding it drops the row (see ATTENDANCE_REMOVED_CHANNEL).
// One home for the payload, and for the delete that must announce itself.

import { ATTENDANCE_REMOVED_CHANNEL, TIMELINE_REMOVED_CHANNEL, type HistoryRecordRemoved } from "../types/history.js";
import { broadcast } from "./broadcaster.js";

export type HistoryRemovedChannel = typeof ATTENDANCE_REMOVED_CHANNEL | typeof TIMELINE_REMOVED_CHANNEL;

export function announceRemoved(channel: HistoryRemovedChannel, serviceKey: string): void {
  broadcast(channel, { serviceKey } satisfies HistoryRecordRemoved);
}

/**
 * Delete a record and, when it was there, announce it on `channel`. Null for a
 * store whose record goes with another's (SPL: a page drops the sound with the timeline). Answers whether it was there; a
 * failed delete throws and announces nothing.
 */
export async function deleteAnnounced(
  store: { delete(serviceKey: string): Promise<boolean> },
  channel: HistoryRemovedChannel | null,
  serviceKey: string,
): Promise<boolean> {
  const gone = await store.delete(serviceKey);
  if (gone && channel) announceRemoved(channel, serviceKey);
  return gone;
}
