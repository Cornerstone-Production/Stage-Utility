import { useCallback } from "react";

import { invoke } from "../lib/api";
import { useServerClockSample } from "../lib/server-clock";
import { useStatusChannel } from "./use-status-channel";

/**
 * Live ProVideoPlayer layer state, pushed on the "pvp:status" channel. Hydrates
 * once over HTTP so a freshly-loaded display is not blank until the next change,
 * then lives on the broadcast.
 *
 * `enabled` is the gate the layout renderer uses, and it matters more here than
 * for most: the channel's demand is what decides the poll cadence at the other
 * end, so an ungated hook would hold PVP at 1 Hz for a screen showing a clock.
 *
 * Ordering between the hydrate and the first push is useStatusChannel's job —
 * see the note there for the staleness this used to have.
 */
export function usePvpState(
  enabled = true,
  options?: { skipReplay?: boolean; onValue?: (status: PvpStatusDTO) => void },
): PvpStatusDTO | null {
  const read = useCallback(() => invoke<PvpStatusDTO>("pvp:getStatus"), []);
  const { value: status } = useStatusChannel<PvpStatusDTO>(read, "pvp:status", enabled, options);
  // PVP's frames feed the page's clock like every other server-stamped timestamp:
  // `sampledAt` is stamped as the poll returns, so a landing frame is a fair reading
  // of the offset. A still's "on screen" time is counted on that clock, and without
  // this it would depend on Planning Center being set up. A clip's is not (use-pvp-view.ts).
  useServerClockSample(status?.sampledAt);
  return status;
}
