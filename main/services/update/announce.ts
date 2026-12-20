// Mark announced only once a subscriber heard it.

import { broadcast, channelHasSubscribers } from "../broadcaster.js";
import { updateNoticesStore } from "../update-notices-store.js";
import { isUpdateAvailable } from "./availability.js";
import type { UpdateStatus } from "../../types/state.js";

/** The channel a client listens on for "there is a new version". */
export const NOTICE_CHANNEL = "update:notice";

export interface UpdateNoticePayload {
  /** The tag being offered, which is also the identity of the announcement. */
  tag: string;
  /** How many releases behind this box is, for the wording. */
  count: number;
}

/** Announce an available update, at most once per tag. */
export async function announceIfNew(status: UpdateStatus | null | undefined): Promise<boolean> {
  if (!isUpdateAvailable(status)) return false;

  const tag = status?.targetTag ?? status?.version ?? null;
  if (!tag) return false;

  const current = await updateNoticesStore.load();
  if (current.announcedTag === tag) return false;

  // Nobody listening: say nothing, record nothing, try again next time.
  if (!channelHasSubscribers(NOTICE_CHANNEL)) return false;

  const payload: UpdateNoticePayload = {
    tag,
    count: status?.tagBased ? (status.releasesBehind ?? 0) : (status?.behindUserFacing ?? 0),
  };
  broadcast(NOTICE_CHANNEL, payload);
  await updateNoticesStore.update((cur) => ({ ...cur, announcedTag: tag }));
  return true;
}
