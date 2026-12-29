import { useCallback } from "react";

import { invoke } from "../lib/api";
import { useStatusChannel, type StatusChannelRead } from "./use-status-channel";

/** Stable identity, so a hook with nothing yet does not hand a new array out per render. */
const NO_CHANNELS: ProdcomChannelDTO[] = [];

/**
 * ProdCom's own channel list — every channel the box has, whether or not it has
 * spoken. Reads the current list once on mount, then replaces it with each
 * "prodcom:channels" broadcast (the server sends the whole list, the same shape
 * as useTranscript). Used by the Transcription colors panel to list every
 * channel, and available to anything else that wants ProdCom's own colors.
 */
export function useProdcomChannels(enabled = true): ProdcomChannelDTO[] {
  return useProdcomChannelsRead(enabled).channels;
}

/** useProdcomChannels plus whether the read has answered, failed, and how to ask again:
 *  for the list that must tell "none yet" from "could not be read". */
export function useProdcomChannelsRead(enabled = true): Omit<StatusChannelRead<ProdcomChannelDTO[]>, "value"> & { channels: ProdcomChannelDTO[] } {
  const read = useCallback(() => invoke<ProdcomChannelDTO[]>("prodcom:getChannels"), []);
  const { value, ...rest } = useStatusChannel<ProdcomChannelDTO[]>(read, "prodcom:channels", enabled);
  return { channels: Array.isArray(value) ? value : NO_CHANNELS, ...rest };
}
