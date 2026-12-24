import type { AutoApplyBlocked, UpdateStatus } from "../../types/state.js";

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

/** Why automatic updates wait, and what clears it, in one sentence: the Updates panel
 *  says it, and the schedule's [updater] line says it once per change. */
export function autoApplyWaitSentence(blocked: AutoApplyBlocked): string {
  switch (blocked.why) {
    case "failed":
      return `Automatic updates will not apply ${blocked.tag} again: it did not install here. Try again installs it; a newer release is applied as usual.`;
    case "restart":
      return `Automatic updates wait: ${blocked.tag} is installed and waits for a restart.`;
    case "check":
      return "Automatic updates wait until a check completes.";
    case "record":
      return "Automatic updates wait: the record of past updates was found corrupt and set aside. The next update you start here resumes them.";
    case "setaside":
      return "Automatic updates wait: update-notices.json is missing and only a copy set aside as corrupt is left beside it, so past updates here are not known. The next update you start here resumes them.";
    case "unreadable":
      return `Updates cannot start: ${blocked.file} in the data folder cannot be read (${blocked.error}). Fix that, then restart the server, and updates start again.`;
    case "unwritable":
      return `Updates cannot start: ${blocked.file} in the data folder cannot be written (${blocked.error}). They start again once it can be.`;
    case "orphan":
      return "Automatic updates wait: the last update's result names no release. The next update you start here resumes them.";
    case "build":
      return "Automatic updates wait: whether the last build finished cannot be read. They resume once it can; an update you start here writes that record again when its install and build finish.";
  }
}
