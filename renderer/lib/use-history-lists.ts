// use-history-lists.ts — History's three lists, read once and kept current by
// the live pushes.
//
// History and Home's headline cards both draw from the same three reads — the
// timeline records, the attendance summaries and the SPL summary — and keep them
// current from the same channels. Each page had its own copy of
// the reads and the upserts, and the copies had already drifted (one took a
// null answer as an empty list, the other installed the null).
//
// Both copies also lost a push that raced a read. A timeline push that landed
// before the first answer was dropped outright (`if (!prev) return prev`), and
// any push that landed while a read was in flight was overwritten by that
// read's older answer. Here a push received while a read is in flight is kept
// aside and laid over the answer when it comes, so the newer record wins.
//
// A record deleted from its store arrives on its list's removal channel (see
// ATTENDANCE_REMOVED_CHANNEL) and is kept aside the same way: the last word per
// key, a record or its removal, is what the answer gets.
//
// The connect-time snapshot carries the record being made now, not a record
// finished, edited or deleted while the stream was down, so the lists are read
// again when the stream returns (useStreamReturn).
//
// The open service's own records are kept the same way (useLiveList, from
// service-history-section.tsx), each a list of the one record.

import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

import {
  ATTENDANCE_REMOVED_CHANNEL,
  TIMELINE_REMOVED_CHANNEL,
  type HistoryRecordRemoved,
  type ServiceAttendance,
  type ServiceAttendanceSummary,
  type ServiceSplHistory,
  type ServiceTimeline,
  type SplServiceSummary,
} from "@main/types/history";
import { splSummaryOf } from "@main/services/spl-leq";

import { getStreamStatus, invoke, onNotification, onStreamStatusChange } from "./api";
import { logReadFailure } from "./client-log";
import { useFailedReads } from "./use-failed-reads";
import { useLatestRef } from "./use-latest-ref";
import { readInTurn, useStreamReturn } from "./use-stream-return";

export type HistoryList = "timeline" | "attendance" | "spl";

/** The list a page draws before a read answers. One shared instance, so a
 *  consumer keyed on the list's identity (useResyncOn, useMemo) does not see a
 *  new one every render. */
const NOTHING_YET: never[] = [];

/** Insert `rec`, or replace the entry with its serviceKey in place. A record the
 *  list has not seen goes first: it is the newest recording. */
export function upsertByServiceKey<T extends { serviceKey: string }>(prev: readonly T[], rec: T): T[] {
  const i = prev.findIndex((r) => r.serviceKey === rec.serviceKey);
  if (i === -1) return [rec, ...prev];
  const next = prev.slice();
  next[i] = rec;
  return next;
}

/** What a page already holds from its last visit, drawn while the reads run.
 *  A list left out (or null) has not been read yet. */
export interface HistoryListsSeed {
  timeline?: ServiceTimeline[] | null;
  attendance?: ServiceAttendanceSummary[] | null;
  spl?: SplServiceSummary[] | null;
}

export interface HistoryLists {
  /** The timeline records; null until the first read answers. */
  list: ServiceTimeline[] | null;
  setList: Dispatch<SetStateAction<ServiceTimeline[] | null>>;
  /** The attendance summaries; empty until read. */
  attList: ServiceAttendanceSummary[];
  setAttList: (update: (prev: ServiceAttendanceSummary[]) => ServiceAttendanceSummary[]) => void;
  /** The SPL summary; empty until read, and never read unless asked for. */
  splList: SplServiceSummary[];
  /** Whether each list has come back at all, well or not: an empty list cannot
   *  tell "none recorded" from "not read yet". */
  attSettled: boolean;
  splSettled: boolean;
  /** Which reads FAILED, as opposed to came back empty. Logged on `[history]`. */
  failed: ReadonlySet<HistoryList>;
  /** Read the timeline records again. A failure empties the list, as the first
   *  read's does. */
  reload: () => void;
}

const REMOVED = Symbol("removed");
/** What a push says about a key: this record, or gone. */
type Pushed<T> = T | typeof REMOVED;

/** Lay one push over a list: the record upserted, or the key's row dropped. */
function applyPush<T extends { serviceKey: string }>(prev: readonly T[], key: string, rec: Pushed<T>): T[] {
  return rec === REMOVED ? prev.filter((r) => r.serviceKey !== key) : upsertByServiceKey(prev, rec);
}

