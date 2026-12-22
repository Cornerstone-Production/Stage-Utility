// trends-card.tsx — the card that leads All services.
//
// One tile per service type (a sparkline of the last eight recorded days, the
// latest of those days, the change against the chosen range), then one full-width
// chart across the range with every type on it and milestones under the axis.
//
// A DAY, not a recording, is the unit everywhere here; attendance adds a day's
// services up, sound takes the loudest, because decibels do not add (DAY_FIGURE
// in trends.ts).
//
// Everything is computed from records the page already holds; the one thing
// fetched is the operator's milestone list.
//
// WHAT IS NOT UNIT-TESTED HERE, AND WHY. jsdom lays nothing out and loads no
// stylesheet: the tile grid's wrap, the chart's measured width (every offsetWidth
// is 0, so the chart draws at its 640px default), whether a milestone label
// collides with its neighbour, and the accent on a hovered mark are all invisible
// to it. Those were driven in Chrome at 1280 and 600, light and dark. The change
// label's WIDTH is the same blind spot: the tests assert its TEXT ("+13% vs 12
// prior services"), never whether it fits the tile without wrapping.

import { useEffect, useMemo, useState } from "react";

import { cn } from "../../../lib/cn";
import { errorMessage } from "@main/services/errors";
import { invoke } from "../../../lib/api";
import { logToServer } from "../../../lib/client-log";
import { readStored, writeStored } from "../../../lib/safe-storage";
import { HistoryChart, useStoredKeys, type ChartMilestone, type StripHover } from "../history-chart";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Skeleton, toast } from "../../../components/ui";
import type { ChartSeries } from "../history-chart/geometry";
import { Sparkline } from "./sparkline";
import { ContextMenu, type ContextMenuItem } from "../../../components/ui/context-menu";
import { ContextMenuDiv } from "../../../components/ui/context-menu-target";
import {
  assignColorIndexes,
  colorForIndex,
  readColorAssignment,
  writeColorAssignment,
} from "./series-colors";
import {
  DEFAULT_RANGE_WEEKS,
  DECIMALS,
  atPrecision,
  dailyValues,
  RANGE_WEEKS,
  rangeLabel,
  rangeSpan,
  weeksOf,
  trendMilestones,
  typeTrends,
  withinRange,
  type RangeWeeks,
  type StoredMilestone,
  type TrendClock,
  type TrendMeasure,
  type TrendRecording,
} from "./trends";
import { plural } from "@main/services/plural";
import { toastStoreFailure } from "../../../lib/store-failure-toast";
import { maxOf, minOf } from "../../../lib/extent";

/** The range choice, per browser. A stored value that is not one of the offered
 *  ranges is ignored: the control could not represent it. */
const RANGE_KEY = "history:trendRangeWeeks";

/** Which service types are drawn, per browser. */
const SERIES_KEY = "history:trendSeries";

/** Which reading the card plots, per browser. */
const MEASURE_KEY = "history:trendMeasure";

const MEASURES = [
  { key: "attendance" as const, label: "Attendance" },
  { key: "sound" as const, label: "Sound" },
];

function storedMeasure(): TrendMeasure {
  return readStored<TrendMeasure>(MEASURE_KEY, (raw) => (raw === "sound" ? "sound" : "attendance"), "attendance");
}

function storedRange(): RangeWeeks {
  return readStored<RangeWeeks>(
    RANGE_KEY,
    (stored) => {
      // The stored value is the choice's own spelling ("8" or "all").
      const hit = (RANGE_WEEKS as readonly (number | string)[]).find((w) => String(w) === (stored ?? ""));
      return (hit as RangeWeeks | undefined) ?? DEFAULT_RANGE_WEEKS;
    },
    DEFAULT_RANGE_WEEKS,
  );
}

/** Every drawn line is a PEER, none the subject, so they share a weight: a weight
 *  by role would say the busiest type is the measurement. */
const TREND_LINE_WIDTH = 2;

