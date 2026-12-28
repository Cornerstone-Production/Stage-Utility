// history-records.ts: one finished service, as each History store keeps it.
//
// Each builder gives a whole, valid record of the same service, a new object every
// call, and `over` replaces the fields the test is about. The types are the app's own,
// so a field added to one as required breaks compilation here, once.
//
// A test that asserts on a field sets that field itself, even where the value here
// matches: these values are only there to make the record whole. Nothing is worked out
// from `over` either: a record moved to another day is given its own times, and its own
// items or samples, where the code under test reads them.

import type { BaptismSession, ServiceAttendance, ServiceOccurrence, ServiceSplHistory, ServiceTimeline, ServiceTimelineItem, SplItemHistory } from "../../types/stage.js";

const occurrence = (): ServiceOccurrence => ({
  serviceKey: "st1:p1:t1",
  serviceTypeId: "st1",
  serviceTypeName: "Weekend",
  planId: "p1",
  planTitle: "Sunday",
  seriesTitle: "A Series",
  serviceDate: "2026-10-04",
  serviceTimeId: "t1",
  serviceTimeStartsAt: "2026-10-04T14:00:00.000Z",
  openingItemId: "i1",
  startedAt: "2026-10-04T14:00:00.000Z",
  endedAt: "2026-10-04T15:00:00.000Z",
});

/** One item of a timeline: a five-minute song that opened the service and ran to plan.
 *  `preService` is set, so the scheduled start is never asked: a test about whether an
 *  item counts passes `preService: undefined`. */
export function timelineItem(over: Partial<ServiceTimelineItem> = {}): ServiceTimelineItem {
  return {
    itemId: "i1",
    title: "Song",
    sequence: 0,
    plannedLengthSec: 300,
    startedAt: "2026-10-04T14:00:00.000Z",
    endedAt: "2026-10-04T14:05:00.000Z",
    actualDurationSec: 300,
    preService: false,
    ...over,
  };
}

/** The service's rundown as it ran. */
export function timelineRecord(over: Partial<ServiceTimeline> = {}): ServiceTimeline {
  return { ...occurrence(), pacingResetAt: null, items: [timelineItem()], ...over };
}

/** The service's people counts. `totalAttendance` is the raw count at the last sample,
 *  baseline included: a test that gives samples or a baseline gives it too, or an import
 *  can take the baseline for a wrong one (framesDisagree) and join the record unaligned. */
export function attendanceRecord(over: Partial<ServiceAttendance> = {}): ServiceAttendance {
  return {
    ...occurrence(),
    serviceStartedAt: "2026-10-04T14:00:00.000Z",
    samples: [
      { t: "2026-10-04T14:00:00.000Z", attendance: 0, occupancy: 40 },
      { t: "2026-10-04T14:30:00.000Z", attendance: 60, occupancy: 90 },
    ],
    attendanceBaseline: 100,
    totalAttendance: 160,
    peakAttendance: 60,
    peakOccupancy: 90,
    minOccupancy: 40,
    lastAttendance: 60,
    lastOccupancy: 90,
    ...over,
  };
}

/** The sound levels of that same song. */
export function splItem(over: Partial<SplItemHistory> = {}): SplItemHistory {
  return {
    itemId: "i1",
    title: "Song",
    sequence: 0,
    metrics: { "SPL A Slow": { max: 95, avg: null, leq: 92, count: 10 } },
    maxSpl: 95,
    leqSpl: 92,
    itemType: "song",
    sampleCount: 10,
    startedAt: "2026-10-04T14:00:00.000Z",
    endedAt: "2026-10-04T14:05:00.000Z",
    ...over,
  };
}

/** The service's sound levels. */
export function splRecord(over: Partial<ServiceSplHistory> = {}): ServiceSplHistory {
  return { ...occurrence(), meterId: "m1", metricKey: "SPL A Slow", items: [splItem()], ...over };
}

/** A finished baptism session in that service, with one person. */
export function baptismSession(over: Partial<BaptismSession> = {}): BaptismSession {
  return {
    id: "bap-1791123600000",
    startedAt: "2026-10-04T14:20:00.000Z",
    finishedAt: "2026-10-04T14:23:00.000Z",
    people: [{ testimonyMs: 120_000, baptizeMs: 60_000 }],
    title: "Sunday",
    serviceTypeId: "st1",
    planId: "p1",
    serviceKey: "st1:p1:t1",
    ...over,
  };
}

/** `record` without `fields`: a test about a record an older install kept takes off what
 *  that install did not store yet, so the code reading it finds the field absent. */
export function without<T extends object, K extends keyof T>(record: T, ...fields: K[]): Omit<T, K> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => !fields.includes(name as K))) as Omit<T, K>;
}

/** A record as an older install kept it, before the opening item and the pacing reset. */
export function older<T extends { openingItemId?: unknown; pacingResetAt?: unknown }>(record: T) {
  return without(record, "openingItemId", "pacingResetAt");
}

/** A timeline's item as an older install kept it, before items were marked pre-service. */
export function olderItem(over: Omit<Partial<ServiceTimelineItem>, "preService"> = {}) {
  return without(timelineItem(over), "preService");
}
