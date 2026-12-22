// The arithmetic behind HistoryChart, with no React and no DOM, so the parts
// that can be wrong (y axis, ten-minute x domain, line breaks) are tested as
// arithmetic rather than through a render jsdom cannot lay out.

import { addDays, startOfZonedDay, zonedDateKey, type TimeZone } from "@main/services/app-timezone";
import { displayTimeZone } from "../../../lib/clock-format";
import { maxOf, minOf } from "../../../lib/extent";

/** One sampled point. `t` is epoch ms so nothing re-parses an ISO string per frame. */
export interface ChartPoint {
  t: number;
  v: number;
}

/** A drawn line. `role` picks the weight (1.8px primary / 1.2px secondary) unless `width` overrides it. */
export interface ChartSeries {
  id: string;
  label: string;
  /** Any CSS colour — always a theme token at the call sites. */
  color: string;
  points: ChartPoint[];
  role: "primary" | "secondary";
  /** Dashed where a secondary series shares the primary's scale. */
  dashed?: boolean;
  /** False = listed in the legend, not drawn. Default true. The array is the section's WHOLE
   *  offering, not just what is on, so the legend can turn one back on: filtering before the
   *  chart would leave it unable to name a series the operator had switched off, the one
   *  thing a toggle has to do. */
  on?: boolean;
  /** Gradient fill from the line down to the axis floor. Primary only. */
  fill?: boolean;
  /** How long a hole means "unmeasured", in ms. The default breaks the line across a
   *  sampling gap, right for a sampled series and WRONG for anything else: a reference line
   *  is two points two hours apart and broke into two dots at the ends of the plot; a step
   *  line holding one level across a 25-minute item broke in the middle of it. Both pass
   *  `Infinity`: they have no sampling to have a gap in. */
  gapMs?: number;
  /** Explicit runs, when a gap rule cannot say where to break: the per-item sound fallback's
   *  consecutive items ABUT, so no gap rule separates them, yet one item's level is not a
   *  slope into the next. `points` stays the whole series, because hover reads the nearest
   *  sample from it. */
  runs?: ChartPoint[][];
  /** Stroke width in px, overriding `role`'s. For PEER lines (the trend chart's one per
   *  service type, none the subject): the busiest at 1.8 and the rest at 1.2 said the 9:45
   *  service was being measured and the others were reference lines against it. */
  width?: number;
  /** How a value reads in the stat strip and on hover. */
  format?: (v: number) => string;
  /** The LAST point is still moving. Drawn dashed with its node marked so a glance
   *  reads "not done yet", not "collapsed" (a Sunday whose evening service is half over is
   *  genuinely a smaller number than last Sunday, and a solid line says the wrong thing
   *  about why). Distinct from `dashed`, which dashes the WHOLE series to separate two
   *  lines sharing one scale; a series can be both. */
  provisional?: boolean;
}

/** What the y axis counts. `db` never floors at zero: 0 dB is not a floor a sound
 *  chart has, and filling to it draws a 60 dB-tall block under every line. */
export type YScale =
  /** A count. `banded` scales to the DATA (a round step below the quietest reading
   *  to one above the loudest) instead of from zero, for the trend chart, where three
   *  service types between 900 and 1,600 drew as three lines in the top fifth of a
   *  0–2,000 plot and a hundred-person week looked like nothing. It never bands BELOW
   *  zero and collapses to zero when the data reaches down there (a count's floor is
   *  real). The default stays zero-anchored, right for a single service's attendance:
   *  the curve starts at an empty room and the gradient fills to a meaningful floor. */
  | { kind: "count"; banded?: boolean }
  | { kind: "db" };

/** A y axis, resolved: the drawn range and the ticks on it. */
export interface Axis {
  lo: number;
  hi: number;
  ticks: number[];
}

/** 1·2·5×10ⁿ step at or above `target`: the same ladder the people graph and the old
 *  attendance chart use, so ticks read 0/500/1000, not 0/531/1062. */
function niceStep(target: number): number {
  const x = target > 1 ? target : 1;
  const pow = Math.pow(10, Math.floor(Math.log10(x)));
  const n = x / pow;
  const m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return Math.max(1, Math.round(m * pow));
}