/** One of the lists, and what the reads behind it need. */
export interface LiveList<T extends { serviceKey: string }> {
  value: T[] | null;
  set: Dispatch<SetStateAction<T[] | null>>;
  /** Start a read: pushes from now until a read is answered are kept for it. */
  begin: () => number;
  /** Install a read's answer (null, for a failure, empties the list), with
   *  every push kept since the first unanswered `begin` laid over it, and hand back
   *  the list as installed. Null, and nothing installed, for a read a newer one
   *  superseded or that outlived the page. */
  answer: (read: number, rows: T[] | null) => T[] | null;
  /** `begin`, for the read the stream's return sends. */
  beginAfterReturn: () => number;
  /** That read failed: the rows on screen stay. False when there are none to keep,
   *  or a newer read superseded it. */
  keepRows: (read: number) => boolean;
}

/** Where a list's pushes come from. */
interface LiveChannels<T> {
  upsert: string;
  removed: string;
  /** The list's row for a pushed record, where the two differ. */
  rowOf?: (pushed: never) => T;
  /** Pass over the frame kept from before this list was mounted: no removal clears
   *  this channel's (REMOVAL_CHANNELS), so it can be a deleted service's. */
  skipReplay?: true;
}

/** A list read once, then kept current by the live pushes on its channel and
 *  its removal channel. */
export function useLiveList<T extends { serviceKey: string }>(
  channels: LiveChannels<T> | null,
  seed: T[] | null | undefined,
): LiveList<T> {
  const [value, set] = useState<T[] | null>(() => seed ?? null);
  const reads = useRef(0);
  /** The pushes kept for the reads still out, newest per key; null while no
   *  read is out. A second read sent before the first answered keeps what the
   *  first had kept: a push that arrived before any list was drawn exists
   *  nowhere else. */
  const pushed = useRef<Map<string, Pushed<T>> | null>(null);

  /** The pushes heard since the stream last dropped (or since the page opened with it
   *  down), newest per key; null once a read has taken them. The snapshot sent on
   *  connect can be newer than the lists' stores, which a live record is saved to every
   *  few seconds, so these are laid over the read that follows the return, and nothing
   *  heard before the drop is. */
  const sinceDrop = useRef<Map<string, Pushed<T>> | null>(null);
  useEffect(() => {
    if (!channels) return;
    if (!getStreamStatus().up) sinceDrop.current = new Map();
    return onStreamStatusChange(() => {
      if (!getStreamStatus().up) sinceDrop.current = new Map();
    });
  }, [channels]);

  // A read still out when the page goes is not answered into it.
  useEffect(() => () => { reads.current += 1; }, []);

  // `channels` is a module constant (or null), so this subscribes once.
  useEffect(() => {
    if (!channels) return;
    const take = (key: string, rec: Pushed<T>, replayed: boolean) => {
      pushed.current?.set(key, rec); // the last word per key: a record, or its removal
      if (!replayed) sinceDrop.current?.set(key, rec); // a replay can be from before the drop
      set((prev) => (prev ? applyPush(prev, key, rec) : prev));
    };
    const offUpsert = onNotification(channels.upsert, (p, replayed) => {
      if (!p || (replayed && channels.skipReplay)) return;
      const rec = channels.rowOf ? channels.rowOf(p as never) : (p as T);
      take(rec.serviceKey, rec, replayed);
    });
    const offRemoved = onNotification(channels.removed, (p, replayed) => {
      // Checked, not trusted: a key that is not a string would drop nothing and
      // keep a tombstone no answer can match.
      const key = (p as HistoryRecordRemoved | null)?.serviceKey;
      if (typeof key === "string") take(key, REMOVED, replayed);
    });
    return () => {
      offUpsert();
      offRemoved();
    };
  }, [channels]);

  const begin = useCallback(() => {
    pushed.current ??= new Map();
    reads.current += 1;
    return reads.current;
  }, []);
  const answer = useCallback((read: number, rows: T[] | null) => {
    if (read !== reads.current) return null;
    const late = [...(pushed.current?.entries() ?? [])];
    pushed.current = null;
    const next = late.reduce<T[]>((acc, [key, rec]) => applyPush(acc, key, rec), rows ?? []);
    set(next);
    return next;
  }, []);
  const beginAfterReturn = useCallback(() => {
    // Mounted since the return: what its own first read has kept was heard since then too.
    pushed.current = sinceDrop.current ?? pushed.current ?? new Map();
    sinceDrop.current = null;
    reads.current += 1;
    return reads.current;
  }, []);
  const drawn = useLatestRef(value);
  const keepRows = useCallback(
    (read: number) => {
      if (read !== reads.current || drawn.current === null) return false;
      pushed.current = null;
      return true;
    },
    [drawn],
  );
  return { value, set, begin, answer, beginAfterReturn, keepRows };
}

