// use-record-live.ts — is this record the one a recorder is writing now?
//
// A record with no `endedAt` is not necessarily live. The server closes a record a
// crash left open when it starts (reconcile-records.ts), but not one whose close
// it could not save, which waits for the next start, and an archive import writes
// a record that arrives open as it is. Until then History holds an open record no
// recorder is writing. Drawn as live, its chart ran its axis to the clock: weeks of
// it, for a service that lasted an hour.
//
// Live is decided by identity, never by how old the record looks: a record is
// live while it is the open record its recorder is writing. That starts from the
// recorder's own read (its current record: open, or the last one it closed, or
// none), and follows the recorder's channel after. The channel alone cannot
// start it: the hello burst sends the recorder's last record, closed, and a
// History edit broadcasts a closed past record on the same channel, and the two
// look the same. Until either has answered, an open record is taken as live, as
// it always was, so a live chart does not draw as finished for a moment.

import { useEffect, useState } from "react";

import { invoke, onNotification } from "../lib/api";
import { logFailure } from "../lib/report-failure";
import { useResyncOn } from "../lib/use-resync-on";

/** The channels a recorder broadcasts the record it is writing on, and the read
 *  of the record it holds now. */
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

/** The recorder's own record, as its read answers: the open one's key, else null. */
export function openKeyOf(current: unknown): string | null {
  const rec = current as Partial<RecordLike> | null | undefined;
  return rec != null && typeof rec.serviceKey === "string" && rec.endedAt == null ? rec.serviceKey : null;
}

export function useRecordLive(channel: RecorderChannel, record: RecordLike): boolean {
  const [openKey, setOpenKey] = useState<string | null | undefined>(undefined);
  // A closed record is never live, so only an open one asks.
  const open = record.endedAt == null;
  // What an earlier subscription learned is not kept once it has stopped listening.
  useResyncOn([channel, open], () => setOpenKey(undefined));
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // Subscribed before the read is sent, so a push that answers more recently
    // than the read is kept: the read fills only an answer nothing has given yet.
    const off = onNotification(channel, (p) => setOpenKey((prev) => nextOpenKey(prev, p)));
    // Written as a ternary of literals so the channel scan can read what is sent.
    invoke<unknown>(channel === "spl:history" ? "spl:getHistoryCurrent" : "attendance:getHistoryCurrent")
      .then((current) => {
        if (!cancelled) setOpenKey((prev) => (prev === undefined ? openKeyOf(current) : prev));
      })
      .catch((err: unknown) => {
        // Left unknown: an open record is drawn live, as before this check.
        if (!cancelled) logFailure("history", "read which record is being recorded", err, channel);
      });
    return () => {
      cancelled = true;
      off();
    };
  }, [channel, open]);
  return isRecordLive(record, openKey);
}
