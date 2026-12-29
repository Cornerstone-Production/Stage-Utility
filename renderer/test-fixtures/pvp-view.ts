import { PVP_OFFLINE, type PvpStatusDTO } from "@main/types/pvp";
import { PVP_STALE_MS, PvpClipClock, type PvpStale, type PvpView } from "../main/pvp-clip-clock";

/**
 * What a PVP widget is handed the instant `status` arrives, each clip's time as it was
 * read. With `stale`, what it is handed once updates have stopped for that reason.
 */
export function pvpView(status: PvpStatusDTO, stale?: PvpStale): PvpView {
  const clock = new PvpClipClock(1000);
  clock.noteStatus(status, 0);
  if (stale === "pvp") clock.noteStatus(PVP_OFFLINE, 0);
  return clock.view(stale === "server" ? PVP_STALE_MS : 0)!;
}
