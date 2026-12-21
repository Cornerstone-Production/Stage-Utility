import { useCallback, useEffect, useMemo, useState } from "react";

import { invoke } from "../lib/api";
import { logReadFailure } from "../lib/client-log";
import { useStatusChannel } from "./use-status-channel";

/**
 * Live SenSource Vea people counts, pushed on the "people:count" channel.
 * Hydrates once on mount (the channel only broadcasts on poll) then stays live.
 * Shared by the custom-layout "People counter" object and its editor inspector.
 *
 * Ordering between the hydrate and the first push is useStatusChannel's job —
 * see the note there for the staleness this used to have.
 */
export function usePeopleCountState(enabled = true): PeopleCountDTO | null {
  const read = useCallback(() => invoke<PeopleCountDTO>("people:getCount"), []);
  return useStatusChannel<PeopleCountDTO>(read, "people:count", enabled).value;
}

/** Mean peak in-room across finished recorded services (the "average service"),
 *  from Attendance history. Fetched only when `enabled`; refreshes on mount.
 *  Returns null until loaded / when there are no completed services. */
export function useServiceAvgOccupancy(enabled: boolean): number | null {
  const [avg, setAvg] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    invoke<ServiceAttendanceSummary[]>("attendance:listSummaries")
      .then((list) => {
        if (cancelled) return;
        const finished = (list ?? []).filter((s) => s.endedAt != null && s.peakOccupancy > 0);
        if (!finished.length) return setAvg(null);
        const mean = finished.reduce((a, s) => a + s.peakOccupancy, 0) / finished.length;
        setAvg(Math.round(mean));
      })
      .catch((err: unknown) => {
        // Not a claim of "no services": the figure just stays blank. Say why on /log.
        if (!cancelled) logReadFailure("attendance", "the average service occupancy", err);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return avg;
}

const onRecordReadFailure = (err: unknown) => logReadFailure("attendance", "the in-progress service record", err);
const readCurrentRecord = () => invoke<ServiceAttendance | null>("attendance:getHistoryCurrent");

/** The in-progress attendance record: hydrates from `attendance:getHistoryCurrent`
 *  on mount, then stays live on the "attendance:history" channel (the recorder
 *  broadcasts the open record each tick). null when nothing has been recorded.
 *  The one hydrate behind the three per-service hooks below, through
 *  useStatusChannel so a late read can never overwrite a newer push. */
function useLiveServiceRecord(enabled: boolean): ServiceAttendance | null {
  return useStatusChannel<ServiceAttendance>(readCurrentRecord, "attendance:history", enabled, {
    onReadFailure: onRecordReadFailure,
  }).value;
}

/** Lowest in-room occupancy during the current (or most recent) live service —
 *  the service "floor". Returns null when nothing has been recorded yet. Fetched
 *  only when `enabled`. Note: 0 is a real value (the room emptied mid-service),
 *  so it's preserved — only null/undefined map to "no data". */
export function useLiveServiceLow(enabled: boolean): number | null {
  return useLiveServiceRecord(enabled)?.minOccupancy ?? null;
}

/** Per-service attendance for the current (or most-recent) live service — the count
 *  entered THIS service, baselined by the recorder so a second service in the same
 *  plan starts from 0 (vs. the day-total `attendance` metric). From the in-progress
 *  attendance record's per-service `lastAttendance`. null when nothing's recording. */
export function useLiveServiceAttendance(enabled: boolean): number | null {
  return useLiveServiceRecord(enabled)?.lastAttendance ?? null;
}

export type PeopleMetric =
  | "attendance"
  | "serviceAttendance"
  | "occupancy"
  | "peak"
  | "servicePeak"
  | "servicePeakAttendance"
  | "min"
  | "avg";

/** Resolve the value an object should show, by metric + optional zone. Returns
 *  null when there's no data (so the renderer can show a placeholder).
 *  peak/min/avg are today's building-wide values (from the space endpoint) and
 *  have no per-zone series, so a zone-scoped peak/min/avg resolves to null. */
export function resolvePeopleValue(
  people: PeopleCountDTO | null,
  metric: PeopleMetric,
  zoneId: string | null | undefined,
): number | null {
  if (!people) return null;
  // Per-service attendance isn't a live building-count field — it comes from the
  // in-progress record (ctx.serviceAttendance) and is special-cased at the call site.
  // These three come from the in-progress attendance RECORD, not the live
  // building counts, and are special-cased at the call site.
  if (metric === "serviceAttendance" || metric === "servicePeak" || metric === "servicePeakAttendance") {
    return null;
  }
  if (zoneId) {
    if (metric === "attendance" || metric === "occupancy") {
      const z = people.zones.find((zone) => zone.id === zoneId);
      return z ? z[metric] : null;
    }
    return null;
  }
  return people.total[metric] ?? null;
}

/**
 * This service's peaks, from the in-progress attendance record.
 *
 * The building's `peak` is TODAY's maximum, so a second event on the same day
 * inherits the morning's number — an Events night showing the weekend's 1,249.
 * The record is scoped to one service occurrence, so these reset with it.
 */
export function useLiveServicePeaks(
  enabled: boolean,
): { occupancy: number | null; attendance: number | null } {
  const rec = useLiveServiceRecord(enabled);
  const occupancy = rec?.peakOccupancy ?? null;
  const attendance = rec?.peakAttendance ?? null;
  return useMemo(() => ({ occupancy, attendance }), [occupancy, attendance]);
}