/** The y axis for a set of values. Counts run 0 → a round top with headroom.
 *  Decibels run from a multiple of 5 below the quietest reading to one above the
 *  loudest, because the interesting band of a service is ~20 dB wide and anchoring at
 *  zero flattens it to nothing. */
export function niceAxis(values: number[], scale: YScale): Axis {
  const finite = values.filter((v) => Number.isFinite(v));
  if (scale.kind === "db") {
    if (!finite.length) return { lo: 60, hi: 100, ticks: [60, 80, 100] };
    const min = minOf(finite);
    const max = maxOf(finite);
    const lo = Math.floor((min - 3) / 5) * 5;
    // The SPAN is a multiple of ten, not just the ends, so the middle tick is a multiple of
    // five: 65–100 put "83" between them, which reads as a data value, not a gridline.
    const rough = Math.max(lo + 10, Math.ceil((max + 3) / 5) * 5);
    const hi = lo + Math.ceil((rough - lo) / 10) * 10;
    return { lo, hi, ticks: [lo, (lo + hi) / 2, hi] };
  }
  if (scale.banded && finite.length) return bandedCountAxis(finite);
  const dataMax = Math.max(1, maxOf(finite));
  let step = niceStep(dataMax / 2);
  let hi = 2 * step;
  while (hi <= dataMax) {
    step = niceStep(step + 1);
    hi = 2 * step;
  }
  return { lo: 0, hi, ticks: [0, step, hi] };
}

/** The banded axis's steps, as mantissas over the decades: the 1·2·5 ladder plus 2.5
 *  and 4. Without 4 there is no step that frames 800–1,600 in two intervals (the
 *  mockup's numbers, and the shape of a church with three service types) and the axis
 *  falls back to 500 and a band from 500 to 2,000. */
const BAND_MANTISSAS = [1, 2, 2.5, 4, 5] as const;

/** Intervals a banded axis may have: two is the fewest that puts a gridline between the ends, six the most before the plot is more rule than line. */
const BAND_MIN_INTERVALS = 2;
const BAND_MAX_INTERVALS = 6;

/** A count axis framed on the data. Every step landing an acceptable number of
 *  intervals across the rounded range is a candidate and the TIGHTEST band wins:
 *  highest floor, then lowest ceiling, then fewest gridlines. Tightest, because three
 *  service types between 900 and 1,600 drawn on a 0–2,000 axis are three flat lines in
 *  the top fifth of it and a hundred-person week is invisible.
 *
 *  Never below zero, and it takes zero happily when the data reaches down there (a
 *  count's floor is real, unlike a decibel's); a spread too wide for any step to both
 *  frame it and clear zero gets zero rather than a wall of gridlines. Fractional steps
 *  are refused (an axis of 2.5 / 5 / 7.5 people measures something else), though a
 *  fractional MANTISSA is fine once multiplied up: 2.5 × 100 is 250. */
function bandedCountAxis(finite: number[]): Axis {
  const min = minOf(finite);
  const max = maxOf(finite);
  // A flat series has no range to frame: give it one so the line sits in the middle of the
  // plot, not along an edge (the sparkline draws a flat series down the middle too).
  const span = max - min || Math.max(1, Math.abs(max) * 0.2);
  // Searched as if it spanned that much, so the rounding has something to round outwards to:
  // rounding a single value gives lo === hi for every step that divides it, no axis at all.
  const flat = max === min;
  const from = flat ? min - span / 2 : min;
  const to = flat ? max + span / 2 : max;
  const base = Math.pow(10, Math.floor(Math.log10(Math.max(span, 1) / BAND_MAX_INTERVALS)));
  const candidates: Axis[] = [];
  for (const decade of [base / 10, base, base * 10, base * 100]) {
    for (const m of BAND_MANTISSAS) {
      const step = m * decade;
      if (step <= 0 || !Number.isInteger(step)) continue;
      const lo = Math.max(0, Math.floor(from / step) * step);
      const hi = Math.ceil(to / step) * step;
      const intervals = Math.round((hi - lo) / step);
      if (intervals < BAND_MIN_INTERVALS || intervals > BAND_MAX_INTERVALS) continue;
      candidates.push({ lo, hi, ticks: Array.from({ length: intervals + 1 }, (_, i) => lo + i * step) });
    }
  }
  if (!candidates.length) {
    const hi = Math.max(1, Math.ceil(max));
    return { lo: 0, hi, ticks: [0, hi / 2, hi] };
  }
  candidates.sort((a, b) =>
    b.lo - a.lo
    || a.hi - b.hi
    // Same band: the fewest gridlines across it.
    || a.ticks.length - b.ticks.length);
  return candidates[0];
}

