import { useCallback } from "react";

import { invoke } from "../lib/api";
import { useStatusChannel, type StatusChannelResult } from "./use-status-channel";

// Hydrates once on mount because the channel only broadcasts on change: a
// display opened mid-service would otherwise sit blank until something moved.
// Ordering between that hydrate and the first push is useStatusChannel's job —
// see the note there for the staleness this used to have.
//
// The hydrate comes in as `read` rather than being looked up from the platform,
// so each platform's invoke call and its channel are written in the hook that
// sends it: api-channels.test.ts credits a channel only to a call that names
// it, and cannot tell which entry a table read through the platform sends.

/** Plus whether it has answered yet — Home's streaming card, the context bar
 *  and the custom-layout streaming widgets judge "connected" from `value`, and
 *  must not say "not connected" (or reuse OBS's own "connected" for the
 *  streaming trio) before `known` is true. See useStatusChannel's own header. */
export function useResiStatus(enabled = true): StatusChannelResult<StreamStatusDTO> {
  const read = useCallback(() => invoke<StreamStatusDTO>("resi:getStatus"), []);
  return useStatusChannel<StreamStatusDTO>(read, "resi:status", enabled);
}

export function useYouTubeStatus(enabled = true): StatusChannelResult<YouTubeStatusDTO> {
  const read = useCallback(() => invoke<YouTubeStatusDTO>("youtube:getStatus"), []);
  return useStatusChannel<YouTubeStatusDTO>(read, "youtube:status", enabled);
}
