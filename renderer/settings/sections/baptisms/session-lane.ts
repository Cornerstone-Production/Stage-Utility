// The arithmetic behind the Session chart: a service's timer spans and plan items
// as the two lanes it draws, and the gaps between them. Pure, so the parts with a
// wrong answer are tested as arithmetic, not through a render jsdom cannot lay out.

import type { BaptismSpan } from "@main/services/archive/baptism-lane";

import { fmtClock } from "../../../main/use-baptism-state";
import { formatClock } from "../../../lib/clock-format";
import type { LaneItem, StatFigure } from "../history-chart";

/** A timer span as a LaneItem, so it can go straight to laneSegments/laneLabel.
 *  `kind` and `person` ride along for the renderer and hover figures. */
export interface TimerLaneItem extends LaneItem {
  kind: BaptismSpan["kind"];
  person: number;
}

/**
 * Every span as a LaneItem, in recorded order. `sequence` is `person - 1` on
 * purpose, so laneLabel's fallback number reads "Person N"'s N.
 */
export function timerLaneItems(spans: readonly BaptismSpan[]): TimerLaneItem[] {
  return spans.map((s) => ({
    itemId: `${s.kind}-${s.person}-${s.startedAt}`,
    title: `Person ${s.person}`,
    sequence: s.person - 1,
    startedAt: s.startedAt,
    endedAt: s.endedAt,
    preService: false,
    plannedSec: null,
    actualSec: null,
    kind: s.kind,
    person: s.person,
  }));
}

/**
 * Plan items as LaneItems, dropping any with no `startedAt`. `preService` is always
 * false: laneSegments stacks "pre" and "service" independently, which is wrong for
 * this chart's one plan lane.
 */
export function planLaneItems(items: readonly ServiceTimelineItem[]): LaneItem[] {
  return items
    .filter((it) => it.startedAt)
    .map((it) => ({
      itemId: it.itemId,
      title: it.title,
      sequence: it.sequence,
      startedAt: it.startedAt,
      endedAt: it.endedAt,
      preService: false,
      plannedSec: it.plannedLengthSec,
      actualSec: it.actualDurationSec,
    }));
}

/**
 * The stretches no span covers: every gap between one span's end and the next
 * span's start, plus, when the LAST span is closed, the stretch to `windowEndIso`
 * (the caller passes now while live, so an armed wait with no baptism span yet still
 * grows as a gap; the session's own end otherwise, never now). A POSITIVE-width test,
 * so touching spans make no gap. A running span (only ever the last) never starts one:
 * nothing follows it until it closes.
 */
export function gapSpans(
  spans: readonly BaptismSpan[],
  windowEndIso: string,
): { startedAt: string; endedAt: string }[] {
  if (!spans.length) return [];
  const gaps: { startedAt: string; endedAt: string }[] = [];
  for (let i = 1; i < spans.length; i++) {
    const prevEnd = spans[i - 1]!.endedAt;
    if (prevEnd === null) continue; // only the LAST span may still be open
    const nextStart = spans[i]!.startedAt;
    if (Date.parse(nextStart) > Date.parse(prevEnd)) gaps.push({ startedAt: prevEnd, endedAt: nextStart });
  }
  const last = spans[spans.length - 1]!;
  if (last.endedAt !== null) {
    const windowEndMs = Date.parse(windowEndIso);
    if (Number.isFinite(windowEndMs) && windowEndMs > Date.parse(last.endedAt)) {
      gaps.push({ startedAt: last.endedAt, endedAt: windowEndIso });
    }
  }
  return gaps;
}

/**
 * The chart's x domain: this session's own start to its finish, never derived from
 * spans or plan items: widening to whatever any of them covered drew a session that ran
 * about 25m to 47m as a 0m-85m axis, the sermon and closing one wide "not counted"
 * block. LIVE, the domain reaches at least `nowMs` (an armed session with no span yet
 * still needs an axis); NOT live, it stops at `finishedAt`, so a session left running
 * across a crash is not drawn as still happening later. Null when there is no readable
 * `sessionStartedAt`.
 */
export function sessionWindow(
  sessionStartedAt: string | null,
  finishedAt: string | null,
  opts: { live: boolean; nowMs: number },
): { startMs: number; endMs: number } | null {
  const startMs = sessionStartedAt ? Date.parse(sessionStartedAt) : NaN;
  if (!Number.isFinite(startMs)) return null;
  if (opts.live) return { startMs, endMs: Math.max(startMs + 1, opts.nowMs) };
  const finishMs = finishedAt ? Date.parse(finishedAt) : NaN;
  // Not live with no readable finish draws as one instant, never reaching for "now".
  return { startMs, endMs: Math.max(startMs + 1, Number.isFinite(finishMs) ? finishMs : startMs) };
}

/**
 * `items` clipped to `[startMs, endMs]`, anything wholly outside dropped, so the
 * guarantee is this file's own rather than a side effect of laneSegments. A boundary
 * touch is kept, matching laneSegments' inclusive `e >= domainStartMs && s <= domainEndMs`;
 * an unparseable item is left alone (laneSegments skips it) rather than discarding a plan
 * item that happened.
 */