export const TEN_MINUTES_MS = 10 * 60_000;

/** Where the x axis ends. While a service records, re-scaling to the newest sample slides
 *  the whole curve leftward once a minute for an hour (a sample lands every 30 seconds);
 *  instead the domain ends at a whole ten minutes past the start and only ever steps, six
 *  times an hour, not 120. */
export function tenMinuteDomainEnd(startMs: number, lastMs: number): number {
  const span = Math.max(0, lastMs - startMs);
  const steps = Math.max(1, Math.ceil(span / TEN_MINUTES_MS));
  return startMs + steps * TEN_MINUTES_MS;
}

/** A domain shorter than this ticks every ten minutes; longer, every thirty, then every
 *  hour, then whole days, each only once the one before would exceed MAX_TIME_TICKS. */
export const TICK_FINE_DOMAIN_MS = 90 * 60_000;
export const TICK_FINE_MS = 10 * 60_000;
export const TICK_COARSE_MS = 30 * 60_000;
const HOUR_MS = 60 * 60_000;
/** The most ticks a time axis carries, whatever its span. */
export const MAX_TIME_TICKS = 40;

/** How many ticks `step` puts on a span at most: one per whole step, plus one. */
const fits = (span: number, step: number) => Math.floor(span / step) + 1 <= MAX_TIME_TICKS;

/** Whether `timeTicks` steps a domain this long in whole days, so its labels
 *  should name dates rather than times. */
export const ticksByDay = (span: number): boolean => !fits(span, HOUR_MS);

/** Where the time axis is labelled. Anchored to the CLOCK, not the domain: a service
 *  beginning at 19:47 gets 20:00 and 20:30, not 19:47 and 20:17, because a chart is read
 *  against the time on the wall. Whole- and half-hour zones land on :00/:30; the one zone
 *  this is approximate in is a :45 offset (Nepal, the Chathams), where a ten-minute tick
 *  reads :05/:15/…, still evenly spaced and legible, just not round.
 *
 *  A domain the hour step would give more than MAX_TIME_TICKS is stepped in whole civil
 *  days from midnight in the app's zone, as many as keep it under that (a record left
 *  open for months once ran to now with a tick every half hour: five thousand of them,
 *  and seconds to draw). */
export function timeTicks(startMs: number, endMs: number, tz: TimeZone = displayTimeZone()): number[] {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
  const span = endMs - startMs;
  if (ticksByDay(span)) {
    // Counted rather than divided: a clock change makes a civil day 23 or 25 hours, so the
    // span alone can be one tick out.
    let days = Math.max(1, Math.ceil(span / (24 * HOUR_MS) / MAX_TIME_TICKS));
    let ticks = midnightTicks(startMs, endMs, days, tz);
    while (ticks.length > MAX_TIME_TICKS) ticks = midnightTicks(startMs, endMs, ++days, tz);
    return ticks;
  }
  const step = span < TICK_FINE_DOMAIN_MS ? TICK_FINE_MS : fits(span, TICK_COARSE_MS) ? TICK_COARSE_MS : HOUR_MS;
  const out: number[] = [];
  for (let t = Math.ceil(startMs / step) * step; t <= endMs; t += step) out.push(t);
  return out;
}

/** Midnights in `tz` from the first at or after `startMs`, `stepDays` civil days apart.
 *  Whole civil days: adding n * 24h to a midnight lands an hour off it across a clock
 *  change, and the tick would drift an hour for the rest of the axis. */
function midnightTicks(startMs: number, endMs: number, stepDays: number, tz: TimeZone): number[] {
  const out: number[] = [];
  let key = zonedDateKey(startMs, tz);
  if (startOfZonedDay(key, tz) < startMs) key = addDays(key, 1);
  for (let at = startOfZonedDay(key, tz); at <= endMs; at = startOfZonedDay(key, tz)) {
    out.push(at);
    key = addDays(key, stepDays);
  }
  return out;
}

