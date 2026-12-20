// main/services/video/feed-state.ts — one relay feed's live state from the last
// relay poll. Pure: no I/O, no clock read.

import type { FeedStatus } from "../../types/video.js";
import type { RelayPath } from "./relay.js";

/** Set when the relay log reports a B-frames close. `readyTime` is the path's own at that moment, so a poll whose readyTime moved on reads as stale. */
export interface BFramesMark {
  readyTime: string | null;
}

export interface FeedStateInput {
  kind: "pull" | "push";
  /** False reads as standby (never offline): a missing path only means offline once the relay is up. */
  relayUp: boolean;
  /** The relay's report for this feed's path; undefined when the relay does not know it. */
  path: RelayPath | undefined;
  bframesMark: BFramesMark | undefined;
  /** Pull sources are dialled only while something watches; true once a request went unanswered for the dial window and is still recent. */
  recentlyRequested: boolean;
  /** Epoch ms this feed was last confirmed live, from the seen store; null if
   *  never. */
  lastSeenAt: number | null;
}

export function feedState(i: FeedStateInput): FeedStatus {
  const { kind, relayUp, path, bframesMark, recentlyRequested, lastSeenAt } = i;

  // relayUp false is standby, never red offline, whatever `path` says.
  if (!relayUp) return { state: "standby" };

  // Relay up but no path for this feed: the source is absent.
  if (!path) return { state: "offline", lastSeenAt };

  if (path.ready) {
    const video = path.video;
    const picture = { codec: video?.codec, width: video?.width, height: video?.height, profile: video?.profile };
    if (video?.codec === "H265") return { state: "delayed", delayedBecause: "codec", ...picture };
    if (bframesMark && bframesMark.readyTime === path.readyTime) {
      return { state: "delayed", delayedBecause: "b-frames", ...picture };
    }
    return { state: "live", ...picture };
  }

  // Pull sources are on-demand: unready with nobody asking is standby, not evidence of failure.
  if (kind === "pull") {
    return recentlyRequested ? { state: "offline", lastSeenAt } : { state: "standby" };
  }

  // A push feed never seen is waiting.
  return lastSeenAt === null ? { state: "waiting" } : { state: "offline", lastSeenAt };
}
