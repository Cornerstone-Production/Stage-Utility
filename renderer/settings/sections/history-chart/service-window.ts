// When the service proper began and ended: ONE answer shared by both charts. They had two:
// attendance used its own `serviceStartedAt` and sound passed the SPL recording's start, but SPL
// recording starts at the first plan item, usually "Doors", so the window began where the chart
// began and the hatch never drew. The two charts sit one above the other on one x scale; a band
// on one and not the other reads as a difference in the data.
//
// The timeline is the authority: the service proper starts at the first item that is not
// pre-service, which is what the operator marked. The attendance record's `serviceStartedAt` is
// the fallback, because a service whose timeline has not opened yet still has an attendance curve.

/** Both records, narrowed so a caller with only one need not invent the other. */
export interface ServiceWindowSources {
  timeline?: { endedAt?: string | null; items?: { startedAt: string; endedAt: string | null; preService?: boolean }[] } | null;
  attendance?: { serviceStartedAt?: string | null; endedAt?: string | null } | null;
}

export interface ServiceWindow {
  startedAt: string | null;
  endedAt: string | null;
}

/** The band between the arrival ramp and the taper. A null end is "not known", never "no ramp". */
export function serviceWindowOf({ timeline, attendance }: ServiceWindowSources): ServiceWindow {
  const items = timeline?.items ?? [];
  const firstInService = items.find((it) => !it.preService && it.startedAt);
  const startedAt = firstInService?.startedAt ?? attendance?.serviceStartedAt ?? null;

  // No end while an in-service item runs on an open timeline, whatever the attendance record
  // says: the recorders close their records the moment live mode drops and reopen them on the
  // next item, and a page can hold one record's close frame after another's reopen, so the running
  // item is the answer. (Taking the last ENDED item hatched the live item, the message
  // mid-service, as "after the service".) A closed record is not live, whatever item it left
  // open: its last ended item still marks the taper.
  const running = !timeline?.endedAt && items.some((it) => !it.preService && it.startedAt && !it.endedAt);
  if (running) return { startedAt, endedAt: null };

  // The END is the attendance record's (the taper boundary the recorder wrote),
  // else the last item to have ended, by INSTANT not string: an operator-edited
  // time may carry an offset or no milliseconds.
  const lastEnded = items.reduce<string | null>(
    (best, it) => (it.endedAt && (!best || Date.parse(it.endedAt) > Date.parse(best)) ? it.endedAt : best),
    null,
  );
  const endedAt = attendance?.endedAt ?? lastEnded ?? null;

  // A window that runs backwards is not a window. It happens when a timeline's only in-service
  // item starts after the attendance record has closed (a mis-stamped record, or a merge that
  // went wrong); drawing it paints the whole plot as "after the service". Drop the end.
  if (startedAt && endedAt && Date.parse(endedAt) <= Date.parse(startedAt)) {
    return { startedAt, endedAt: null };
  }
  return { startedAt, endedAt };
}