/** Where a DATE axis is labelled. The Trends chart's domain is weeks or a year, so the
 *  clock-anchored ticks above would produce four hundred; anchored on the week instead
 *  (at most ~13 labels across a year, each a Sunday-to-Saturday boundary an operator can
 *  place a service against). The step widens with the domain: weekly up to ~14 weeks,
 *  fortnightly to ~30, then 4 weeks, then a quarter, then a half-year. Midnight in the
 *  APP's zone: a UTC one lands on Saturday evening in Chicago and the browser's wherever
 *  the laptop sits. */
export function dateTicks(startMs: number, endMs: number, tz: TimeZone = displayTimeZone()): number[] {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
  const WEEK = 7 * 24 * 60 * 60_000;
  const weeks = (endMs - startMs) / WEEK;
  // The step grows with the span so the tick COUNT stays in the low teens at any range: a
  // 4-week step is right for a season and a smear at three years (156 weeks of it is 39
  // ticks, a mark every 49px, which reads as hatching rather than as an axis).
  const stepWeeks = weeks <= 14 ? 1
    : weeks <= 30 ? 2
      : weeks <= 60 ? 4
        : weeks <= 200 ? 13
          : 26;
  return midnightTicks(startMs, endMs, stepWeeks * 7, tz);
}

/** Break a series wherever sampling stopped. Samples land every 30s, so a run of missing
 *  ones means the counter was unreachable or the server was down, not that the room emptied
 *  smoothly; joining across draws a confident straight line through an hour nobody measured,
 *  which is worse than showing nothing. */
export function splitRuns(points: ChartPoint[], gapMs: number): ChartPoint[][] {
  const runs: ChartPoint[][] = [];
  for (const p of points) {
    const cur = runs[runs.length - 1];
    const prev = cur?.[cur.length - 1];
    if (!cur || (prev && p.t - prev.t > gapMs)) runs.push([p]);
    else cur.push(p);
  }
  return runs;
}

export type Project = (p: ChartPoint) => { x: number; y: number };

/** `d` for a polyline through `points`. A single point still draws (a zero-length
 *  line to itself) so the first sample of a live service is visible. */
export function linePathD(points: ChartPoint[], project: Project): string {
  if (!points.length) return "";
  const at = (p: ChartPoint) => {
    const q = project(p);
    return `${q.x.toFixed(1)},${q.y.toFixed(1)}`;
  };
  if (points.length === 1) return `M${at(points[0])}L${at(points[0])}`;
  return `M${at(points[0])}${points.slice(1).map((p) => `L${at(p)}`).join("")}`;
}

/** `d` for the gradient fill under a run, dropped to the axis floor at ITS OWN ends so a sampling gap reads as absent, not zero. */
export function areaPathD(points: ChartPoint[], project: Project, baseY: number): string {
  if (points.length < 2) return "";
  const first = project(points[0]);
  const last = project(points[points.length - 1]);
  return `M${first.x.toFixed(1)},${baseY.toFixed(1)}`
    + points.map((p) => {
      const q = project(p);
      return `L${q.x.toFixed(1)},${q.y.toFixed(1)}`;
    }).join("")
    + `L${last.x.toFixed(1)},${baseY.toFixed(1)}Z`;
}

/** The `t` of the nearest drawn node across every given series, or null when none has a
 *  point. For a chart whose x axis counts DAYS: the pointer lands between nodes and a
 *  readout off its raw position names a day nothing was recorded on ("Feb 3" beside Feb 1's
 *  figure, on a Tuesday); snapped, crosshair, date and figures are one statement about one
 *  real day. Across every series, so it lands on the nearest RECORDED day whichever type
 *  recorded it. */
export function nearestNodeT(series: { points: ChartPoint[] }[], t: number): number | null {
  let best: number | null = null;
  let bestD = Infinity;
  for (const s of series) {
    const i = nearestIndex(s.points, t);
    if (i < 0) continue;
    const d = Math.abs(s.points[i].t - t);
    if (d < bestD) {
      bestD = d;
      best = s.points[i].t;
    }
  }
  return best;
}

/** Index of the point nearest `t`, or -1 for an empty series. */
export function nearestIndex(points: ChartPoint[], t: number): number {
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < points.length; i++) {
    const d = Math.abs(points[i].t - t);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}