export const TIMELINE_CHANNELS: LiveChannels<ServiceTimeline> = { upsert: "service-timeline:history", removed: TIMELINE_REMOVED_CHANNEL };
/** Pushed whole, so one channel serves the list's summaries and the open service's record. */
export const ATTENDANCE_CHANNELS: LiveChannels<ServiceAttendance> = { upsert: "attendance:history", removed: ATTENDANCE_REMOVED_CHANNEL };
/** The sound has no removal channel of its own: a delete or a merge takes the timeline too. */
export const SPL_CHANNELS: LiveChannels<ServiceSplHistory> = { upsert: "spl:history", removed: TIMELINE_REMOVED_CHANNEL, skipReplay: true };
const SPL_SUMMARY_CHANNELS: LiveChannels<SplServiceSummary> = { ...SPL_CHANNELS, rowOf: splSummaryOf };

/**
 * History's lists. `spl` gates the SPL summary read: Home reads it only while a
 * card is drawing the sound line, and nobody who leaves that off should pay for
 * it. Turning it on later reads it then.
 */
export function useHistoryLists(opts: { spl: boolean; seed?: HistoryListsSeed }): HistoryLists {
  const { spl: wantSpl, seed } = opts;
  const timeline = useLiveList<ServiceTimeline>(TIMELINE_CHANNELS, seed?.timeline);
  const attendance = useLiveList<ServiceAttendanceSummary>(ATTENDANCE_CHANNELS, seed?.attendance);
  const splSummary = useLiveList<SplServiceSummary>(wantSpl ? SPL_SUMMARY_CHANNELS : null, seed?.spl);
  const { failed, fail, clear } = useFailedReads<HistoryList>("history");

  const { begin: beginTl, answer: answerTl } = timeline;
  const reload = useCallback(() => {
    const read = beginTl();
    invoke<ServiceTimeline[]>("serviceTimeline:list")
      .then((l) => {
        if (answerTl(read, l)) clear("timeline");
      })
      .catch((err: unknown) => {
        if (answerTl(read, null)) fail("timeline", "the service timings", err);
      });
  }, [beginTl, answerTl, fail, clear]);

  const { begin: beginAtt, answer: answerAtt } = attendance;
  useEffect(() => {
    reload();
    const read = beginAtt();
    invoke<ServiceAttendanceSummary[]>("attendance:listSummaries")
      .then((a) => {
        if (answerAtt(read, a)) clear("attendance");
      })
      .catch((err: unknown) => {
        if (answerAtt(read, null)) fail("attendance", "the attendance history", err);
      });
  }, [reload, beginAtt, answerAtt, fail, clear]);

  const readAgain = <T extends { serviceKey: string }>(
    live: LiveList<T>,
    which: HistoryList,
    channel: "serviceTimeline:list" | "attendance:listSummaries" | "spl:getSummary",
    what: string,
  ) => {
    const read = live.beginAfterReturn();
    readInTurn(channel, () => invoke<T[]>(channel))
      .then((rows) => {
        if (live.answer(read, rows)) clear(which);
      })
      .catch((err: unknown) => {
        // Rows already drawn stay, as they do when a push is missed: only /log says it.
        if (live.keepRows(read)) logReadFailure("history", what, err);
        else if (live.answer(read, null)) fail(which, what, err);
      });
  };
  const anyFailed = useLatestRef(failed.has("timeline") || failed.has("attendance") || (wantSpl && failed.has("spl")));
  useStreamReturn(true, anyFailed, () => {
    readAgain(timeline, "timeline", "serviceTimeline:list", "the service timings");
    readAgain(attendance, "attendance", "attendance:listSummaries", "the attendance history");
    if (wantSpl) readAgain(splSummary, "spl", "spl:getSummary", "the sound summary");
  });

  const { begin: beginSpl, answer: answerSpl } = splSummary;
  useEffect(() => {
    if (!wantSpl) return;
    const read = beginSpl();
    invoke<SplServiceSummary[]>("spl:getSummary")
      .then((r) => {
        if (answerSpl(read, r)) clear("spl");
      })
      .catch((err: unknown) => {
        if (answerSpl(read, null)) fail("spl", "the sound summary", err);
      });
  }, [wantSpl, beginSpl, answerSpl, fail, clear]);

  const setAtt = attendance.set;
  const setAttList = useCallback(
    (update: (prev: ServiceAttendanceSummary[]) => ServiceAttendanceSummary[]) => setAtt((prev) => update(prev ?? [])),
    [setAtt],
  );

  return {
    list: timeline.value,
    setList: timeline.set,
    attList: attendance.value ?? NOTHING_YET,
    setAttList,
    splList: splSummary.value ?? NOTHING_YET,
    attSettled: attendance.value != null,
    splSettled: splSummary.value != null,
    failed,
    reload,
  };
}
