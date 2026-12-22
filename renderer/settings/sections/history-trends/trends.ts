// trends.ts — the arithmetic behind the Trends card, with no React and no DOM.
//
// Separate from the components so the parts that can be wrong — what a day is
// worth, which day a tile leads with, what it compares against, where a milestone
// lands — are tested as arithmetic, not through a render jsdom cannot lay out.

import { isCalendarDate } from "@main/services/calendar-date";
import { addDays, startOfZonedDay, zonedDateKey, type TimeZone } from "@main/services/app-timezone";
import { displayTimeZone } from "../../../lib/clock-format";
import { maxOf } from "../../../lib/extent";

/** One recording, reduced to what a trend is drawn from. Built from the rows the
 *  day list and the calendar are built from. */
export interface TrendRecording {
  serviceKey: string;
  serviceTypeId: string | null;
  serviceTypeName: string | null;
  /** Local date the recording started, `YYYY-MM-DD`. */
  serviceDate: string;
  /** Epoch ms of the service's start — the x position of its point. */
  t: number;
  seriesTitle: string | null;
  /** Peak people in the room. Null when no attendance record exists, and those
   *  recordings are not plotted: no counter is not zero people. */
  peakOccupancy: number | null;
  /** The loudest reading on the Trends sound metric, one for the whole card (see
   *  sound-metric.ts). Null when nothing was recorded or the recording carries no
   *  reading on that metric: no point, rather than another metric's figure. */
  peakDb: number | null;
  /**
   * The recording has ENDED. It does NOT decide whether a recording counts: a
   * service on air counts from its first reading, so the day builds all morning.
   * It decides N, the number of services STARTED that a first-N basis compares
   * against (one finished plus one on air is a first-TWO comparison), and,
   * through `stateOf`, WHICH basis.
   */
  complete: boolean;
}

/** What the card is plotting. Two measures, one derivation. */
export type TrendMeasure = "attendance" | "sound";

/**
 * The reading a measure takes from a recording. MODULE-PRIVATE: every export
 * takes the measure itself, so a caller cannot pair one measure's reading with
 * another's day rule (see DAY_FIGURE).
 *
 * A TABLE, not a ternary: a ternary gave a third measure attendance's reading by
 * default and compiled clean; keyed by `TrendMeasure` it is a compile error until
 * the new measure says what it reads.
 */
const MEASURE_READING: Record<TrendMeasure, (r: TrendRecording) => number | null> = {
  attendance: (r) => r.peakOccupancy,
  sound: (r) => r.peakDb,
};

function measureOf(measure: TrendMeasure): (r: TrendRecording) => number | null {
  return MEASURE_READING[measure];
}

/**
 * How a measure's several recordings on ONE DAY become the one figure a tile
 * prints and a node on the line sits at.
 *
 * ATTENDANCE ADDS UP. A church running a 9, an 11 and a 6 held three services
 * that Sunday and the question a trend answers is "how many came", so the three
 * add together. Taking the busiest of them answered "how full was the fullest
 * service", which is a different question and one the service page already
 * answers per service.
 *
 * SOUND MUST NOT. Decibels are logarithmic: adding two services' peak levels is
 * not louder, it is meaningless, and three services at 100 dB would print 300 dB
 * on the card. A day's level is the loudest single recording on it.
 *
 * ONE table, read by the tiles and by the chart's line, so the two cannot come
 * to different figures for one day — and read by `TrendMeasure`, so a third
 * measure cannot be added without saying which of the two it is.
 *
 * THE HOME OVERVIEW CARD ALREADY SUMS A DAY THIS WAY — `attPoints` in
 * overview-data.ts, "value = TOTAL attendance across that day's services". Its
 * shape is different enough that it cannot call `dailyValues` (it carries a
 * per-service breakdown, a live flag and an SPL reading per day), so the sum
 * lives in two places and they have to move together. They now agree; before
 * this they did not, and one page's weekend was three times the other's.
 */
export const DAY_FIGURE: Record<TrendMeasure, "sum" | "loudest"> = {
  attendance: "sum",
  sound: "loudest",
};

