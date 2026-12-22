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
  /** False = listed in the legend, not drawn. Default true. The array is the
   *  section's WHOLE offering so the legend can name a series that is switched off. */
  on?: boolean;
  /** Gradient fill from the line down to the axis floor. Primary only. */
  fill?: boolean;
  /** How long a hole means "unmeasured", in ms. The default breaks the line across a
   *  sampling gap; a reference line and a step line pass `Infinity` (no sampling, no gap). */
  gapMs?: number;
  /** Explicit runs, when a gap rule cannot say where to break: the per-item sound
   *  fallback's items ABUT but one item's level is not a slope into the next.
   *  `points` stays the whole series; hover reads the nearest sample from it. */
  runs?: ChartPoint[][];
  /** Stroke width in px, overriding `role`'s. For PEER lines (the trend chart's one
   *  per service type), where a heavier busiest line would read as the subject. */
  width?: number;
  /** How a value reads in the stat strip and on hover. */
  format?: (v: number) => string;
  /** The LAST point is still moving. Drawn dashed with its node marked so a glance
   *  reads "not done yet", not "collapsed". Distinct from `dashed`, which dashes the
   *  WHOLE series; a series can be both. */
  provisional?: boolean;
}

/** What the y axis counts. `db` never floors at zero: 0 dB is not a floor a sound
 *  chart has, and filling to it draws a 60 dB-tall block under every line. */
export type YScale =
  /** A count. `banded` scales to the DATA (a round step below the quietest reading
   *  to one above the loudest) for the trend chart, where three types between 900
   *  and 1,600 sat in the top fifth of a 0–2,000 plot. It never bands below zero.
   *  The default stays zero-anchored: a single service's curve starts at an empty room. */
  | { kind: "count"; banded?: boolean }
  | { kind: "db" };

/** A y axis, resolved: the drawn range and the ticks on it. */
export interface Axis {
  lo: number;
  hi: number;
  ticks: number[];
}

/** 1·2·5×10ⁿ step at or above `target`, so ticks read 0/500/1000, not 0/531/1062. */
function niceStep(target: number): number {
  const x = target > 1 ? target : 1;
  const pow = Math.pow(10, Math.floor(Math.log10(x)));
  const n = x / pow;
  const m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return Math.max(1, Math.round(m * pow));
}

/** The y axis for a set of values. Counts run 0 → a round top with headroom.
 *  Decibels run from a multiple of 5 below the quietest reading to one above the
 *  loudest: a service's band is ~20 dB wide and zero would flatten it. */
export function niceAxis(values: number[], scale: YScale): Axis {
  const finite = values.filter((v) => Number.isFinite(v));
  if (scale.kind === "db") {
    if (!finite.length) return { lo: 60, hi: 100, ticks: [60, 80, 100] };
    const min = minOf(finite);
    const max = maxOf(finite);
    const lo = Math.floor((min - 3) / 5) * 5;
    // The SPAN is a multiple of ten so the middle tick is a multiple of five
    // (65–100 put "83" between them, which reads as data, not a gridline).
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
 *  and 4. Without 4 nothing frames 800–1,600 in two intervals and the axis falls back
 *  to 500 and a band from 500 to 2,000. */
const BAND_MANTISSAS = [1, 2, 2.5, 4, 5] as const;

/** Intervals a banded axis may have: two is the fewest that puts a gridline between the ends, six the most before the plot is more rule than line. */
const BAND_MIN_INTERVALS = 2;
const BAND_MAX_INTERVALS = 6;

/** A count axis framed on the data. Every step landing an acceptable number of
 *  intervals across the rounded range is a candidate and the TIGHTEST band wins:
 *  highest floor, then lowest ceiling, then fewest gridlines.
 *
 *  Never below zero (a count's floor is real, unlike a decibel's); a spread too wide
 *  for any step to frame it and clear zero gets zero. Fractional steps are refused
 *  (2.5 / 5 / 7.5 people), though a fractional MANTISSA is fine once multiplied up. */
function bandedCountAxis(finite: number[]): Axis {
  const min = minOf(finite);
  const max = maxOf(finite);
  // A flat series has no range to frame: give it one so the line sits mid-plot, as the sparkline does.
  const span = max - min || Math.max(1, Math.abs(max) * 0.2);
  // Searched as if it spanned that much: rounding a single value gives lo === hi.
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

/** Where the x axis ends. Re-scaling to the newest 30-second sample would slide the
 *  curve leftward all hour; the domain ends at a whole ten minutes past the start and
 *  only steps, six times an hour. */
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
 *  beginning at 19:47 gets 20:00 and 20:30. Approximate only in a :45-offset zone
 *  (Nepal, the Chathams), where ten-minute ticks read :05/:15, still evenly spaced.
 *
 *  A domain the hour step would give more than MAX_TIME_TICKS is stepped in whole civil
 *  days from midnight in the app's zone (a record left open for months drew thousands). */
export function timeTicks(startMs: number, endMs: number, tz: TimeZone = displayTimeZone()): number[] {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
  const span = endMs - startMs;
  if (ticksByDay(span)) {
    // Counted, not divided: a civil day is 23 or 25 hours across a clock change.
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

/** Midnights in `tz` from the first at or after `startMs`, `stepDays` civil days apart
 *  (adding n * 24h drifts an hour off midnight across a clock change). */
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

/** Where a DATE axis (the Trends chart: weeks or a year) is labelled, in whole weeks
 *  from midnight in the APP's zone: a UTC midnight lands on Saturday evening in
 *  Chicago and the browser's wherever the laptop sits. */
export function dateTicks(startMs: number, endMs: number, tz: TimeZone = displayTimeZone()): number[] {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
  const WEEK = 7 * 24 * 60 * 60_000;
  const weeks = (endMs - startMs) / WEEK;
  // The step grows with the span so the tick COUNT stays in the low teens: a 4-week
  // step over three years is 39 ticks, which reads as hatching, not an axis.
  const stepWeeks = weeks <= 14 ? 1
    : weeks <= 30 ? 2
      : weeks <= 60 ? 4
        : weeks <= 200 ? 13
          : 26;
  return midnightTicks(startMs, endMs, stepWeeks * 7, tz);
}

/** Break a series wherever sampling stopped. Samples land every 30s, so missing ones mean
 *  the counter or server was down; joining across draws a confident line through an
 *  unmeasured hour. */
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
 *  point. For a chart whose x axis counts DAYS: a readout off the raw pointer names a day
 *  nothing was recorded on ("Feb 3" beside Feb 1's figure). Across every series, so it
 *  lands on the nearest RECORDED day whichever type recorded it. */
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