/**
 * Decimal places a tile's CHANGE PERCENTAGE prints at. A SEPARATE decision from
 * DECIMALS (trends.ts) though today's values match: reusing it would let a third
 * measure inherit a precision nobody chose for it.
 *
 * Attendance: whole points, since a point is already a handful of people. Sound:
 * tenths, since decibels live in a narrow band and whole-percent rounding would
 * print "0%" for a quarter of a decibel against a 90 dB basis (0.3%).
 */
const PCT_DECIMALS: Record<TrendMeasure, number> = { attendance: 0, sound: 1 };

/** "Sep 20" from a `YYYY-MM-DD`, as the chart's date axis words it. Parsed at local
 *  midnight: `new Date("2026-09-20")` is UTC and lands on the 19th west of Greenwich. */
function fmtDayShort(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** What the card says where Sound has nothing to show (tile, legend, empty chart). */
function noSound(metric: string | null): string {
  return metric ? `no ${metric} reading` : "no sound recorded";
}

/**
 * "22 prior services" — what a tile's percentage change was measured against.
 *
 * ONE shape for both comparison modes: counting in SERVICES carries the basis
 * (eleven prior days is 22 services under a first-two basis, however many they ran
 * under a whole-day one), so the sentence never says which produced it. See
 * `priorServiceCount` in trends.ts. Singular only at exactly one, which
 * MIN_PRIOR_DAYS keeps out of reach today. Exported for its own test.
 */
export function basisLabel(priorServices: number): string {
  return plural(priorServices, "prior service");
}

/**
 * The signed percentage `rawLatest` differs from `rawBasis`, taking BOTH to `dp`
 * (the rounding the tile's figures print at) before dividing. Null when the basis,
 * at that rounding, is zero or negative.
 *
 * ROUNDED FIRST is not optional: from the raw figures a residual prints off two
 * numbers that read identically on screen (see `latestRaw` in trends.ts); two
 * displayed-equal numbers must come out at exactly 0%.
 *
 * The null case does not fire today (every basis here cleared COMPARABLE_ABOVE),
 * but a future signed measure with a floor at or below zero must not have a
 * percentage printed against it.
 */
export function pctChange(rawLatest: number, rawBasis: number, dp: number): number | null {
  const basis = atPrecision(rawBasis, dp);
  if (basis <= 0) return null;
  const latest = atPrecision(rawLatest, dp);
  return ((latest - basis) / basis) * 100;
}

/** "+8%" / "−8%" / "0%" — `pct` at `dp` decimal places, unsigned at exactly zero:
 *  a sign in front of zero claims a direction the number denies. */
export function pctLabel(pct: number, dp: number): string {
  const v = atPrecision(pct, dp);
  const body = Math.abs(v).toFixed(dp);
  if (v === 0) return `${body}%`;
  return `${v > 0 ? "+" : "−"}${body}%`;
}

/**
 * "prior window averaged 0" when a real prior value exists but the change came out
 * null (pctChange's basis rounded to zero or below), "no prior window yet" when
 * there is none at all: two facts a null-change fallback must not collapse into one
 * caption. Shared with baptisms/trends-card.tsx; each caller words its own "no
 * LATEST value either".
 */
export function noPriorCaption(hasPrior: boolean): string {
  return hasPrior ? "prior window averaged 0" : "no prior window yet";
}

export function TrendsCard({
  recordings,
  /** What the card knows about NOW (TrendClock). Omitted (a test, or a surface
   *  with no live state) means every day is judged by its recordings alone. */
  clock = null,
  /** The page's SPL summary load failed, so `peakDb` is null everywhere. Without
   *  this Sound reads "No sound recorded yet" at a church that records weekly. */
  soundUnavailable = false,
  /** The page's lists have not all arrived yet. Without this the card answers "No
   *  recordings in this range" before it has read one. */
  loading = false,
  /** The Smaart metric Sound plots, already resolved by the page (saved choice,
   *  else the default); null means nothing to plot. Every wording that names the
   *  reading says this, so the figure and its name cannot come apart. */
  soundMetric = null,
  /** Every metric the select offers, in one stable order. */
  soundMetrics = [],
  /** Whether the organisation's saved choice has been heard (a read or a push,
   *  success or failure). Until then Sound holds its loading state and names no
   *  metric: the default drawn and then swapped for the saved one is a wrong figure
   *  on screen whenever the read lands after the summaries. */
  soundMetricKnown = true,
  /** Choose a metric for the whole organisation. Omitted, the select is not offered.
   *  May reject; the card says so. */
  onSoundMetric,
}: {
  recordings: TrendRecording[];
  clock?: TrendClock | null;
  soundUnavailable?: boolean;
  loading?: boolean;
  soundMetric?: string | null;
  soundMetrics?: readonly string[];
  soundMetricKnown?: boolean;
  onSoundMetric?: (metric: string) => Promise<void> | void;
}) {
  const [weeks, setWeeks] = useState<RangeWeeks>(storedRange);
  const [measure, setMeasure] = useState<TrendMeasure>(storedMeasure);
  /** The series the operator has switched OFF, by id. Off rather than on, so a
   *  service type that starts recording next month appears by itself. `null` for
   *  "anything stored": filtering against today's types would drop one that had not
   *  recorded in the chosen range. */
  const [hidden, toggleHidden, replaceHidden] = useStoredKeys(SERIES_KEY, null, []);
  const [stored, setStored] = useState<StoredMilestone[]>([]);
  /** Set when the milestone list could not be read: said on the card AND logged,
   *  since a chart lacking the operator's own marks is otherwise indistinguishable
   *  from having none. */
  const [milestonesFailed, setMilestonesFailed] = useState(false);
  /** What the pointer is on, taken OUT of the chart (HistoryChart.onHover) onto the
   *  subtitle row: laid over the plot it covered the top-left, where a rising line
   *  ends up. */
  const [hover, setHover] = useState<StripHover | null>(null);

  useEffect(() => {
    let cancelled = false;
    invoke<StoredMilestone[]>("history:listMilestones")
      .then((list) => !cancelled && setStored(list ?? []))
      .catch((err) => {
        if (cancelled) return;
        setMilestonesFailed(true);
        logToServer("history", `could not read the milestone list: ${errorMessage(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function pickRange(next: RangeWeeks) {
    setWeeks(next);
    // Private mode and a full quota both refuse: the choice then holds for this
    // visit and reverts next time.
    writeStored(RANGE_KEY, String(next));
  }

  function pickMeasure(next: TrendMeasure) {
    setMeasure(next);
    writeStored(MEASURE_KEY, next);
  }

  const sound = measure === "sound";
  /** Sound, before the saved metric is known (`soundMetricKnown`). */
  const soundHeld = sound && !soundMetricKnown;
  /** "over the last 16 weeks", or for All "over every recorded day". */
  const overSpan = weeks === "all" ? "over every recorded day" : `over the last ${weeks} weeks`;
  /** What the figure is a figure OF, for every sentence that names it. */
  const peakWhat = sound && soundMetric && !soundHeld ? `Peak ${soundMetric}` : "Peak level";
  /** The page's handler shows the choice at once and puts the old one back if the
   *  save fails; this only says so. */
  async function pickMetric(next: string) {
    if (next === soundMetric || !onSoundMetric) return;
    try {
      await onSoundMetric(next);
    } catch (err) {
      toast.error(`Couldn't save the sound metric: ${errorMessage(err)}`);
      logToServer("history", `could not save the Trends sound metric: ${errorMessage(err)}`);
    }
  }
  const dp = DECIMALS[measure];
  const pctDp = PCT_DECIMALS[measure];
  /** Counts with separators; levels to a tenth of a decibel. */
  const fmtValue = (v: number) =>
    sound ? `${atPrecision(v, dp).toFixed(dp)} dB` : atPrecision(v, dp).toLocaleString();

  // THE RANGE GOVERNS BOTH the tile's comparison basis and the chart's domain, so a
  // tile is measured against exactly the days drawn under it.
  const tiles = useMemo(
    () => typeTrends(recordings, { measure, weeks: weeksOf(weeks), clock: clock ?? undefined }),
    [recordings, measure, weeks, clock],
  );
  const ranged = useMemo(
    () => withinRange(recordings, weeksOf(weeks), measure),
    [recordings, weeks, measure],
  );

  /**
   * One colour per service type, stable across measure, range and sort. The order
   * a type is FIRST seen in decides its colour, and that order is the tiles' (by
   * the figure shown, highest first), so the weekend service leads in the lead
   * colour; sorting by id gave a church its midweek service in green. After the
   * first sighting the assignment is frozen and persisted. Types with no tile
   * under the current measure are appended, so a sound-only type still gets one.
   */
  const typeIds = useMemo(() => {
    const ordered = tiles.map((t) => t.serviceTypeId ?? "");
    const seen = new Set(ordered);
    for (const r of recordings) {
      const key = r.serviceTypeId ?? "";
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push(key);
      }
    }
    return ordered;
  }, [tiles, recordings]);
  const colorIndexes = useMemo(() => assignColorIndexes(readColorAssignment(), typeIds), [typeIds]);
  const colorOf = (key: string) => colorForIndex(colorIndexes[key] ?? 0);

  // Persist it, so the assignment survives a reload. A browser that refuses to
  // write says so on a [history] line.
  useEffect(() => {
    const err = writeColorAssignment(colorIndexes);
    if (err) logToServer("history", `could not remember the trend colors: ${err.message}`);
  }, [colorIndexes]);

  const series = useMemo<ChartSeries[]>(() => {
    const byType = new Map<string, TrendRecording[]>();
    for (const r of ranged) {
      const key = r.serviceTypeId ?? "";
      if (!byType.has(key)) byType.set(key, []);
      byType.get(key)!.push(r);
    }
    // Order decides only which line draws on top; the COLOUR does not follow it
    // (see colorIndexes).
    const order = tiles.map((t) => t.serviceTypeId ?? "").filter((k) => byType.has(k));
    for (const k of byType.keys()) if (!order.includes(k)) order.push(k);
    // A type with no reading AT ALL for the chosen sound metric keeps its LEGEND
    // entry, noted, and draws nothing: otherwise nothing says why the line is
    // missing. The test is the tile's own, `latest == null`: a type whose readings
    // are merely older than the range has a figure on its tile and no note here,
    // and with the summary unread no type is noted (the tiles say "sound
    // unavailable"). Never a type that already draws a line.
    const unread = sound && soundMetric && !soundUnavailable
      ? tiles.filter((t) => t.latest == null && !byType.has(t.serviceTypeId ?? "")).map((t) => t.serviceTypeId ?? "")
      : [];
    for (const k of unread) order.push(k);
    return order.map((key, i) => {
      const days = dailyValues(byType.get(key) ?? [], measure, clock);
      const noReading = unread.includes(key);
      return {
      id: key || "all",
      label: `${tiles.find((t) => (t.serviceTypeId ?? "") === key)?.name ?? "Services"}${noReading ? ` · ${noSound(soundMetric)}` : ""}`,
      color: colorOf(key),
      width: TREND_LINE_WIDTH,
      role: i === 0 ? "primary" : "secondary",
      // The legend IS the toggle, as on the attendance and sound charts: without
      // it a milestone scoped to one type could never be seen scoping anything.
      on: !hidden.includes(key || "all"),
      // A trend has no sampling interval to have a gap in; without this every
      // point would be its own run.
      gapMs: Infinity,
      // One node per DAY, at the figure that day is worth (DAY_FIGURE): three
      // services as three points drew a sawtooth that hid the trend. The SAME call
      // the tiles make, so the last node and the tile's number cannot differ.
      points: days.map((d) => ({ t: d.t, v: d.v })),
      // The final segment draws dashed, its node marked, while the day it runs
      // into is still going (TrendState). Off the LAST PLOTTED DAY, not the tile's
      // state: the tile falls back to an older day when today has nothing finished,
      // and reading its state here would dash a day that ended weeks ago.
      provisional: days[days.length - 1]?.provisional === true,
      format: fmtValue,
      };
    });
    // `fmtValue` is a fresh closure every render; its input is `measure`, a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ranged, tiles, hidden, measure, colorIndexes, clock, sound, soundMetric, soundUnavailable]);

  /** The tiles that are DRAWN. `hidden` keys a type by its series id (the type id,
   *  or "all" for the no-type bucket), the key the series filter uses too. */
  const shownTiles = useMemo(
    () => tiles.filter((t) => !hidden.includes(t.serviceTypeId ?? "all")),
    [tiles, hidden],
  );

  /** Where a right-click or long press landed, and which series it was on (null = the plot). */
  const [menu, setMenu] = useState<{ x: number; y: number; id: string | null } | null>(null);
  function openMenu(id: string | null, at: { x: number; y: number }) {
    setMenu({ x: at.x, y: at.y, id });
  }
  function setHidden(id: string, hide: boolean) {
    if (hidden.includes(id) === hide) return;
    const err = toggleHidden(id);
    toastStoreFailure(err);
  }
  function showAll() {
    // One write, not a loop of toggles — see `replaceHidden`.
    const err = replaceHidden([]);
    toastStoreFailure(err);
  }

  /** The menu: hide the clicked one, a tick per type, Show all. The whole list is
   *  offered whichever surface was clicked, since a 2px line is not reliably hit. */
  const menuItems = useMemo<ContextMenuItem[]>(() => {
    if (!menu) return [];
    const items: ContextMenuItem[] = [];
    const clicked = menu.id == null ? null : tiles.find((t) => (t.serviceTypeId ?? "all") === menu.id);
    if (clicked && !hidden.includes(menu.id as string)) {
      items.push({ label: `Hide ${clicked.name}`, onSelect: () => setHidden(menu.id as string, true) });
      items.push({ separator: true });
    }
    for (const t of tiles) {
      const key = t.serviceTypeId ?? "all";
      items.push({
        label: t.name,
        checked: !hidden.includes(key),
        onSelect: () => setHidden(key, !hidden.includes(key)),
      });
    }
    items.push({ separator: true });
    items.push({ label: "Show all", disabled: hidden.length === 0, onSelect: showAll });
    return items;
    // `setHidden` closes over `hidden`, which IS a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, tiles, hidden]);

  const milestones = useMemo<ChartMilestone[]>(() => {
    if (!ranged.length) return [];
    const startMs = minOf(ranged.map((r) => r.t));
    const endMs = maxOf(ranged.map((r) => r.t));
    // `seriesId` is the chart's name for `serviceTypeId`, and it is what scopes the
    // mark: a milestone against one type draws only while that type's line does,
    // in that line's colour.
    return trendMilestones(stored, ranged, { startMs, endMs }).map((m) => ({
      ...m,
      seriesId: m.serviceTypeId ?? undefined,
    }));
  }, [stored, ranged]);


  return (
    <section data-testid="history-trends" className="su-card flex flex-col gap-4 px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-baseline gap-2">
          <h3 className="text-body font-semibold text-fg">Trends</h3>
          {milestonesFailed && (
            <span data-milestones-failed className="text-caption2 text-warn-11">milestones unavailable</span>
          )}
          {sound && soundUnavailable && (
            <span data-sound-unavailable className="text-caption2 text-warn-11">sound summary unavailable</span>
          )}
        </span>
        <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Trend measure" className="flex items-center gap-1 rounded-lg border border-line p-0.5">
          {MEASURES.map((m) => (
            <button
              key={m.key}
              type="button"
              data-trend-measure={m.key}
              aria-pressed={measure === m.key}
              onClick={() => pickMeasure(m.key)}
              className={cn(
                "touch-target rounded-md px-2 py-0.5 text-caption2 transition-colors",
                measure === m.key ? "bg-fill text-fg" : "text-fg-muted hover:bg-fill hover:text-fg",
              )}
            >
              {m.label}
            </button>
          ))}
        </div>
        {/* WHICH sound reading, only under Sound and where the choice can be saved.
            The organisation's choice, not this browser's. `Select` renders a NATIVE
            <select>; `appearance-none` strips the browser's own arrow so every
            browser draws the same one, the span after it. A saved metric nothing
            carries still shows, marked by Select. */}
        {sound && onSoundMetric && !soundHeld && soundMetrics.length > 0 && (
          <span data-metric-wrap className="relative inline-block">
            <Select value={soundMetric ?? ""} onValueChange={pickMetric}>
              <SelectTrigger className="appearance-none pr-[26px] text-caption1" aria-label="Sound metric">
                {/* Only with nothing resolved: a native select with no matching
                    value shows its FIRST option as if chosen (see select.tsx). */}
                {soundMetric === null && <SelectValue placeholder="Metric" />}
              </SelectTrigger>
              <SelectContent>
                {soundMetrics.map((m) => (
                  <SelectItem key={m} value={m}>{m}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-2.5 top-1/2 -mt-1 size-[5px] rotate-45 border-b-[1.5px] border-r-[1.5px] border-fg-muted"
            />
          </span>
        )}
        <div role="group" aria-label="Trend range" className="flex items-center gap-1 rounded-lg border border-line p-0.5">
          {RANGE_WEEKS.map((w) => (
            <button
              key={w}
              type="button"
              aria-pressed={weeks === w}
              onClick={() => pickRange(w)}
              className={cn(
                "touch-target rounded-md px-2 py-0.5 font-mono text-caption2 tabular-nums transition-colors",
                weeks === w ? "bg-fill text-fg" : "text-fg-muted hover:bg-fill hover:text-fg",
              )}
            >
              {rangeLabel(w)}
            </button>
          ))}
        </div>
        </div>
      </div>

      {/* ONE ROW, TWO JOBS. At rest it says what a DAY is worth under this measure
          ("added up" against "the loudest" is the whole difference between them).
          Under the pointer it becomes the chart's readout, so nothing is laid over
          the plot. `truncate`, so it is one line in both states: a wrapped readout
          would push the plot down under the cursor. On its own row because the
          controls beside the title take that space. */}
      <p
        data-trends-subtitle
        // A POLITE LIVE REGION: in the second state its job is to answer "what is
        // under the pointer", and a screen reader never told the row changed hears
        // the at-rest sentence forever. `polite`, so announcements queue.
        role="status"
        aria-live="polite"
        className="-mt-3 truncate text-caption2 text-fg-subtle"
      >
        {hover != null ? (
          <span data-trends-readout>
            <span className="font-mono tabular-nums text-fg">{hover.time}</span>
            {/* Each type in its OWN colour (line, tile, legend swatch). Keyed by
                POSITION, not label: two types can share a name, and a duplicate
                key drops one. */}
            {hover.values.map((v, i) => (
              <span key={i} data-readout-series={v.label} style={{ color: v.color }}>
                {" · "}
                {v.label} <span className="font-mono tabular-nums">{v.value}</span>
              </span>
            ))}
          </span>
        ) : (
          <>
            {sound
              ? `${peakWhat} per service type, each day's loudest recording`
              : "Attendance per service type, each day's services added up"}
            {` · ${rangeSpan(weeks)}, drawn and compared · milestones from your list and series changes`}
          </>
        )}
      </p>

      {loading || soundHeld ? (
        // The shape of what is coming, at its size, so the card does not jump.
        <div data-trends-loading aria-busy="true" className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Skeleton className="h-[72px]" />
          </div>
          <Skeleton className="h-[190px] w-full" />
          <span className="sr-only">Loading the history</span>
        </div>
      ) : tiles.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line-strong px-4 py-8 text-center text-caption1 text-fg-muted">
          {sound && soundUnavailable
            ? "The sound summary could not be read — see the server log for the reason."
            : sound
              ? "No sound recorded yet — a trend needs at least one service with a meter running."
              : "No attendance recorded yet — a trend needs at least one service with a people counter running."}
        </p>
      ) : (
        <>
          {/* The SHOWN types only: a hidden type leaves the tiles as well as the
              plot. The legend below keeps a dimmed entry, which is how it comes back. */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {shownTiles.map((t) => (
              <ContextMenuDiv
                key={t.serviceTypeId ?? "all"}
                data-trend-tile={t.serviceTypeId ?? "all"}
                onOpenMenu={(at) => openMenu(t.serviceTypeId ?? "all", at)}
                className="flex items-center gap-3 rounded-lg border border-line bg-fill/40 px-3 py-2.5"
              >
                <Sparkline
                  values={t.recent.map((d) => d.v)}
                  color={colorOf(t.serviceTypeId ?? "")}
                  width={90}
                  height={34}
                  label={`${t.name}: ${sound ? `the loudest recording${soundMetric ? `, ${soundMetric}` : ""}` : "every service added up"} on each of the last ${t.recent.length} days it recorded`}
                />
                <div className="flex min-w-0 flex-col gap-0.5">
                {/* WHICH day: "latest day" is relative, so the date is pinned and the
                    NAME truncates, and on a narrow tile the date is lost last. */}
                <span className="flex items-baseline gap-1.5 text-caption2 text-fg-subtle">
                  <span data-trend-name className="truncate">{t.name}</span>
                  {t.latestDate && (
                    <span data-trend-latest-date className="shrink-0 tabular-nums">
                      {fmtDayShort(t.latestDate)}
                    </span>
                  )}
                </span>
                {/* WHAT the figure is, on its own line so neither the date nor the
                    name pushes it off the tile. Under Sound it names the metric. */}
                <span data-trend-what className="truncate text-caption2 text-fg-subtle">
                  {sound ? `latest day ${soundMetric ? `peak ${soundMetric}` : "peak"}` : "latest day total"}
                </span>
                <div className="flex flex-wrap items-baseline gap-2">
                  <span data-trend-latest className="font-mono text-[20px] font-medium leading-[24px] tabular-nums text-fg">
                    {t.latest == null ? "—" : fmtValue(t.latest)}
                  </span>
                  {(() => {
                    const pct = t.latestRaw != null && t.priorAverageRaw != null
                      ? pctChange(t.latestRaw, t.priorAverageRaw, dp)
                      : null;
                    // Green or red rather than the series colour, which the
                    // sparkline already carries: spent twice, the direction (the
                    // thing being read) would have no colour.
                    return pct != null ? (
                      <span
                        data-trend-change
                        className={cn("text-caption1", pct >= 0 ? "text-ok-11" : "text-danger-11")}
                      >
                        {pctLabel(pct, pctDp)}{" "}
                        {/* THE REAL number of prior SERVICES that fed the average
                            (`priorServiceCount` in trends.ts). */}
                        <span className="text-fg-subtle">vs {basisLabel(t.priorServiceCount)}</span>
                      </span>
                    ) : (
                      <span data-trend-change className="text-caption1 text-fg-subtle">
                        {/* A type with nothing under THIS measure keeps its tile and
                            says so. noPriorCaption splits the OTHER reason pct can
                            be null (a prior window pctChange refused to divide by);
                            unreachable here today, kept so the two Trends cards
                            cannot drift apart. */}
                        {t.latest != null
                          ? noPriorCaption(t.priorAverage != null)
                          // A tile with no level because the SUMMARY would not load
                          // is not a type that recorded no sound.
                          : sound
                            ? soundUnavailable
                              ? "sound unavailable"
                              : noSound(soundMetric)
                            : "no attendance recorded"}
                      </span>
                    );
                  })()}
                </div>
                </div>
              </ContextMenuDiv>
            ))}
          </div>

          <HistoryChart
            series={series}
            items={[]}
            // A trend has no service window, so nothing is hatched.
            window={{ startedAt: null, endedAt: null }}
            // A dB axis is banded as the sound chart's is: a multiple of ten wide,
            // never anchored at zero, which is not a floor a sound chart has.
            yScale={sound ? { kind: "db" } : { kind: "count", banded: true }}
            xAxis="date"
            milestones={milestones}
            // NO at-rest figures: a strip would blend across types, the statistic
            // the tiles exist to avoid. With no strip, the hover comes back here to
            // be drawn on the subtitle row (`hover` above).
            figures={[]}
            onHover={setHover}
            onToggleSeries={(id) => {
              const err = toggleHidden(id);
              toastStoreFailure(err);
            }}
            onSeriesMenu={openMenu}
            ariaLabel={
              sound
                ? `${peakWhat}: the loudest recording of each day ${overSpan}`
                : `Each day's services added up ${overSpan}`
            }
            emptyNote={
              sound
                ? `${noSound(soundMetric).replace(/^n/, "N")} in this range — try a longer one.`
                : "No recordings in this range — try a longer one."
            }
          />
        </>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />}
    </section>
  );
}