export function clipToSession(items: readonly LaneItem[], startMs: number, endMs: number): LaneItem[] {
  const out: LaneItem[] = [];
  for (const it of items) {
    const s = Date.parse(it.startedAt);
    const e = it.endedAt === null ? endMs : Date.parse(it.endedAt);
    if (!Number.isFinite(s) || !Number.isFinite(e)) {
      out.push(it);
      continue;
    }
    if (e < startMs || s > endMs) continue; // no overlap with the session at all
    out.push({
      ...it,
      startedAt: new Date(Math.max(s, startMs)).toISOString(),
      endedAt: new Date(Math.min(e, endMs)).toISOString(),
    });
  }
  return out;
}

/**
 * Only the spans that belong to THIS session: GET /api/baptism/lane returns the
 * whole service's spans. Selected by START inside the window, since spans carry no
 * session id and sessions never overlap.
 */
export function sessionSpans(
  spans: readonly BaptismSpan[],
  startMs: number,
  endMs: number,
): BaptismSpan[] {
  return spans.filter((s) => {
    const at = Date.parse(s.startedAt);
    return Number.isFinite(at) && at >= startMs && at <= endMs;
  });
}

/**
 * Step ladder in minutes for a session past an hour (10m, 15m, 30m, 1h, 2h, 6h, 12h,
 * 1d): `longSessionStepMs` takes the finest rung with at most 12 ticks. A timer left
 * running (an unfinished Saturday rehearsal) resumes live after a restart, so its window
 * has no ceiling: a flat 10-minute step drew 145 ticks a day in and 1009 a week in, each
 * measured with a canvas measureText every second while live.
 */
const LONG_SESSION_STEP_LADDER_MIN = [10, 15, 30, 60, 120, 360, 720, 1440];

/** Beyond the ladder, the day step keeps doubling rather than the tick count growing. */
function longSessionStepMs(spanMs: number): number {
  for (const minutes of LONG_SESSION_STEP_LADDER_MIN) {
    const stepMs = minutes * 60_000;
    if (Math.floor(spanMs / stepMs) <= 11) return stepMs;
  }
  let stepMs = LONG_SESSION_STEP_LADDER_MIN[LONG_SESSION_STEP_LADDER_MIN.length - 1]! * 60_000;
  while (Math.floor(spanMs / stepMs) > 11) stepMs *= 2;
  return stepMs;
}

/**
 * Elapsed-minute tick offsets from the session's start: 1 minute step to 8
 * minutes, 2 to 20, 5 to 60, then the ladder. Local, not history-chart's
 * `timeTicks`, whose 10-minute floor draws no axis for a session under ten
 * minutes. Returns absolute ms timestamps.
 */
export function sessionAxisTicks(domainStartMs: number, domainEndMs: number): number[] {
  if (!Number.isFinite(domainStartMs) || !Number.isFinite(domainEndMs) || domainEndMs <= domainStartMs) return [];
  const spanMs = domainEndMs - domainStartMs;
  const stepMs =
    spanMs <= 8 * 60_000
      ? 60_000
      : spanMs <= 20 * 60_000
        ? 2 * 60_000
        : spanMs <= 60 * 60_000
          ? 5 * 60_000
          : longSessionStepMs(spanMs);
  const out: number[] = [];
  for (let t = domainStartMs; t <= domainEndMs; t += stepMs) out.push(t);
  return out;
}

/** "0m", "1m", ...: minutes elapsed since the session's start, never a clock time: this
 *  axis answers "how long has it run", unlike History's clock-anchored charts. */
export function sessionAxisLabel(t: number, domainStartMs: number): string {
  return `${Math.round((t - domainStartMs) / 60_000)}m`;
}

/**
 * What the stat strip says while a timer segment is hovered. `windowEndMs` is the
 * boundary the segment was drawn to (the live edge for a running span, the window's end
 * for one a past service left open), so the duration matches the drawn length; never
 * `Date.now()`, which a mid-render caller could disagree with. Seconds are shown because
 * a segment is often under a minute, and Started and Ended could otherwise read
 * identically ("4:51" and "4:51") beside a duration of "0:03".
 */
export function timerHoverFigures(item: TimerLaneItem, windowEndMs: number): StatFigure[] {
  const start = Date.parse(item.startedAt);
  const end = item.endedAt === null ? windowEndMs : Date.parse(item.endedAt);
  const durMs = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
  const isTestimony = item.kind === "testimony";
  return [
    { key: "hoverPerson", label: "Hovering", value: `Person ${item.person}` },
    {
      key: "hoverPhase",
      label: isTestimony ? "Testimony" : "Baptism",
      value: fmtClock(durMs),
      color: isTestimony ? "var(--color-accent)" : "var(--color-live-11)",
    },
    { key: "hoverStart", label: "Started", value: formatClock(item.startedAt, { seconds: true }) },
    {
      key: "hoverEnd",
      label: item.endedAt === null ? "Still running" : "Ended",
      value: item.endedAt === null ? "—" : formatClock(item.endedAt, { seconds: true }),
    },
  ];
}
