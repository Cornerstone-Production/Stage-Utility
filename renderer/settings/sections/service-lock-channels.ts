// service-lock-channels.ts — when the Advanced page re-reads the update lock.

import { serviceRunning } from "@main/services/live-service-gate";
import { isRecord } from "@main/types/is-record";

/** A recorder's record is open (still recording) when it exists and its
 *  `endedAt` has not been stamped — the same field name and meaning on
 *  ServiceSplHistory, ServiceAttendance and ServiceTimeline alike (all extend
 *  ServiceRecord in main/services/service-recorder.ts). */
function isRecordOpen(payload: unknown): boolean {
  return !!payload && typeof payload === "object" && (payload as { endedAt?: string | null }).endedAt == null;
}

/**
 * The one fact each lock-relevant channel carries that the server's lock
 * (serviceActivity() in main/services/service-activity.ts) actually
 * depends on — never the rest of the payload, which changes far more often
 * than the lock does.
 *
 * For pco:live that is serviceRunning, the gate the server's lock asks: an
 * item parked past SERVICE END unlocks the server, so passing it must re-read.
 * The page cannot see whether the server's reading is stale; a stale reading
 * changes no payload, so there is nothing here to re-read on.
 */
export const LOCK_CHANNELS: readonly (readonly [string, (payload: unknown) => boolean])[] = [
  ["pco:live", (p) => isRecord(p) && serviceRunning(p as unknown as PcoLiveDTO)],
  ["spl:history", isRecordOpen],
  ["attendance:history", isRecordOpen],
  ["service-timeline:history", isRecordOpen],
];
