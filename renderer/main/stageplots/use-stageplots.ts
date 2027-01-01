// use-stageplots.ts — the stage plots document, read once and then live.
//
// GET /api/stageplots on mount; every change anywhere broadcasts the whole
// document on stageplots:updated, which replaces it here. The editor also
// calls refresh() after each of its own saves, so its change shows even if
// the event stream is reconnecting at that moment.
//
// useRereadChannel keeps the order: a read never puts back a document older than a broadcast
// that went out while it was on its way. refresh() reads afresh, and so does the stream's return
// from a drop: the connect-time snapshot does not carry the document. A read that fails is said
// on /log and made again until it reads, so a page is not left on the document from before an outage.

import { STAGEPLOTS_CHANNEL, type StagePlotsView } from "@main/types/stageplots";

import { useRereadChannel } from "../use-reread-channel";
import { stageplotsApi } from "./stageplots-api";

/** How long after a failed read the document is read again: as the drafts are (use-plot-drafts.ts). Mutable for a test. */
export const STAGEPLOTS_REREAD = { firstMs: 2000, maxMs: 30_000 };

export interface StagePlotsState {
  doc: StagePlotsView | null;
  loading: boolean;
  /** The last read failed and no broadcast has answered since. */
  error: boolean;
  /** Read the document again, as after a save. */
  refresh: () => void;
}

export function useStagePlots(): StagePlotsState {
  const { value, known, failed, retry } = useRereadChannel(stageplotsApi.get, STAGEPLOTS_CHANNEL, "stageplots", "the stage plots", STAGEPLOTS_REREAD);
  return { doc: value, loading: !known && value === null, error: failed, refresh: retry };
}
