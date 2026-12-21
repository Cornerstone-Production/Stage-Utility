// use-record-live.ts — is this record the one a recorder is writing now?
//
// A record with no `endedAt` is not necessarily live. The server closes a record a
// crash left open when it next starts (reconcile-records.ts), but until then, or
// when one arrives open by an archive import, History holds an open record no
// recorder is writing. Drawn as live, its chart ran its axis to the clock: weeks of
// it, for a service that lasted an hour.
//
// Live is decided by identity, never by how old the record looks: the recorder
// broadcasts the record it is writing on its own channel, so a record is live
// while that channel's open record is this one. Until the channel has said
// anything, an open record is taken as live, as it always was, so a live chart
// does not draw as finished for the moment before the first push lands.

import { useEffect, useState } from "react";

import { onNotification } from "../lib/api";

/** The channels a recorder broadcasts the record it is writing on. */
export type RecorderChannel = "attendance:history" | "spl:history";

interface RecordLike {
  serviceKey: string;
  endedAt: string | null;
}

/**
 * The next answer to "which record is the recorder writing", given a push.
 *
 * An open record is the recorder's. A closed one ends the recorder's record only
 * when it is that record: History broadcasts an edited past record on the same
 * channel, and that says nothing about the one being written. A push of nothing
 * means nothing is being written.
 */
export function nextOpenKey(prev: string | null | undefined, payload: unknown): string | null | undefined {
  if (payload == null) return null;
  if (typeof payload !== "object") return prev;
  const rec = payload as Partial<RecordLike>;
  if (typeof rec.serviceKey !== "string") return prev;
  if (rec.endedAt == null) return rec.serviceKey;
  return rec.serviceKey === prev ? null : prev;
}

/** Whether `record` is live: open, and the one the recorder on `channel` is writing
 *  (or open while the channel has not said yet). */
export function isRecordLive(record: RecordLike, openKey: string | null | undefined): boolean {
  return record.endedAt == null && (openKey === undefined || openKey === record.serviceKey);
}

export function useRecordLive(channel: RecorderChannel, record: RecordLike): boolean {
  const [openKey, setOpenKey] = useState<string | null | undefined>(undefined);
  useEffect(() => onNotification(channel, (p) => setOpenKey((prev) => nextOpenKey(prev, p))), [channel]);
  return isRecordLive(record, openKey);
}
