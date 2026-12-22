// The arithmetic behind the Baptisms Trends card, with no React or DOM, like
// history-trends/trends.ts. By the time a BaptismTrendPoint arrives it is one point
// per SERVICE (trends-card.tsx groups sessions by `serviceKey`), so there is no
// day-grouping. TREND_WINDOW and MIN_PRIOR_DAYS carry over UNCHANGED:
// the last eight services against the eight before, and fewer than three
// prior services means no change figure rather than a misleading one.
//
// COMPARABLE_ABOVE does NOT carry over. It is typed Record<TrendMeasure,
// number>, and TrendMeasure is "attendance" | "sound" — neither is a baptism.
// Widening that union for one more caller would make a future attendance/sound
// change think about baptisms too. It also does not fit here: three of these
// four tiles compare an ABSOLUTE clock delta ("+4s"), which never divides and
// so has no zero-basis floor to set; only the count tile divides, and
// pctChange (reused from trends-card.tsx) already refuses to divide by a basis
// at or below zero on its own.

import { MIN_PRIOR_DAYS, TREND_WINDOW, mean } from "../history-trends/trends";

export { MIN_PRIOR_DAYS, TREND_WINDOW };

/** One finished baptism session, reduced to what a trend tile is drawn from. */
export interface BaptismTrendPoint {
  /** Epoch ms the session started; for sorting oldest-first. */
  t: number;
  /** People actually baptized, never people.length (see baptismStats). */
  baptized: number;
  avgTestimonySec: number;
  avgBaptismSec: number;
  /** finishedAt - startedAt, wall clock: includes the walk to the water and every gap,
   *  so it differs from the summed testimony+baptism total the People and Past sessions
   *  cards show; this is what a planner budgets. */
  wholeSegmentSec: number;
}

/** One tile's derived numbers. */
export interface BaptismTrendTile {
  /** Up to TREND_WINDOW values, oldest first. */
  recent: number[];
  /** The mean of `recent`; null with no sessions. */
  latest: number | null;
  /** The mean of the sessions before `recent`; null below MIN_PRIOR_DAYS of them. */
  prior: number | null;
  /** How many prior sessions actually fed `prior`. Zero when `prior` is null. */
  priorCount: number;
}

function tile(values: number[], window: number): BaptismTrendTile {
  const recent = values.slice(-window);
  const before = values.slice(0, Math.max(0, values.length - window)).slice(-window);
  const comparable = before.length >= MIN_PRIOR_DAYS;
  return {
    recent,
    latest: recent.length ? mean(recent) : null,
    prior: comparable ? mean(before) : null,
    priorCount: comparable ? before.length : 0,
  };
}

export interface BaptismTrends {
  baptized: BaptismTrendTile;
  avgTestimonySec: BaptismTrendTile;
  avgBaptismSec: BaptismTrendTile;
  wholeSegmentSec: BaptismTrendTile;
}

/**
 * The four tiles: the last `window` sessions against the `window` before. `points` is
 * sorted oldest-first here, once, not trusted from the caller: listSessions() is
 * newest-first, and a caller that forgot to reverse it would silently compare the wrong
 * two halves.
 */
export function baptismTrends(points: readonly BaptismTrendPoint[], window: number = TREND_WINDOW): BaptismTrends {
  const sorted = points.slice().sort((a, b) => a.t - b.t);
  return {
    baptized: tile(sorted.map((p) => p.baptized), window),
    avgTestimonySec: tile(sorted.map((p) => p.avgTestimonySec), window),
    avgBaptismSec: tile(sorted.map((p) => p.avgBaptismSec), window),
    wholeSegmentSec: tile(sorted.map((p) => p.wholeSegmentSec), window),
  };
}
