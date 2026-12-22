// When the service proper began and ended: ONE answer shared by both charts, so a
// band on one and not the other never reads as a difference in the data (SPL
// recording starts at the first plan item, usually "Doors", so its own start put
// the window at the chart's edge and the hatch never drew).
//
// The timeline is the authority; the attendance record is the fallback, because
// a service whose timeline has not opened yet still has an attendance curve.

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

  // No end while an in-service item runs on an open timeline (the recorders close
  // and reopen records as live mode drops, so the running item is the answer). A
  // closed record is not live, whatever item it left open.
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

  // A backwards window (a mis-stamped record, a bad merge) would paint the whole
  // plot as "after the service": drop the end.
  if (startedAt && endedAt && Date.parse(endedAt) <= Date.parse(startedAt)) {
    return { startedAt, endedAt: null };
  }
  return { startedAt, endedAt };
}
