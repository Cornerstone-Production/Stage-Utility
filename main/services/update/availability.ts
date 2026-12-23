import type { UpdateStatus } from "../../types/state.js";

/** Releases when tag-based, else commits. */
export function availableCount(status: UpdateStatus | null | undefined): number {
  if (!status) return 0;
  return status.tagBased ? (status.releasesBehind ?? 0) : (status.behindUserFacing ?? 0);
}

/** Whether to tell the operator anything at all. */
export function isUpdateAvailable(status: UpdateStatus | null | undefined): boolean {
  return availableCount(status) > 0;
}

/** The release on offer is the one whose update failed: the operator may try it
 *  again, and the schedule does not. A newer release is a different version. */
export function retryHeld(status: UpdateStatus | null | undefined): boolean {
  return !!status?.failedUpdate && status.failedUpdate.tag === status.targetTag;
}