/**
 * The value a comparison basis must EXCEED for the change to be worth printing.
 * A separate table from DAY_FIGURE because it is a separate assumption, and keyed
 * by `TrendMeasure` so a third measure has to decide it.
 *
 * Zero for both: an empty room is a counter that was off, not a congregation of
 * none, and a meter reads 60 to 110 dB, so 0 dB is a broken capture. A signed
 * metric would set its own floor here.
 */
export const COMPARABLE_ABOVE: Record<TrendMeasure, number> = {
  attendance: 0,
  sound: 0,
};

/**
 * How many decimals a measure prints, and so the precision its tile's figures are
 * ROUNDED to: whole people, tenths of a decibel. Read by `typeTrends` when it
 * rounds and by the card when it prints, so what is printed is what was rounded
 * (rounding to units and printing tenths is how 113.91 dB read "114.0 dB").
 */
export const DECIMALS: Record<TrendMeasure, number> = {
  attendance: 0,
  sound: 1,
};

/** Round to `dp` decimal places. */
export function atPrecision(v: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

/** How many DAYS a tile's SPARKLINE draws, and the only thing this bounds. The
 *  change and the chart are both bounded by the RANGE CONTROL — see `rangeSpan`
 *  — so the sparkline is the last eight days the range contains, not the last
 *  eight on record. */
export const TREND_WINDOW = 8;

/**
 * The fewest prior days a comparison may rest on.
 *
 * Three, because the tile says how many services it compared against, so a thin
 * comparison is transparent and the reader can discount it. Below three one or
 * two readings are not an average, and a change off them is noise wearing a
 * direction. A full prior window was once required, which left a church with no
 * change figure for four months.
 *
 * The days counted are the ones that QUALIFY: prior days of this type that ran at
 * least as many services as the day being compared. A church with a long history
 * can still fall under this floor the first Sunday it runs a fourth service, and
 * the tile says "no prior window yet" rather than comparing four against three.
 */
export const MIN_PRIOR_DAYS = 3;

/**
 * Which of three things a tile is showing, across one Sunday morning. A partial
 * day compares like for like, by how many services have completed, never against
 * a full-day average.
 *
 * `earlier-services` — a service is running, or the room is between services, and
 * MORE are still to come. The figure is what has finished; the basis is prior
 * days' FIRST N, counting only days that ran N or more. A full-day basis would
 * show a deficit that cannot close, because the services that would close it have
 * not run: every Sunday would read as the church halving until the evening ended.
 *
 * `last-service-live` — the LAST service of the day is running. The figure counts
 * it live, climbing as the room fills, against prior completed days' FULL totals:
 * a "how are we tracking" number, red for much of it on purpose.
 *
 * `finished` — the day is over. The full total against prior completed days' full
 * totals, DELIBERATELY THE SAME BASIS as the step before, so the number does not
 * jump when the last service ends; only the dash and the provisional node go.
 *
 * `finished` compares whole days whatever they ran, because a completed
 * two-service summer Sunday IS a two-service Sunday: comparing first-twos would
 * hide the seasonal change an operator is looking for.
 */
export type TrendState = "earlier-services" | "last-service-live" | "finished";

/**
 * What the card knows about NOW, the only input not derived from the recordings.
 * Passed in because "what day is it" belongs to the APP's time zone, a server
 * setting the browser cannot ask for; a `new Date().getDate()` near this decision
 * is the bug (a UTC box rolls its date at 19:00 in Chicago). Build it with
 * `trendClock`.
 */
export interface TrendClock {
  /** Epoch ms. */
  now: number;
  /** Today's calendar date in the app's zone, `YYYY-MM-DD`. */
  today: string;
  /** Epoch ms of every service time Planning Center lists for TODAY, started or
   *  not. Empty when Planning Center has nothing to say. */
  serviceTimesToday: number[];
}

/**
 * The clock, built in the APP's zone rather than the host's.
 *
 * `zone` comes from the server (`state.timezone`) and is passed explicitly, as the
 * calendar grid does: `appTimeZone()` in a browser answers the BROWSER's zone,
 * and a kiosk running UTC would decide Sunday ended at 7pm.
 *
 * Only `time_type: "service"` counts: a rehearsal at 8am is not a service still
 * to come, and would hold the tile in its partial-day mode all day.
 */
export function trendClock(
  now: number,
  zone: TimeZone,
  planTimes: readonly { timeType: string; startsAt: string }[] = [],
): TrendClock {
  const today = zonedDateKey(now, zone);
  const serviceTimesToday = planTimes
    .filter((p) => p.timeType === "service")
    .map((p) => Date.parse(p.startsAt))
    .filter((t) => Number.isFinite(t) && zonedDateKey(t, zone) === today);
  return { now, today, serviceTimesToday };
}

/**
 * Is this day over? In the order applied, because an operator will ask why today
 * is or is not being compared:
 *
 *   1. Anything still RECORDING means no (the one evidence that needs no clock).
 *   2. With no clock, yes: the data is all there is to go on.
 *   3. Any date that is not today in the app's zone, yes.
 *   4. Today: yes only once no service time Planning Center lists for today is
 *      still to start.
 *
 * Step 4 is also the fallback: with Planning Center off or no plan selected the
 * list is empty, and today is judged finished the moment its last recording
 * ends. The docs say so.
 */
function dayIsOver(date: string, clock: TrendClock | null): boolean {
  if (!clock) return true;
  if (date !== clock.today) return true;
  return !clock.serviceTimesToday.some((t) => t > clock.now);
}

/**
 * Which of the three states a day is in.
 *
 * NOTHING RUNNING: `dayIsOver` decides between over and waiting for a service
 * that has not started.
 *
 * SOMETHING RUNNING turns on whether it is the day's LAST service, which is what
 * makes its figure worth counting live. Planning Center's service times answer
 * it; where they are unavailable, or the day is not today, a running service IS
 * the last one. With three services and no Planning Center the first one running
 * is treated as the last: the figure counts live against whole days, which reads
 * as a deficit until the day catches up. The docs say so.
 */
function stateOf(day: DayServices, clock: TrendClock | null): TrendState {
  const running = day.running;
  if (!running.length) return dayIsOver(day.date, clock) ? "finished" : "earlier-services";
  const last = running[running.length - 1];
  const moreToCome = clock != null
    && day.date === clock.today
    && clock.serviceTimesToday.some((t) => t > last.t);
  return moreToCome ? "earlier-services" : "last-service-live";
}

/** One day of one service type, reduced to its figure under the current measure. */
export interface TrendDay {
  /** `YYYY-MM-DD`. */
  date: string;
  /** Epoch ms of the day's FIRST recording — where the line's node sits. Not local
   *  midnight, which would sit left of every dot the line runs through. */
  t: number;
  /** The day's figure: added up for attendance, the loudest for sound (DAY_FIGURE). */
  v: number;
  /** How many recordings that day fed it. */
  count: number;
  /**
   * `v` includes a service that is still recording and will keep moving.
   *
   * Only ever the newest day, and only while that day's LAST service is running
   * — see TrendState. The chart draws the segment into it dashed and its node
   * marked, so a glance reads "not done yet" rather than "collapsed".
   */
  provisional: boolean;
}

export interface TypeTrend {
  serviceTypeId: string | null;
  name: string;
  /** The last `TREND_WINDOW` DAYS this type has a figure for, oldest first — the
   *  sparkline's points. The CHANGE runs over the chosen range instead. */
  recent: TrendDay[];
  /**
   * The latest day that has COMPLETED a recording, reduced by this measure.
   * Null when the type has completed none.
   *
   * The headline used to be the mean of the whole window, which answered "what
   * is a normal Sunday here" — a question that does not change week to week and
   * a number that therefore never moved. What an operator opens this tab for is
   * the Sunday that just happened.
   *
   * A service still running IS in it, from any position in the day, so the
   * figure climbs through the morning. It falls back to the last day that had a
   * figure only when today has none at all — a counter that has not reported
   * yet, rather than a service that has not finished.
   */
  latest: number | null;
  /** The `YYYY-MM-DD` that `latest` belongs to, null when none completed. On the
   *  tile because "latest day" is relative: a type silent for three weeks would
   *  otherwise show a stale number with nothing saying so. */
  latestDate: string | null;
  /**
   * How many services `latest` counts, zero when there is nothing to show. Includes
   * the one still recording while `state` is `last-service-live`. From the data,
   * never a literal: a church running five works unchanged, and one adding a fourth
   * gets it counted the first Sunday it finishes.
   *
   * The tile prints it while `state` is `earlier-services`: "+40" against a Sunday
   * with more services to come means something different from "+40" against a
   * whole one.
   */
  serviceCount: number;
  /** Which of the three things the tile is showing (TrendState): read for the
   *  LABEL, and for the CHART's dashed provisional segment. */
  state: TrendState;
  /**
   * What `latest` is measured against: the mean over the prior days of this type
   * INSIDE THE CHOSEN RANGE, rounded; null below `MIN_PRIOR_DAYS` of them. The
   * range is the operator's (8, 16, 52 weeks or All), the control that also bounds
   * the chart, so a tile is compared against exactly the days drawn under it.
   *
   * What each prior day contributes follows `state`:
   *
   *   whole days, while the last service runs and after it ends. A two-service
   *   summer Sunday belongs in the average beside three-service ones: that IS the
   *   seasonal change.
   *
   *   each day's first `serviceCount`, and only days that ran that many, while
   *   earlier services are still to come. One of three done compares against
   *   other Sundays' FIRST service, or every Sunday reads as a collapse until the
   *   evening ends; a day that only ever ran two is left out rather than dragging
   *   the average down for a reason that has nothing to do with attendance.
   *
   * Above the floor the tile compares against whatever it HAS and says how many:
   * a thin comparison is labelled, not hidden.
   */
  priorAverage: number | null;
  /**
   * The same two figures, UNROUNDED. The tile rounds them to the precision it
   * prints and takes the change as a PERCENTAGE of the rounded pair, so two
   * figures that read identically on screen give exactly 0%; from the raw values
   * it would print a residual off two numbers a reader cannot tell apart. Null on
   * exactly the same condition as their rounded pair.
   */
  latestRaw: number | null;
  priorAverageRaw: number | null;
  /**
   * How many prior SERVICES actually fed `priorAverage` — never days. The same
   * prior days are worth a different count under a first-N basis than a whole-day
   * one, so counting services carries the basis and the label needs no word for it
   * (see `basisLabel` in trends-card.tsx).
   *
   * Never days times N: summed from what each basis day contributed to `priorMean`,
   * the same slice `combineFirst` took, so the count cannot drift from the average
   * it describes. Zero when there is no comparison.
   */
  priorServiceCount: number;
}

/** `null` for an empty array, never NaN. Shared with baptisms/trends.ts's tile(). */
export function mean(values: number[]): number | null {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** Oldest first: every derivation here walks time forwards, and `rows` arrives
 *  newest-first. */
function byTime(a: TrendRecording, b: TrendRecording): number {
  return a.t - b.t;
}

/** Recordings by service type id (`""` for none), types in first-seen order. */
export function groupByType(recordings: TrendRecording[]): Map<string, TrendRecording[]> {
  const byType = new Map<string, TrendRecording[]>();
  for (const r of recordings) {
    const key = r.serviceTypeId ?? "";
    const group = byType.get(key);
    if (group) group.push(r);
    else byType.set(key, [r]);
  }
  return byType;
}

/**
 * One entry per DAY a type recorded, carrying what that day is worth under this
 * measure — see DAY_FIGURE: the day's recordings added up for attendance, the
 * loudest of them for sound.
 *
 * The trend LINE runs through these, not through every recording. A church with
 * three Sunday services plots three points a week within a couple of hours of
 * each other, and joining them drew a sawtooth — 9am 1,400, 11am 700, 6pm 1,100
 * and back again — in which a real week-to-week trend was invisible.
 *
 * A recording with NOTHING under this measure is skipped rather than counted as
 * zero: a service nobody counted is not a service of nobody, and a day where two
 * of three services had a counter running is the sum of those two.
 *
 * `measure` rather than a picker function, so the reading taken and the way the
 * day's readings combine come from ONE argument and cannot be mismatched — a
 * caller cannot ask for decibels and get them summed.
 */
export function dailyValues(
  recordings: TrendRecording[],
  measure: TrendMeasure = "attendance",
  clock: TrendClock | null = null,
): TrendDay[] {
  const days = dayServices(recordings, measure);
  // ONE derivation with the tile's, so the last node on the line and the tile's
  // number are the same figure in every state, including while one is on air.
  return days
    .map((d) => {
      const counted = countedFor(d, stateOf(d, clock));
      return {
        date: d.date,
        t: d.t,
        v: combineFirst(counted.values, counted.values.length, measure),
        count: counted.values.length,
        provisional: counted.provisional,
      };
    })
    // A day with no reading at all is a day the line has not reached, not zero people.
    .filter((d) => d.count > 0);
}

/** One day of one service type, with what each COMPLETED recording was worth. */
interface DayServices {
  date: string;
  /** Epoch ms of the day's first recording, finished or not. */
  t: number;
  /** COMPLETED services, oldest first, so `values[0]` is the day's first. */
  values: number[];
  /** Services still recording, oldest first. Kept so the day's LAST can be counted live. */
  running: { t: number; v: number }[];
}

/**
 * What a day is worth in the state it is in, and whether that figure is still
 * moving. ONE function, read by the tile and the chart's line, so a state cannot
 * mean one thing on each.
 */
function countedFor(day: DayServices, state: TrendState): { values: number[]; provisional: boolean } {
  const live = day.running[day.running.length - 1];
  // PROVISIONAL is true of ANY day not over: the one climbing now, and the one that
  // will step when its next service ends. Both need the line into them dashed, or
  // a solid line into a Sunday with one of three done draws a cliff the tile's
  // label denies.
  const provisional = state !== "finished";
  // FROM ANY POSITION: the running service counts whether first or last, so the
  // figure climbs all morning instead of stepping when a service ends.
  return live != null
    ? { values: [...day.values, live.v], provisional }
    : { values: day.values, provisional };
}

/**
 * A day's completed recordings, per day, oldest first — the shape every
 * derivation here is built on.
 *
 * ORDER MATTERS, which is why this exists beside `dailyValues` rather than under
 * it: comparing a partial Sunday like for like means taking each prior day's
 * FIRST N services, and a day reduced to one number has thrown that away.
 *
 * A recording with nothing under this measure is skipped: a service nobody
 * counted is not a service of nobody, and a day where two of three services had
 * a counter running is worth those two. A recording that is still RUNNING is
 * kept aside in `running` rather than dropped — whether it counts depends on
 * whether it is the day's last, which is `stateOf`'s question, not this one's.
 */
function dayServices(recordings: TrendRecording[], measure: TrendMeasure): DayServices[] {
  const pick = measureOf(measure);
  type Bucket = { date: string; t: number; done: { t: number; v: number }[]; live: { t: number; v: number }[] };
  const byDay = new Map<string, Bucket>();
  for (const r of recordings) {
    const v = pick(r);
    if (v == null || !Number.isFinite(r.t)) continue;
    let hit = byDay.get(r.serviceDate);
    if (!hit) {
      hit = { date: r.serviceDate, t: r.t, done: [], live: [] };
      byDay.set(r.serviceDate, hit);
    }
    (r.complete ? hit.done : hit.live).push({ t: r.t, v });
    hit.t = Math.min(hit.t, r.t);
  }
  const byStart = (a: { t: number }, b: { t: number }) => a.t - b.t;
  return [...byDay.values()]
    .sort(byStart)
    .map((d) => ({
      date: d.date,
      t: d.t,
      values: d.done.slice().sort(byStart).map((e) => e.v),
      running: d.live.slice().sort(byStart),
    }));
}

/**
 * The first `n` of a day's services, brought together the way this measure allows
 * (DAY_FIGURE). ONE function for the headline and every day in its basis, so a
 * partial Sunday and the days it is measured against are reduced identically.
 */
function combineFirst(values: number[], n: number, measure: TrendMeasure): number {
  const take = values.slice(0, n);
  return DAY_FIGURE[measure] === "sum"
    ? take.reduce((a, b) => a + b, 0)
    : maxOf(take);
}

/**
 * One tile per service type, ordered by the figure the tile SHOWS — the latest
 * recorded day, highest first.
 *
 * A type with no plotted recording at all is dropped: a tile reading "—" for
 * every figure is a row of nothing taking up the width of a real one.
 */
export function typeTrends(
  recordings: TrendRecording[],
  opts: { measure?: TrendMeasure; weeks?: number; clock?: TrendClock } = {},
): TypeTrend[] {
  const measure = opts.measure ?? "attendance";
  const clock = opts.clock ?? null;
  /** The first day of the comparison: `rangeEdge`, the chart's own. Omitted (the
   *  arithmetic tests) means no bound; the card always passes the operator's choice. */
  const edge = rangeEdge(recordings, opts.weeks ?? Infinity, measure);
  const out: TypeTrend[] = [];
  for (const [key, all] of groupByType(recordings)) {
    // ONE derivation, shared by `everyDay` (headline and basis) and `days`
    // (sparkline and chart line), so the headline and the last node are one number.
    const sorted = all.slice().sort(byTime);
    const everyDay = dayServices(sorted, measure);
    const days = dailyValues(sorted, measure, clock);
    // A type with NO reading under this measure keeps its tile, with a null
    // headline — the card says "no sound recorded" rather than dropping the
    // whole type the moment you switch measure, which reads as the service type
    // having disappeared. A type with no recordings at all is still no tile.
    const recent = days.slice(-TREND_WINDOW);

    // ── Which day the tile is about, and in which of the three states ──
    //
    // The newest day that has SOMETHING to show: services that have finished, or
    // a last service running whose figure is worth counting live. A Sunday on
    // its first of three with nothing finished has neither, so the tile falls
    // back to last Sunday and dates itself to it rather than reading zero all
    // morning.
    let latestDay: DayServices | null = null;
    let state: TrendState = "finished";
    let counted: { values: number[]; provisional: boolean } = { values: [], provisional: false };
    for (let i = everyDay.length - 1; i >= 0; i--) {
      const day = everyDay[i];
      const dayState = stateOf(day, clock);
      const c = countedFor(day, dayState);
      if (!c.values.length) continue;
      latestDay = day;
      state = dayState;
      counted = c;
      break;
    }
    const serviceCount = counted.values.length;
    const latest = latestDay ? combineFirst(counted.values, serviceCount, measure) : null;

    // WHOLE DAYS once the last service is running and after it ends; FIRST N while
    // earlier services are still to come (see TrendState). A prior day counts
    // toward a first-N basis only if it ran N or more. Against WHOLE days that bar
    // is deliberately absent: a two-service summer Sunday belongs in the average
    // as it is. N is the data's, never a literal.
    const wholeDay = state !== "earlier-services";
    const before = latestDay == null ? [] : everyDay.slice(0, everyDay.indexOf(latestDay));
    const inRange = before.filter((d) => inRangeFrom(edge, d.date) && d.values.length > 0);
    const basisDays = wholeDay
      ? inRange
      : inRange.filter((d) => d.values.length >= serviceCount);
    /** How many of ONE basis day's services feed the comparison: every one of
     *  them for a whole-day basis, or the first `serviceCount` for a first-N
     *  basis. Capped at what the day actually ran — which the filter above
     *  already guarantees is at least `serviceCount` for a first-N basis, but
     *  the cap keeps this correct even if that ever changes, and it is
     *  exactly the slice `combineFirst` itself takes. */
    const basisSlice = (d: DayServices): number =>
      wholeDay ? d.values.length : Math.min(d.values.length, serviceCount);
    const priorMean = basisDays.length >= MIN_PRIOR_DAYS
      ? mean(basisDays.map((d) => combineFirst(d.values, basisSlice(d), measure)))
      : null;

    // To the measure's OWN precision (see DECIMALS), never whole units.
    const rounded = latest == null ? null : atPrecision(latest, DECIMALS[measure]);
    const priorRounded = priorMean == null ? null : atPrecision(priorMean, DECIMALS[measure]);
    /** Both figures are there, and the prior one is something to compare
     *  against. Narrows for the type checker as well as reading once. */
    const comparable = rounded != null && priorRounded != null && priorRounded > COMPARABLE_ABOVE[measure];
    out.push({
      serviceTypeId: key || null,
      name: all.find((r) => r.serviceTypeName)?.serviceTypeName ?? "Services",
      recent,
      latest: rounded,
      latestDate: latestDay?.date ?? null,
      serviceCount,
      state,
      priorAverage: priorRounded,
      // One condition for all three, so a tile cannot read "no prior window yet"
      // beside a count of 11.
      latestRaw: comparable ? latest : null,
      priorAverageRaw: comparable ? priorMean : null,
      // SUMMED, not days times N: whole-day basis days do not all run the same
      // count (a two-service summer Sunday beside three-service ones).
      priorServiceCount: comparable ? basisDays.reduce((sum, d) => sum + basisSlice(d), 0) : 0,
    });
  }
  // BY THE NUMBER ON THE TILE, so the order is the order of the figures read: any
  // other sort (a window average) puts a tile showing 380 above one showing 3,541
  // with no account of why, and a once-a-year type would take the left tile
  // because its name sorts early. It also seeds the COLOUR assignment once, on a browser that has never drawn this
  // card (see assignColorIndexes); after that colours are frozen. A type with
  // nothing to show under this measure sorts last.
  return out.sort((a, b) => (b.latest ?? -Infinity) - (a.latest ?? -Infinity));
}

/** A mark under the Trends chart. `kind` does not change how it draws, only what
 *  the hover label says it is. */
export interface TrendMilestone {
  id: string;
  /** Epoch ms of the day it falls on. */
  t: number;
  label: string;
  kind: "operator" | "series";
  /** The type it belongs to, or null for every type. */
  serviceTypeId: string | null;
}

/**
 * Midnight of a `YYYY-MM-DD` in the app's zone, as epoch ms, or NaN for anything
 * that is not a real day.
 *
 * The app's zone, because a milestone is a calendar day where the church is: UTC
 * midnight is the previous evening in Chicago, and the BROWSER's midnight is
 * wherever the laptop is (a UTC kiosk drew marks five or six hours off the
 * services they sit under). `isCalendarDate` is the SERVER'S rule imported, not a
 * bare parse: "2026-02-31" parses and lands on 2 March.
 */
export function dayStartMs(date: string, tz: TimeZone = displayTimeZone()): number {
  if (!isCalendarDate(date)) return NaN;
  return startOfZonedDay(date, tz);
}

/**
 * A mark wherever a plan's series title changes between consecutive recordings of
 * one type. The FIRST series a type records is not a change, and a recording with
 * no title is stepped over (compared against the last titled one), or one plan
 * without a series would produce two marks.
 */
export function seriesChangeMilestones(recordings: TrendRecording[]): TrendMilestone[] {
  const out: TrendMilestone[] = [];
  for (const [key, all] of groupByType(recordings)) {
    let previous: string | null = null;
    for (const r of all.slice().sort(byTime)) {
      const title = r.seriesTitle?.trim() || null;
      if (!title) continue;
      if (previous != null && title !== previous) {
        out.push({
          id: `series:${key}:${r.serviceKey}`,
          t: r.t,
          label: title,
          kind: "series",
          serviceTypeId: key || null,
        });
      }
      previous = title;
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** An operator's stored entry, as the server hands it over. */
export interface StoredMilestone {
  id: string;
  date: string;
  label: string;
  serviceTypeId: string | null;
}

/**
 * The operator's list and the derived series changes, merged and clipped to the
 * drawn domain.
 *
 * A stored entry whose date will not parse is DROPPED here as well as logged
 * server-side: the server refuses to write one, so the only way to hold one is
 * a hand-edited file or a restored backup, and drawing a mark at NaN puts it at
 * the left edge of the plot where it means something it does not.
 */
export function trendMilestones(
  stored: StoredMilestone[],
  recordings: TrendRecording[],
  domain: { startMs: number; endMs: number },
): TrendMilestone[] {
  const fromStore: TrendMilestone[] = [];
  for (const m of stored) {
    const t = dayStartMs(m.date);
    if (!Number.isFinite(t)) continue;
    fromStore.push({ id: m.id, t, label: m.label, kind: "operator", serviceTypeId: m.serviceTypeId });
  }
  return [...fromStore, ...seriesChangeMilestones(recordings)]
    .filter((m) => m.t >= domain.startMs && m.t <= domain.endMs)
    .sort((a, b) => a.t - b.t);
}

/**
 * The range control's options. 16 weeks is the default: a season.
 *
 * `"all"` rather than a very large number of weeks, so the intent survives a
 * round trip through localStorage and the label can say "All" without a special
 * case at the button. `weeksOf` turns a choice into the number every derivation
 * here wants.
 */
export const RANGE_WEEKS = [8, 16, 52, "all"] as const;
export type RangeWeeks = (typeof RANGE_WEEKS)[number];
export const DEFAULT_RANGE_WEEKS: RangeWeeks = 16;

/** A range choice as a number of weeks. All is `Infinity`, which every cutoff
 *  reads as "no bound". */
export function weeksOf(range: RangeWeeks): number {
  return range === "all" ? Infinity : range;
}

/** What a range choice reads as on its button. */
export function rangeLabel(range: RangeWeeks): string {
  return range === "all" ? "All" : `${range}w`;
}

/** What a range choice reads as in a SENTENCE, the card's subtitle: "last all
 *  weeks" is not a thing, so All is a different phrase. */
export function rangeSpan(range: RangeWeeks): string {
  return range === "all" ? "every recorded day" : `last ${range} weeks`;
}

/** The recordings this measure has a reading for, the only ones the chart draws. */
function plottedOf(recordings: TrendRecording[], measure: TrendMeasure): TrendRecording[] {
  const pick = measureOf(measure);
  return recordings.filter((r) => pick(r) != null && Number.isFinite(r.t));
}

/**
 * The first DAY of a range: `weeks` of civil days back from the day of the newest
 * recording rather than from the clock, so a history that stops in June still draws
 * when opened in September. `null` for All, or with nothing to draw.
 *
 * A day, not an instant. An instant edge falls BETWEEN a Sunday's services: the
 * chart (testing each recording) drew the later ones as a partial node while the
 * tile (testing a day by its first service) dropped the whole day, so 22 services
 * were compared where 21 and a partial were drawn. Every recording of a day is in
 * or out together, by its `serviceDate` (the app-zone local date), and the edge
 * day is whole: 8 weeks from a Sunday reaches the whole Sunday 8 weeks back.
 *
 * ONE edge for the chart (`withinRange`) and the tiles' comparison (`typeTrends`).
 *
 * THE EDGE IS FROM THE NEWEST FINISHED RECORDING WITH A READING: a service that
 * started this morning, or one nobody counted, contributes no finished node, and
 * measuring from it pushes a real week off the left of the range.
 */
export function rangeEdge(recordings: TrendRecording[], weeks: number, measure: TrendMeasure = "attendance"): string | null {
  if (!Number.isFinite(weeks)) return null;
  const plotted = plottedOf(recordings, measure);
  const finished = plotted.filter((r) => r.complete);
  const pool = finished.length ? finished : plotted;
  if (pool.length === 0) return null;
  const newest = pool.reduce((a, b) => (b.t > a.t ? b : a));
  const date = isCalendarDate(newest.serviceDate) ? newest.serviceDate : zonedDateKey(newest.t, displayTimeZone());
  return addDays(date, -weeks * 7);
}

/** Is this day on or after the range's first day (see `rangeEdge`)? */
function inRangeFrom(edge: string | null, date: string): boolean {
  return edge === null || date >= edge;
}

/** Recordings inside the chosen range (see `rangeEdge`). A running one inside it
 *  still comes back: the day's last service is what `dailyValues` counts live to
 *  draw the provisional node. */
export function withinRange(
  recordings: TrendRecording[],
  weeks: number,
  measure: TrendMeasure = "attendance",
): TrendRecording[] {
  const from = rangeEdge(recordings, weeks, measure);
  return plottedOf(recordings, measure).filter((r) => inRangeFrom(from, r.serviceDate)).sort(byTime);
}
