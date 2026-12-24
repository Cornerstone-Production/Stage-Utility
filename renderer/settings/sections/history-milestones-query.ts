// history-milestones-query.ts — the operator's milestones, read under ONE query key.
//
// The panel that edits them (Settings → Advanced → Data) and the Trends card that draws
// them read this same entry, and the panel writes every answer into it, so a milestone
// added or removed shows on the card at once instead of when the card next mounts.

import { useQuery } from "@tanstack/react-query";

import { invoke } from "../../lib/api";
import { logReadFailure } from "../../lib/client-log";
import type { StoredMilestone } from "./history-trends/trends";

export const MILESTONES_QUERY_KEY = ["history:listMilestones"] as const;

/** The stored milestones; `isError` is a failed read, which is not an empty list. A failure
 *  is logged here, once per read, so no reader has to. */
export function useMilestones() {
  return useQuery({
    queryKey: MILESTONES_QUERY_KEY,
    queryFn: async () => {
      try {
        return (await invoke<StoredMilestone[]>("history:listMilestones")) ?? [];
      } catch (err) {
        logReadFailure("history", "the milestones", err);
        throw err;
      }
    },
  });
}
