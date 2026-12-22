// history-chart.tsx — one chart for every History surface.
//
// Attendance and Sound are two configurations of this component, and the trends
// chart on All services will be a third. What it draws:
//
//   stat strip        the section header — at rest, on hover, or LIVE
//   plot              one line per series, no plot-area fill, hatched outside
//                     the service window
//   item lane         two rows of plan-item blocks on the same x scale
//
// Everything is theme tokens; there is no colour literal in this file. Type is
// IBM Plex Sans for prose and Plex Mono for every number and axis label.
//
// WHAT IS NOT UNIT-TESTED HERE, AND WHY. jsdom lays nothing out: every element
// reports offsetWidth 0, getBoundingClientRect() is all zeros, and no stylesheet
// is loaded, so a test cannot see a hatch on the wrong rect, a label that
// overflows its block, or a 20px value that came out 13px. Those were checked in
// a headless browser against a real record (see the PR). The tests below cover
// what is arithmetic (geometry.ts, lane.ts) and what is structural (which
// elements exist, that the path element survives a live append).

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { cn } from "../../../lib/cn";
import { useContextMenuTrigger } from "../../../components/ui/context-menu-trigger";
import { prefersReducedMotion } from "../../../lib/reduced-motion";
import { zonedParts } from "@main/services/app-timezone";
import { displayTimeZone, formatClock, formatDate } from "../../../lib/clock-format";
import { useServerNow } from "../../../lib/server-clock";
import { chartWidth, useElementSize } from "../../../lib/use-element-size";
import { fmtDur } from "../overview-data";
import {
  areaPathD,
  dateTicks,
  linePathD,
  nearestIndex,
  nearestNodeT,
  niceAxis,
  splitRuns,
  tenMinuteDomainEnd,
  ticksByDay,
  timeTicks,
  type ChartPoint,
  type ChartSeries,
  type YScale,
} from "./geometry";
import { laneLabel, laneSegments, segmentAt, type LaneItem, type LaneSegment } from "./lane";
import { makeTextMeasurer } from "./measure-text";
import { StatStrip, type StatFigure, type StripHover } from "./stat-strip";
import { useLatestRef } from "../../../lib/use-latest-ref";
import { maxOf, minOf } from "../../../lib/extent";

/** Sampling gap past which the line breaks rather than spanning the silence. */
const GAP_MS = 3 * 60_000;

/** The width below which the lane keeps only its in-service row and labels drop
 *  to rundown numbers. Tailwind's `sm` is 640; this is the chart's own floor,
 *  named in the spec, and it is about how much room a BLOCK has, not the page. */
const NARROW_PX = 600;

const LANE_FONT = "500 11px \"IBM Plex Mono\", ui-monospace, monospace";

/**
 * A dated mark under the x axis: a triangle, a dashed guide up the plot, and a
 * label when there is room for one.
 *
 * ONLY the Trends chart passes these. A single service's chart never carries a
 * milestone — "we moved to two services" is a statement about the history, not
 * about the 9 o'clock on the 13th, and drawing it across one morning's plot
 * would read as something that happened during that service.
 */
export interface ChartMilestone {
  id: string;
  /** Epoch ms. */
  t: number;
  label: string;
  /** The operator's own entry, or one derived from a series title changing.
   *  Both draw identically; the hover label says which. */
  kind: "operator" | "series";
  /**
   * The `ChartSeries.id` this mark belongs to, or absent for one that belongs to
   * every series.
   *
   * A scoped mark is drawn ONLY while its series is, and takes that series'
   * colour rather than the neutral one. "Moved to two services" against the
   * Weekend line is a statement about the weekend; left drawn after the operator
   * switched the Weekend series off, it reads as a statement about whatever is
   * still on screen. An unscoped mark stays neutral, because a colour would
   * claim a series it does not have.
   */
  seriesId?: string | null;
}

export interface HistoryChartProps {
  /** Drawn back to front; the primary series draws last and on top. */
  series: ChartSeries[];
  items: LaneItem[];
  /** The service proper. Outside it the plot is hatched. */
  window: { startedAt: string | null; endedAt: string | null };
  yScale: YScale;
  /** At-rest figures, already formatted, in the operator's chosen order. */
  figures: StatFigure[];
  /** True while the record is still open. Turns on the live edge and the strip's
   *  LIVE state, and makes the current item's block grow. */
  live?: boolean;
  /** The Customize trigger. Rendered at the strip's right end. */
  customize?: React.ReactNode;
  /** Names the plot for a screen reader. */
  ariaLabel: string;
  /** What to say when there is nothing to draw. The default assumes a service
   *  that has not recorded yet; a caller whose emptiness has another cause —
   *  no metric chosen — says so instead of letting the wrong sentence stand. */
  emptyNote?: string;
  /** Makes the legend a toggle. Wire it to the SAME handler Customize uses, so
   *  the two controls over one choice cannot disagree. */
  onToggleSeries?: (id: string) => void;
  /** Test seam: the wall clock the live edge and a live item's block run to. */
  nowMs?: number;
  /**
   * What the x axis counts. `clock` (the default) is one service, labelled in
   * times of day; `date` is weeks or a year of recordings, labelled in dates.
   *
   * Not inferred from the domain's width: a very long single service and a very
   * short trend range overlap, and an axis that guesses would relabel itself on
   * a record somebody had corrected the times of.
   */
  xAxis?: "clock" | "date";
  /** Dated marks under the axis. See ChartMilestone. */
  milestones?: ChartMilestone[];
  /**
   * A right-click or a long press on a legend entry, or on the plot itself.
   *
   * `id` is the series the entry names, or null for the plot — where a 2px line
   * is not something a pointer reliably lands on, so the menu is offered for
   * the chart as a whole and lists every series rather than guessing which one
   * was aimed at.
   */
  onSeriesMenu?: (id: string | null, at: { x: number; y: number }) => void;
  /**
   * Whether an item's `peakLabel` draws its tick on the lane. Default true.
   *
   * A chart whose items carry no `peakLabel` never draws one whatever this
   * says, so only the sound chart has anything to turn off.
   */
  peakMarks?: boolean;
  /**
   * Take the hovered instant and draw it YOURSELF, instead of the chart drawing
   * a stat strip at all.
   *
   * For a chart with no at-rest figures, where a strip is empty until the
   * pointer arrives: in flow that is a void the height of a figure, and out of
   * flow it is a box laid over the top of the plot — which is in front of the
   * line exactly where the line is highest. A caller that already has a line of
   * its own to lend takes the readout instead. Called with null when the
   * pointer leaves, and again when the chart unmounts.
   *
   * Only the Trends card passes it, and passing it is what removes the strip:
   * a chart cannot both hand the hover over and print it.
   */
  onHover?: (hover: StripHover | null) => void;
}

const PAD_L = 44;
const PAD_R = 14;
const PAD_T = 12;
const PLOT_H = 150;
const AXIS_H = 16;
const LANE_ROW_H = 16;
const LANE_GAP = 3;
/** The milestone band: a 6px triangle, then the label under it. */
const MARK_BAND_H = 24;
/** The item-peak row above the plot: a 10px downward triangle with 4px above it,
 *  so the row is 14px taller than the plot's own top pad. */
const PEAK_ROW_H = 14;
const PEAK_ROW_TOP = 4;
const PEAK_TRI_W = 12;
const PEAK_TRI_H = 10;
/** The hover column on a peak's line, and how far below the peak point it runs. */
const PEAK_HIT_W = 10;
const PEAK_HIT_BELOW = 4;

export function HistoryChart({
  series,
  items,
  window: serviceWindow,
  yScale,
  figures,
  live = false,
  customize,
  ariaLabel,
  emptyNote,
  onToggleSeries,
  nowMs,
  xAxis = "clock",
  milestones,
  peakMarks = true,
  onSeriesMenu,
  onHover,
}: HistoryChartProps) {
  const uid = useId().replace(/[^a-zA-Z0-9-]/g, "");
  const hostRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  // The plot's menu, and the empty note's in its place: one at a time is on the page.
  const { cancel: _cancelPlotPress, ...plotMenu } = useContextMenuTrigger((at) => onSeriesMenu?.(null, at));
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [hoverRow, setHoverRow] = useState<"plot" | "pre" | "service" | null>(null);
  /** Which milestone the pointer is on, if any. Its own state rather than part
   *  of `hoverX`: the marks sit BELOW the plot, where the plot's own pointer
   *  handler has already decided there is nothing under the cursor. */
  const [hoverMark, setHoverMark] = useState<string | null>(null);
  /** The item whose peak the pointer is on (its triangle or the column down to
   *  the peak point), and the one whose triangle has keyboard focus. Their own
   *  state for the same reason as `hoverMark`: the triangle sits above the plot,
   *  outside what the plot's pointer handler reads. */
  const [hoverPeak, setHoverPeak] = useState<string | null>(null);
  const [focusPeak, setFocusPeak] = useState<string | null>(null);

  // 1 unit = 1 px: the SVG's viewBox tracks the measured container width rather
  // than a fixed 600, so a measured label width in CSS px can be compared
  // directly against a segment's width in plot units. With a fixed viewBox the
  // two differ by the scale factor and the label rule silently drifts with the
  // window size.
  // jsdom reports 0 for every box; keep the default rather than collapsing the chart to nothing.
  const width = chartWidth(useElementSize(hostRef).w);

  const narrow = width < NARROW_PX;
  const reduced = prefersReducedMotion();

  const W = width;
  const plotX0 = PAD_L;
  const plotX1 = W - PAD_R;
  /** What is actually drawn. `series` is the whole offering — see ChartSeries.on. */
  const shown = useMemo(() => series.filter((s) => s.on !== false), [series]);
  // The peak row is reserved only when a peak triangle will be drawn, so every
  // other chart keeps exactly the height it had. Everything below derives from
  // `plotY0`, which is what keeps the hover rows honest.
  const peakPoints = useMemo(() => {
    if (!peakMarks) return [];
    const primary = shown.find((s) => s.role === "primary");
    if (!primary) return [];
    const out: { item: LaneItem; t: number; v: number }[] = [];
    for (const item of items) {
      if (!item.peakLabel || item.peakAt == null) continue;
      const p = primary.points.find((q) => q.t === item.peakAt);
      if (p) out.push({ item, t: p.t, v: p.v });
    }
    return out;
  }, [peakMarks, shown, items]);
  const hiddenNote = hiddenLinesNote(series, shown, Boolean(customize));
  const peakRowH = peakPoints.length ? PEAK_ROW_H : 0;
  const plotY0 = PAD_T + peakRowH;
  const plotY1 = plotY0 + PLOT_H;
  const marks = milestones ?? [];
  // The milestone band sits between the axis and the item lane, so a chart that
  // has both keeps them apart. A chart with no milestones loses the band
  // entirely rather than carrying 24px of empty height.
  const markY0 = plotY1 + AXIS_H;
  const markBandH = marks.length ? MARK_BAND_H : 0;
  const laneY0 = markY0 + markBandH;

  const all = useMemo(() => shown.flatMap((s) => s.points), [shown]);
  const axis = useMemo(() => niceAxis(all.map((p) => p.v), yScale), [all, yScale]);

  const firstT = all.length ? minOf(all.map((p) => p.t)) : NaN;
  const lastT = all.length ? maxOf(all.map((p) => p.t)) : NaN;
  const now = useWallClock(live, nowMs);
  // A live record's right edge is the clock, not the newest sample: a service
  // whose counter has been quiet for two minutes should show two minutes of
  // empty axis, not stop time.
  const rightT = live ? Math.max(lastT, now) : lastT;
  const targetEnd = Number.isFinite(firstT) ? (live ? tenMinuteDomainEnd(firstT, rightT) : rightT) : NaN;
  const domainEnd = useEasedValue(targetEnd, live && !reduced ? EASE_MS : 0);
  const domainStart = firstT;
  const span = domainEnd - domainStart || 1;

  const xOf = (t: number) => plotX0 + ((t - domainStart) / span) * (plotX1 - plotX0);
  const yOf = (v: number) => plotY1 - ((v - axis.lo) / (axis.hi - axis.lo || 1)) * PLOT_H;
  const project = (p: ChartPoint) => ({ x: xOf(p.t), y: yOf(p.v) });

  /** Marks actually drawn: inside the domain, and — for a scoped one — only
   *  while the series it belongs to is on. Hoisted out of the render so the
   *  "room before the next mark" rule measures against the next DRAWN mark
   *  rather than the next one in the list, which may not be on screen. */
  const drawnMarks = marks.filter((m) => {
    const x = xOf(m.t);
    if (!Number.isFinite(x) || x < plotX0 || x > plotX1) return false;
    return !m.seriesId || shown.some((s) => s.id === m.seriesId);
  });

  const measure = useMemo(() => makeTextMeasurer(LANE_FONT), []);
  /** Which marks get WORDS. The rest are a triangle and a hover — see
   *  keepMilestoneLabels. */
  const labelledMarks = keepMilestoneLabels(drawnMarks, {
    xOf: (i) => xOf(drawnMarks[i].t),
    measure,
    plotX1,
  });
  const axisTicks = useMemo(
    () => (xAxis === "date" ? dateTicks(domainStart, domainEnd) : timeTicks(domainStart, domainEnd)),
    [domainStart, domainEnd, xAxis],
  );
  /**
   * A tick's words. Dates on a trend, times of day on a service.
   *
   * THE YEAR APPEARS once the domain crosses one, which the All range routinely
   * does: "Sep 20" beside "Sep 20" a year apart is two identical labels on one
   * axis, and a reader has nothing to tell them apart with.
   */
  // All in the APP's zone, the one the ticks are placed in: a label read in the
  // browser's zone names the wrong day (or year) whenever the two disagree.
  const spansYears = Number.isFinite(domainStart) && Number.isFinite(domainEnd)
    && zonedParts(domainStart, displayTimeZone()).year !== zonedParts(domainEnd, displayTimeZone()).year;
  // A clock axis stepped in whole days (a record that ran on for days) names
  // the day: "00:00" under every tick says nothing.
  const axisText = (t: number) =>
    xAxis === "date"
      ? formatDate(t, spansYears ? { month: "short", year: "numeric" } : { month: "short", day: "numeric" })
      : ticksByDay(domainEnd - domainStart) ? formatDate(t, { month: "short", day: "numeric" }) : formatClock(t);

  const labelledTicks = useMemo(
    () => keepAxisLabels(axisTicks, { xOf, text: axisText, measure, plotX0, plotX1 }),
    // `xOf` and `axisText` are fresh closures every render; what they depend on
    // is the domain, the plot's width and which axis this is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [axisTicks, domainStart, domainEnd, plotX0, plotX1, xAxis, measure],
  );
  const segments = useMemo(
    () =>
      Number.isFinite(domainStart)
        ? laneSegments(items, {
          domainStartMs: domainStart,
          domainEndMs: domainEnd,
          liveEdgeMs: live ? Math.min(now, domainEnd) : domainEnd,
          plotX0,
          plotX1,
        })
        : [],
    [items, domainStart, domainEnd, live, now, plotX0, plotX1],
  );

  /**
   * Where each row starts, once overlapping items have been stacked.
   *
   * The PRE row's extra lanes push the service row down. Without that they
   * collide: a pre item in lane 1 and an in-service item in lane 0 both land on
   * line 1 and draw on top of each other — which is the exact invisibility the
   * stacking was added to fix, moved one row over. Seen on the 17 Sep record,
   * where "10 min Warning" (pre, lane 1) sat underneath "VIDEO: Pre-roll".
   */
  const lastLaneIn = (row: "pre" | "service") =>
    segments.reduce((m, seg) => (seg.row === row ? Math.max(m, seg.lane) : m), -1);
  const preLines = narrow ? 0 : lastLaneIn("pre") + 1;
  // The service row keeps its line even when no pre item was recorded, so the
  // lane sits where it does on every other service.
  const serviceLine = narrow ? 0 : Math.max(1, preLines);
  const laneLines = serviceLine + Math.max(1, lastLaneIn("service") + 1);
  const H = laneY0 + laneLines * LANE_ROW_H + (laneLines - 1) * LANE_GAP + 4;

  // The service window's hatch bands.
  const wStart = serviceWindow.startedAt ? Date.parse(serviceWindow.startedAt) : NaN;
  const wEnd = serviceWindow.endedAt ? Date.parse(serviceWindow.endedAt) : NaN;
  const clampX = (x: number) => Math.min(plotX1, Math.max(plotX0, x));
  const bandX0 = Number.isFinite(wStart) ? clampX(xOf(wStart)) : null;
  const bandX1 = Number.isFinite(wEnd) ? clampX(xOf(wEnd)) : null;
  const hasPre = bandX0 != null && bandX0 > plotX0 + 1;
  const hasPost = bandX1 != null && bandX1 < plotX1 - 1;

  // ── Hover ──
  const pointerT = hoverX != null && Number.isFinite(domainStart)
    ? domainStart + ((hoverX - plotX0) / (plotX1 - plotX0)) * span
    : null;
  // A peak under the pointer wins; focus answers only while the pointer is off
  // the plot. A click on a triangle leaves it focused, and it must not hold the
  // readout once the pointer is somewhere else.
  const activePeakKey = hoverX != null ? hoverPeak : focusPeak;
  const activePeak = peakPoints.find((p) => peakKey(p.item) === activePeakKey) ?? null;
  /**
   * The instant the pointer's readout is ABOUT.
   *
   * On a DATE axis it is snapped to the nearest drawn node, because the label
   * there is a calendar day and the pointer lands wherever it lands: hovering
   * sixteen weeks of Sundays answered "Feb 3" — a Tuesday nothing was recorded
   * on — beside Feb 1's figure. A date on screen must be a day something
   * happened.
   *
   * Left alone on a CLOCK axis. One service's samples are thirty seconds apart,
   * so the pointer is already on one, and snapping a crosshair that follows the
   * cursor across an hour would make it stutter for no gain.
   */
  const snappedT = pointerT != null && xAxis === "date" ? nearestNodeT(shown, pointerT) ?? pointerT : pointerT;
  /** The instant the readout is about: a peak's own, or the pointer's. */
  const hoverT = activePeak ? activePeak.t : snappedT;
  /** Where the crosshair stands. One expression with `snappedT`, so the line, the
   *  date and the figures cannot come apart. A peak draws its own line instead. */
  const pointerCrosshairX = snappedT != null && Number.isFinite(snappedT) ? xOf(snappedT) : hoverX;
  const crosshairX = activePeak ? null : pointerCrosshairX;
  const hoveredSegment: LaneSegment | null =
    hoverX != null && hoverRow && hoverRow !== "plot" ? segmentAt(segments, hoverX, hoverRow) : null;
  /** The item the readout describes: the peak under the pointer or focus, or
   *  the item block the pointer is on. */
  const litItem = activePeak?.item ?? hoveredSegment?.item ?? null;
  /** The peak whose line is drawn: that item's. */
  const litPeakKey = litItem ? peakKey(litItem) : null;
  const stripItem = (it: LaneItem) => {
    const peak = peakPoints.find((p) => peakKey(p.item) === peakKey(it));
    return {
      number: it.sequence + 1,
      title: it.title || "Untitled",
      ran: fmtDur(it.actualSec),
      planned: fmtDur(it.plannedSec),
      peak: it.peakLabel ?? null,
      when: peak ? formatClock(peak.t, { seconds: true }) : null,
    };
  };
  const hoverValues = hoverT == null
    ? []
    : shown.flatMap((s) => {
      const i = nearestIndex(s.points, hoverT);
      if (i < 0) return [];
      return [{ label: s.label, value: fmt(s, s.points[i].v), color: s.color }];
    });
  const hoverStrip: StripHover | null = hoverT == null
    ? null
    : {
      // `axisText`, which is what the AXIS under the pointer is labelled in —
      // a time of day on a service's chart, a date on a trend's. It was
      // `formatClock` whatever the axis, so hovering sixteen weeks of Sundays
      // answered "2:32 pm", a reading of a scale this chart does not have.
      time: axisText(hoverT),
      values: hoverValues,
      item: litItem ? stripItem(litItem) : null,
    };
  const liveStrip = live && all.length
    ? {
      time: axisText(lastT),
      values: shown.flatMap((s) => {
        const last = s.points[s.points.length - 1];
        return last ? [{ label: s.label, value: fmt(s, last.v), color: s.color }] : [];
      }),
    }
    : null;

  /**
   * Hand the hovered instant to a caller that draws it ITSELF, instead of
   * drawing a strip.
   *
   * The Trends card puts it on its own subtitle line, where it replaces a
   * sentence rather than covering the plot: a readout laid over the top of the
   * chart hid the line exactly where a line is highest, which is the part a
   * pointer there is asking about, and no amount of narrowing or transparency
   * stopped it being in front of the data.
   *
   * From an EFFECT, keyed on the readout's CONTENT: calling a parent's setState
   * during this component's render is a React warning, and `hoverStrip` is a
   * fresh object every render, so depending on it directly would fire on every
   * one of them.
   */
  // Nothing to report when nobody asked, so the two service-page charts — which
  // draw a strip and pass no `onHover` — never pay for the serialisation below.
  const reportedHover = onHover && all.length ? hoverStrip : null;
  const hoverKey = reportedHover ? JSON.stringify(reportedHover) : "";
  const onHoverRef = useLatestRef(onHover);
  useEffect(() => {
    onHoverRef.current?.(reportedHover);
    // `reportedHover` is rebuilt every render; `hoverKey` is what is IN it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoverKey]);
  // A chart that goes away leaves no readout behind it. Without this the card
  // keeps whatever was last under the pointer, as a sentence that has lost the
  // thing it was describing.
  useEffect(() => () => onHoverRef.current?.(null), [onHoverRef]);

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const svg = svgRef.current;
    if (!svg) return;
    const r = svg.getBoundingClientRect();
    if (r.width === 0) return;
    const x = ((e.clientX - r.left) / r.width) * W;
    const y = ((e.clientY - r.top) / r.height) * H;
    if (x < plotX0 || x > plotX1) {
      setHoverX(null);
      setHoverRow(null);
      setHoverPeak(null);
      return;
    }
    // A peak's column — its triangle and the line down to just below the peak
    // point — answers for the item, ahead of the plot's own moment readout.
    const onPeak = peakPoints
      .filter((p) => Math.abs(x - xOf(p.t)) <= PEAK_HIT_W / 2 && y >= PEAK_ROW_TOP && y <= yOf(p.v) + PEAK_HIT_BELOW)
      .sort((a, b) => Math.abs(x - xOf(a.t)) - Math.abs(x - xOf(b.t)))[0];
    setHoverPeak(onPeak ? peakKey(onPeak.item) : null);
    setHoverX(x);
    setHoverRow(
      y <= plotY1 ? "plot"
      : !narrow && y < laneY0 + LANE_ROW_H ? "pre"
      : "service",
    );
  }

  /**
   * The legend, built once and rendered in BOTH branches.
   *
   * The empty branch used to drop it, and the legend is the only way a series
   * comes back: switching every series off left a note saying there was
   * nothing to draw and no control anywhere on the page that could undo it.
   */
  const legend = (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption2 text-fg-muted">
      {series.map((s) => {
        const on = s.on !== false;
        // The swatch IS the line — a 2px rule in the series colour, dashed when
        // the line is. A filled dot for the solid series and a rule for the
        // dashed one were two different kinds of mark for two lines, and on the
        // trend chart, where every series is a solid line of the same weight, a
        // row of identical dots said nothing about which line was which.
        const swatch = (
          <span
            className={cn("inline-block w-3.5 border-t-2", s.dashed && "border-dashed")}
            style={{ borderColor: s.color }}
          />
        );
        if (!onToggleSeries) {
          return (
            <span key={s.id} className="inline-flex items-center gap-1.5">{swatch}{s.label}</span>
          );
        }
        return (
          <LegendToggle
            key={s.id}
            id={s.id}
            on={on}
            onToggle={onToggleSeries}
            onMenu={onSeriesMenu}
          >
            {swatch}
            {s.label}
          </LegendToggle>
        );
      })}
      {/* The peak triangle, NAMED: the first thing anybody asked about the sound
          chart was what its mark was. The swatch is the mark itself, in the
          primary series' colour. */}
      {peakPoints.length > 0 && (
        <span data-legend-peak-mark className="inline-flex items-center gap-1.5">
          <svg width="12" height="9" viewBox="0 0 12 9" aria-hidden="true">
            <path d="M0 0H12L6 9Z" fill={primarySeriesColor(shown)} />
          </svg>
          Item peak
        </span>
      )}
      {(hasPre || hasPost) && (
        <span className="inline-flex items-center gap-1.5">
          <span
            className="inline-block size-2.5 rounded-[2px] border border-line-strong"
            style={{ backgroundImage: "repeating-linear-gradient(45deg, var(--color-line) 0 1px, transparent 1px 3px)" }}
          />
          Before / after service
        </span>
      )}
      {/* What the triangles under the axis are. Each is 8px of glyph carrying
          the only copy of a sentence; without this the chart had a row of
          unexplained marks on it. Pushed to the right end, away from the series
          entries, because it names a mark rather than a line. */}
      {marks.length > 0 && (
        <span data-legend-milestones className="ml-auto text-fg-subtle">
          ▲ milestone · hover for the label
        </span>
      )}
    </div>
  );

  if (!all.length) {
    return (
      // THE REF GOES ON BOTH BRANCHES.
      //
      // The width measurement (useElementSize) runs once, on mount, and returns early when the host
      // is not there. This branch used to render without the ref, so a section
      // whose data arrives AFTER the first paint — the sound chart, which fetches
      // its series — mounted empty, the observer was never attached, and the
      // chart stayed at its 640px default: a half-width plot letterboxed in the
      // middle of a 1,256px card, for the rest of the page's life.
      <div className="flex flex-col gap-3" ref={hostRef}>
        {!onHover && <StatStrip figures={figures} hover={null} live={null} right={customize} />}
        <div
          className="rounded-lg border border-dashed border-line-strong px-4 py-10 text-center text-caption1 text-fg-muted"
          {...(onSeriesMenu ? plotMenu : {})}
        >
          {hiddenNote ?? emptyNote ?? "Nothing recorded yet — the chart fills in as the service runs."}
        </div>
        {legend}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3" ref={hostRef}>
      {/* No strip at all when the caller is drawing the readout itself — see
          `onHover`. An empty one in flow is a void the height of a figure. */}
      {!onHover && <StatStrip figures={figures} hover={hoverStrip} live={liveStrip} right={customize} />}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        height={H}
        className="block select-none"
        role="img"
        aria-label={ariaLabel}
        // The drawn x domain, so a test can assert the ten-minute stepping
        // directly. Reading it off the axis LABELS does not work: the last tick
        // is the last half-hour INSIDE the domain, which does not move when the
        // domain does, and a guard over it passes on a chart that tracks every
        // sample.
        data-domain-end={Number.isFinite(domainEnd) ? Math.round(domainEnd) : undefined}
        {...(onSeriesMenu ? plotMenu : {})}
        onPointerMove={(e) => {
          plotMenu.onPointerMove(e);
          onMove(e);
        }}
        onPointerLeave={() => {
          setHoverX(null);
          setHoverRow(null);
          setHoverPeak(null);
        }}
      >
        <defs>
          {/* 45° hatch for the time outside the service window. A pattern, not a
              flat tint: a tint reads as "dimmed data", a hatch reads as "not the
              service". */}
          <pattern id={`${uid}-hatch`} width={6} height={6} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1={0} y1={0} x2={0} y2={6} stroke="var(--color-line)" strokeWidth={1} />
          </pattern>
          {shown.filter((s) => s.fill).map((s) => (
            <linearGradient key={s.id} id={`${uid}-fill-${s.id}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity={0.22} />
              <stop offset="100%" stopColor={s.color} stopOpacity={0.02} />
            </linearGradient>
          ))}
        </defs>

        {/* Grid at the y ticks. No plot-area fill — the plot's background is the
            card's, so two charts stacked read as one surface. */}
        {axis.ticks.map((t) => (
          <g key={t}>
            <line
              x1={plotX0}
              y1={yOf(t)}
              x2={plotX1}
              y2={yOf(t)}
              stroke="var(--color-line)"
              strokeWidth={1}
              opacity={0.7}
              vectorEffect="non-scaling-stroke"
            />
            <text x={plotX0 - 8} y={yOf(t) + 4} textAnchor="end" className="fill-fg-subtle font-mono text-[11px] tabular-nums">
              {axisLabel(t, yScale)}
            </text>
          </g>
        ))}

        {hasPre && (
          <rect
            data-hatch="pre"
            x={plotX0}
            y={plotY0}
            width={(bandX0 as number) - plotX0}
            height={PLOT_H}
            fill={`url(#${uid}-hatch)`}
          />
        )}
        {hasPost && (
          <rect
            data-hatch="post"
            x={bandX1 as number}
            y={plotY0}
            width={plotX1 - (bandX1 as number)}
            height={PLOT_H}
            fill={`url(#${uid}-hatch)`}
          />
        )}
        {hasPre && (
          <line x1={bandX0 as number} y1={plotY0} x2={bandX0 as number} y2={plotY1} stroke="var(--color-line-strong)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        )}
        {hasPost && (
          <line x1={bandX1 as number} y1={plotY0} x2={bandX1 as number} y2={plotY1} stroke="var(--color-line-strong)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        )}

        {/* Series. Every path is keyed by series id and run index and NEVER by
            sample count, so appending a sample updates `d` on the element that is
            already there instead of replacing it — see history-chart-live.test.tsx. */}
        {shown.map((s) => {
          // A PROVISIONAL last point comes off the solid line and is drawn as
          // its own dashed segment below, so every earlier stretch stays solid.
          // `s.points` is left whole: hover still reads the nearest sample from
          // it, and the readout must be able to answer about the day in progress.
          const drawn = s.provisional && s.points.length > 1 ? s.points.slice(0, -1) : s.points;
          const runs = s.runs ?? splitRuns(drawn, s.gapMs ?? GAP_MS);
          return (
            <g key={s.id} data-series={s.id}>
              {s.fill
                && runs.map((run, i) => (
                  <path
                    key={`a${i}`}
                    data-series-area={s.id}
                    d={areaPathD(run, project, plotY1)}
                    fill={`url(#${uid}-fill-${s.id})`}
                  />
                ))}
              {runs.map((run, i) => (
                <path
                  key={`l${i}`}
                  data-series-line={s.id}
                  d={linePathD(run, project)}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={seriesLineWidth(s)}
                  strokeDasharray={s.dashed ? "4 3" : undefined}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
            </g>
          );
        })}

        {/* The segment into a day that has not finished, and its node.
            One CHILD COMPONENT per series because it holds a hook — the value
            eases toward each new reading instead of stepping to it. */}
        {shown.map((s) =>
          s.provisional && s.points.length >= 2
            ? <ProvisionalTail key={`${s.id}-prov`} series={s} xOf={xOf} yOf={yOf} reduced={reduced} />
            : null,
        )}

        {/* The stretch that just arrived, drawn in over 200ms on top of the line
            it is already part of.
            A SEPARATE element on purpose. Animating the series path itself would
            mean restarting a CSS animation on an element React is deliberately
            keeping — and a keyed remount to force the restart is exactly the
            thing the live guard exists to prevent. This one is keyed by the
            newest sample's timestamp, so it remounts (and replays) per append
            and takes the persistent path with it nowhere. */}
        {live && !reduced && shown.map((s) => {
          const n = s.points.length;
          if (n < 2) return null;
          const tail = s.points.slice(n - 2);
          return (
            <path
              key={`${s.id}-in-${tail[1].t}`}
              data-series-draw-in={s.id}
              d={linePathD(tail, project)}
              fill="none"
              stroke={s.color}
              strokeWidth={seriesLineWidth(s)}
              strokeLinecap="round"
              pathLength={1}
              vectorEffect="non-scaling-stroke"
              className="su-history-draw-in"
            />
          );
        })}

        {/* Live edge: a 4px dot at the newest sample of the primary series. */}
        {live && (() => {
          const primary = shown.find((s) => s.role === "primary") ?? shown[0];
          const last = primary?.points[primary.points.length - 1];
          if (!last) return null;
          return (
            <circle
              data-live-edge=""
              cx={xOf(last.t)}
              cy={yOf(last.v)}
              r={4}
              fill={primary.color}
              className={reduced ? undefined : "su-history-pulse"}
            />
          );
        })()}

        {/* Time axis. Ticks on the clock's own half-hours (ten minutes on a
            short domain), not just the two ends — two labels two hours apart
            say nothing about where in the service a bump happened. A label that
            would hang off either edge is dropped; its tick stays. */}
        {axisTicks.map((t) => {
          const x = xOf(t);
          const label = axisText(t);
          const fits = labelledTicks.has(t);
          return (
            <g key={t} data-axis-tick={t}>
              <line
                x1={x}
                y1={plotY1}
                x2={x}
                y2={plotY1 + 4}
                stroke="var(--color-line-strong)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
              {fits && (
                <text
                  x={x}
                  y={plotY1 + 14}
                  textAnchor="middle"
                  data-axis-label={t}
                  className="fill-fg-subtle font-mono text-[11px] tabular-nums"
                >
                  {label}
                </text>
              )}
            </g>
          );
        })}
        {/* A domain too short for even one tick still says when it was. */}
        {axisTicks.length === 0 && (
          <text x={plotX0} y={plotY1 + 14} data-axis-label="start" className="fill-fg-subtle font-mono text-[11px] tabular-nums">
            {axisText(domainStart)}
          </text>
        )}

        {/* Item lane. */}
        {segments.filter((s) => s.visible && (!narrow || s.row === "service")).map((seg, i) => {
          const row = (seg.row === "pre" && !narrow ? 0 : serviceLine) + seg.lane;
          const y = laneY0 + row * (LANE_ROW_H + LANE_GAP);
          const w = Math.max(0, seg.x1 - seg.x0);
          const label = narrow
            ? numberOnly(seg, w, measure)
            : laneLabel(seg.item, w, measure);
          const hovered = hoveredSegment?.item.itemId === seg.item.itemId
            && hoveredSegment?.item.sequence === seg.item.sequence;
          const outline = seg.row === "pre";
          return (
            <g key={`${seg.item.itemId}-${seg.item.sequence}-${i}`} data-lane-row={seg.row}>
              <rect
                data-lane-segment={seg.item.itemId}
                x={seg.x0}
                y={y}
                width={w}
                height={LANE_ROW_H}
                rx={3}
                fill={outline ? "transparent" : "var(--color-fill)"}
                stroke={hovered ? "var(--color-accent)" : "var(--color-line-strong)"}
                strokeWidth={hovered ? 1.5 : 1}
                vectorEffect="non-scaling-stroke"
                strokeDasharray={outline ? "3 2" : undefined}
              />
              {label.kind !== "none" && (
                <text
                  x={seg.x0 + 6}
                  y={y + 11}
                  data-lane-label={label.kind}
                  className={cn(
                    "text-[11px]",
                    label.kind === "number" ? "font-mono tabular-nums fill-fg-subtle" : "fill-fg-muted",
                  )}
                >
                  {label.text}
                </text>
              )}
            </g>
          );
        })}

        {/* Milestones. A dashed guide up the plot, a triangle under the axis,
            and a label only when one fits in the gap to the next mark — a
            label is never clipped and never overprints its neighbour. The
            <title> carries the full one, so hovering answers for the marks that
            could not be labelled as well as the ones that could. */}
        {drawnMarks.map((m) => {
          const x = xOf(m.t);
          // Whole label or none — see keepMilestoneLabels.
          const label = labelledMarks.has(m.id) ? m.label : "";
          const active = hoverMark === m.id;
          // A scoped mark takes its series' colour, so which line it is about is
          // readable without hovering it. An unscoped one stays neutral: a
          // colour would claim a series it does not have.
          const own = m.seriesId ? shown.find((s) => s.id === m.seriesId)?.color : undefined;
          const resting = own ?? "var(--color-fg-muted)";
          const restingGuide = own ?? "var(--color-line-strong)";
          return (
            <g
              key={m.id}
              data-milestone={m.id}
              data-milestone-kind={m.kind}
              data-milestone-series={m.seriesId ?? undefined}
              // Focusable, with the full label as its name. The triangle is 8px
              // of glyph carrying the only copy of a sentence; reachable by
              // pointer alone it was unreadable to a keyboard and to a screen
              // reader, whatever the <title> said.
              role="button"
              tabIndex={0}
              aria-label={m.label}
              onPointerEnter={() => setHoverMark(m.id)}
              onPointerLeave={() => setHoverMark((cur) => (cur === m.id ? null : cur))}
              onFocus={() => setHoverMark(m.id)}
              onBlur={() => setHoverMark((cur) => (cur === m.id ? null : cur))}
              className="focus-visible:outline-none"
            >
              <title>{m.label}</title>
              <line
                x1={x}
                y1={plotY0}
                x2={x}
                y2={plotY1}
                stroke={active ? "var(--color-accent)" : restingGuide}
                strokeWidth={1}
                strokeDasharray="3 4"
                pointerEvents="none"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={`M${x - 4},${markY0 + 6}L${x + 4},${markY0 + 6}L${x},${markY0}Z`}
                fill={active ? "var(--color-accent)" : resting}
              />
              {/* A generous hit area over the triangle: 8px of glyph is not
                  something a finger, or a hurried pointer, reliably lands on. */}
              <rect x={x - 9} y={markY0} width={18} height={MARK_BAND_H} fill="transparent" />
              {(active || label) && (
                <text
                  x={x + MARK_LABEL_OFFSET}
                  y={markY0 + 15}
                  data-milestone-label={m.id}
                  className="fill-fg-muted text-[11px]"
                  pointerEvents="none"
                >
                  {/* A hovered mark shows its label whether or not it won one at
                      rest — that is what hovering it is for — but fitted to the
                      plot's right edge, because a long label on the last mark
                      ran off the end of the SVG and was clipped by the viewBox,
                      which is the one thing the lane's own label rule forbids. */}
                  {active
                    ? fitLabel(m.label, Math.max(0, plotX1 - x - MARK_LABEL_OFFSET), measure)
                    : label}
                </text>
              )}
            </g>
          );
        })}

        {/* Item peaks: a downward triangle in the row above the plot, at the
            instant the item was loudest. Its line down to the peak point and the
            point itself draw only while the item is lit — hovered here, on the
            line, on its lane block, or focused — so the plot carries no extra
            ink at rest. The hit column covers the triangle and the whole line. */}
        {peakPoints.length > 0 && (
          <line
            data-peak-row=""
            x1={plotX0}
            x2={plotX1}
            y1={plotY0 - 4}
            y2={plotY0 - 4}
            stroke="var(--color-line)"
            strokeWidth={1}
            opacity={0.7}
            pointerEvents="none"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {peakPoints.map((p) => {
          const key = peakKey(p.item);
          const x = xOf(p.t);
          if (!Number.isFinite(x) || x < plotX0 || x > plotX1) return null;
          const py = yOf(p.v);
          const lit = litPeakKey === key;
          const color = primarySeriesColor(shown);
          const triTop = PEAK_ROW_TOP + 4;
          const tip = triTop + PEAK_TRI_H;
          return (
            <g
              key={key}
              data-peak-mark={p.item.itemId}
              role="button"
              tabIndex={0}
              aria-label={`${p.item.title || "Untitled"} peaked at ${p.item.peakLabel} at ${formatClock(p.t, { seconds: true })}`}
              onFocus={() => setFocusPeak(key)}
              onBlur={() => setFocusPeak((cur) => (cur === key ? null : cur))}
              className="focus-visible:outline-none"
            >
              {lit && (
                <>
                  <line
                    data-peak-line={p.item.itemId}
                    x1={x}
                    x2={x}
                    y1={tip}
                    y2={py}
                    stroke={color}
                    strokeWidth={1.5}
                    strokeDasharray="2 3"
                    pointerEvents="none"
                    vectorEffect="non-scaling-stroke"
                  />
                  <circle data-peak-dot={p.item.itemId} cx={x} cy={py} r={3} fill={color} pointerEvents="none" />
                </>
              )}
              <rect
                data-peak-hit={p.item.itemId}
                x={x - PEAK_HIT_W / 2}
                y={PEAK_ROW_TOP}
                width={PEAK_HIT_W}
                height={py - PEAK_ROW_TOP + PEAK_HIT_BELOW}
                fill="transparent"
              />
              <path
                data-peak-triangle={p.item.itemId}
                d={`M${x - PEAK_TRI_W / 2},${triTop}H${x + PEAK_TRI_W / 2}L${x},${tip}Z`}
                fill={color}
                pointerEvents="none"
              />
            </g>
          );
        })}

        {/* Crosshair, at the instant the READOUT is about — which on a date axis
            is the nearest recorded day, not the raw pointer. A line standing
            between two Sundays beside a figure from one of them is the same lie
            the date used to tell. On a clock axis `xOf(hoverT)` inverts the map
            the pointer came through, so it lands back where the cursor is. */}
        {crosshairX != null && (
          <line
            data-crosshair=""
            x1={crosshairX}
            y1={plotY0}
            x2={crosshairX}
            y2={plotY1}
            stroke="var(--color-line-strong)"
            strokeWidth={1}
            pointerEvents="none"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>

      {legend}
    </div>
  );
}

/** How much air two axis labels need between them. Two that merely abut read as
 *  one word. */
export const AXIS_LABEL_GAP = 6;

/** How far a milestone's label sits right of its triangle, and how much air two
 *  of them need between them. */
export const MARK_LABEL_OFFSET = 6;
export const MARK_LABEL_GAP = 8;

/**
 * Which milestones get a label. The triangle always draws.
 *
 * ALL OR NOTHING, and the LATER mark wins. Two marks a week apart on a
 * sixteen-week axis used to give the earlier one an ellipsised stub — "Wor…"
 * sitting against "Worth the Risk" — which reads as one broken label rather
 * than as two marks, and names neither of them.
 *
 * So a mark is labelled only when its label fits WHOLE in the room before the
 * next LABELLED mark, and the walk runs right to left so that the later of two
 * colliding marks is the one that keeps its words. Later, because the right
 * edge of this chart is the recent end: on a season of history the thing that
 * happened most recently is the one being read.
 *
 * Dropping a label frees the room before it, so a run of three close marks can
 * still label its last — not none of them.
 *
 * The full label is on the mark's `<title>` and its accessible name either way,
 * so a dropped label is one hover or one tab away, never lost.
 *
 * Pure and exported for the same reason `keepAxisLabels` is: as a closure
 * inside the component it could only be checked through a render that measures
 * every string as zero, which is to say not at all.
 */
export function keepMilestoneLabels(
  marks: readonly { id: string; label: string }[],
  opts: { xOf: (index: number) => number; measure: (s: string) => number; plotX1: number },
): Set<string> {
  const kept = new Set<string>();
  let nextLabelledX = opts.plotX1;
  for (let i = marks.length - 1; i >= 0; i--) {
    const room = nextLabelledX - opts.xOf(i) - MARK_LABEL_OFFSET - MARK_LABEL_GAP;
    if (opts.measure(marks[i].label) > room) continue;
    kept.add(marks[i].id);
    nextLabelledX = opts.xOf(i);
  }
  return kept;
}

/**
 * Which ticks get a LABEL. The tick itself always draws.
 *
 * Two rules, and the second one was missing. A label that would hang off either
 * end of the plot is dropped — that one was here from the start. A label that
 * would touch the previous one it kept is dropped too, which is the rule a
 * 600px-wide trend chart needs: ten "Aug 24"-sized labels across 540px of plot
 * ran together into "Jul 13 Jul 20 Jul" with no gap at all. Found in Chrome at
 * 600; jsdom measures every box as 0 and could not have.
 *
 * Greedy from the left, so the labels that survive are evenly spread rather than
 * clustered at whichever end happened to be walked first.
 *
 * Pure and exported so the rule is testable against a fixed-width measurer — as
 * a closure inside the component it could only be checked through a render that
 * measures everything as zero, which is to say not at all.
 */
export function keepAxisLabels(
  ticks: readonly number[],
  opts: {
    xOf: (t: number) => number;
    text: (t: number) => string;
    measure: (s: string) => number;
    plotX0: number;
    plotX1: number;
  },
): Set<number> {
  const kept = new Set<number>();
  let lastRight = -Infinity;
  for (const t of ticks) {
    const x = opts.xOf(t);
    const half = opts.measure(opts.text(t)) / 2;
    if (x - half < opts.plotX0 - 2 || x + half > opts.plotX1 + 2) continue;
    if (x - half < lastRight + AXIS_LABEL_GAP) continue;
    kept.add(t);
    lastRight = x + half;
  }
  return kept;
}

/**
 * The most of `text` that fits in `room` px, or "" when even an ellipsis does
 * not.
 *
 * Nothing is ever clipped, which is the same rule the item lane's labels
 * follow: a label cut off by the next milestone's guide reads as a different
 * word. The full label is always in the <title> and appears on hover, so
 * returning "" loses nothing an operator cannot get at.
 */
export function fitLabel(text: string, room: number, measure: (t: string) => number): string {
  const trimmed = text.trim();
  if (!trimmed || room <= 0) return "";
  if (measure(trimmed) <= room) return trimmed;
  const at = (n: number) => `${trimmed.slice(0, n).trimEnd()}\u2026`;
  // BINARY SEARCH, not a walk down from the full length. `measure` is a canvas
  // measureText per call, and a chart redraws on every resize frame: a 60-char
  // label that fits in four measured 57 strings and threw away 56 of the
  // answers. Monotonic in `n` for any real font — a longer prefix is never
  // narrower — so halving is exact, not an approximation.
  let lo = 3;
  let hi = trimmed.length - 1;
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = at(mid);
    if (measure(candidate) <= room) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function fmt(s: ChartSeries, v: number): string {
  return s.format ? s.format(v) : Math.round(v).toLocaleString();
}

/**
 * Why an empty plot is empty, when the reason is that the lines WITH READINGS are
 * switched off. That is not "nothing recorded yet" — the figures above read the
 * same readings — and it outranks a caller's own empty note, which describes a
 * different emptiness (no recordings in range). It points at the control that
 * undoes it: the legend, and Customize when the section has one.
 *
 * Asked of the readings, not of how many lines are on. The Trends card keeps a
 * service type with no reading for its metric as a line that is on and empty, so
 * hiding the one type that had readings left a line "shown" and the plot saying
 * there was no reading in the range.
 */
function hiddenLinesNote(
  series: readonly ChartSeries[],
  shown: readonly ChartSeries[],
  hasCustomize: boolean,
): string | undefined {
  if (shown.some((s) => s.points.length > 0)) return undefined;
  const hidden = series.filter((s) => s.on === false && s.points.length > 0);
  if (!hidden.length) return undefined;
  // Every line off: "the line" / "every line". Some still on and empty: name what
  // is hidden, because "every line is hidden" would not be true.
  const [subject, count] = shown.length
    ? [hidden.length === 1 ? `${hidden[0]!.label} is` : "Every line with readings is", hidden.length]
    : [series.length === 1 ? "The line is" : "Every line is", series.length];
  return `${subject} hidden. Turn ${count === 1 ? "it" : "one"} on in the legend${hasCustomize ? " or in Customize" : ""}.`;
}

/** A series' drawn stroke width — see ChartSeries.role. ONE definition, read by
 *  the line itself, its live draw-in stretch and its provisional tail, so the
 *  three cannot draw at different weights. */
function seriesLineWidth(s: ChartSeries): number {
  return s.width ?? (s.role === "primary" ? 1.8 : 1.2);
}

/** One key per item run: a record can reopen an item, so `itemId` alone is not
 *  unique. */
function peakKey(it: LaneItem): string {
  return `${it.itemId}:${it.sequence}`;
}

/** The primary series' colour, or the accent token when there is none — what a
 *  mark that belongs to no particular series (the item peak triangle, its
 *  legend swatch) draws in. */
function primarySeriesColor(shown: readonly ChartSeries[]): string {
  return shown.find((s) => s.role === "primary")?.color ?? "var(--color-accent)";
}

function axisLabel(v: number, scale: YScale): string {
  return scale.kind === "db" ? String(Math.round(v)) : v.toLocaleString();
}

/** The narrow lane never prints a title — there is no width at which one fits
 *  and still leaves the block readable — but it still measures the number,
 *  because a two-character label in a six-pixel block is no better. */
function numberOnly(seg: LaneSegment, width: number, measure: (t: string) => number) {
  return laneLabel({ ...seg.item, title: "" }, width, measure);
}

/**
 * The clock, while a record is open.
 *
 * A live chart's right edge is the CLOCK, not the newest sample: a counter that
 * has been quiet for two minutes should show two minutes of empty axis rather
 * than stopping time, and the live item's block should keep growing through it.
 * That means the component has to re-render without new data, which is what this
 * is for — every 15s, which is half the attendance sampling interval and a
 * quarter of a pixel on an hour-wide plot.
 *
 * The SERVER's clock, because everything it is compared against is a
 * server-recorded instant: a console an hour fast would otherwise draw an hour of
 * empty axis on a chart whose counter is perfectly current. See
 * renderer/lib/server-clock.ts.
 *
 * This READS that clock; it does not feed it. Inside the operator shell the
 * context bar does. On `/history`, which is chromeless, nothing does, and this
 * falls back to the host's clock — no worse than what it replaced, and not the
 * correction the paragraph above would otherwise promise.
 */
function useWallClock(enabled: boolean, override?: number): number {
  const now = useServerNow(15_000, enabled && override == null);
  return override ?? now;
}

/**
 * The dashed tail into a day that is still filling, and its node.
 *
 * ITS OWN COMPONENT so it can hold a hook. The node EASES to each new reading
 * rather than snapping to it: a broadcast lands every few seconds and a service
 * fills over an hour, so stepping reads as a twitch where the requirement is a
 * day slowly building. The dashed segment is drawn to the eased value too, so
 * the line grows with the node instead of arriving ahead of it.
 *
 * SAME MACHINERY as the x domain — `useEasedValue`, one easeOutCubic, one
 * `EASE_MS` — rather than a second animator. Under `prefers-reduced-motion`
 * `ms` is 0, which in that hook means no state at all: the value lands on the
 * render it arrives in.
 *
 * DASHED and MARKED regardless. The beat is the same `su-history-pulse` the
 * live edge uses and the same `reduced` gate; the dash is the information and
 * survives reduced motion, the beat is decoration and does not.
 *
 * ONE FRAME of the target before the ease begins, because `useEasedValue` sets
 * its tween from an effect and an effect runs after paint. At a reading's worth
 * of movement that is a pixel or two for 16ms, and fixing it would mean a
 * layout effect in machinery the service chart shares.
 */
function ProvisionalTail({ series, xOf, yOf, reduced }: {
  series: ChartSeries;
  xOf: (t: number) => number;
  yOf: (v: number) => number;
  reduced: boolean;
}): React.ReactElement {
  const tail = series.points.slice(-2);
  const v = useEasedValue(tail[1].v, reduced ? 0 : EASE_MS);
  const width = seriesLineWidth(series);
  const project = (p: ChartPoint) => ({ x: xOf(p.t), y: yOf(p.v) });
  return (
    <g data-series-provisional={series.id}>
      <path
        d={linePathD([tail[0], { t: tail[1].t, v }], project)}
        fill="none"
        stroke={series.color}
        strokeWidth={width}
        strokeDasharray="5 4"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      {/* Hollow, so it reads as a reading not yet taken rather than as one more
          node on the line. */}
      <circle
        data-provisional-node={series.id}
        cx={xOf(tail[1].t)}
        cy={yOf(v)}
        r={3.5}
        fill="var(--color-bg)"
        stroke={series.color}
        strokeWidth={width}
        vectorEffect="non-scaling-stroke"
        className={reduced ? undefined : "su-history-pulse"}
      />
    </g>
  );
}

/** How long an eased value takes to arrive. One constant for the x domain and
 *  for a day still filling, so the module moves at one speed. */
const EASE_MS = 600;

/**
 * Ease toward `target` over `ms`; `ms <= 0` means no motion at all.
 *
 * Used for the x domain, which steps by ten minutes: without this the whole
 * curve jumps left by a sixth of the plot every ten minutes of a live service.
 * `ms <= 0` covers a finished record (nothing is moving) and
 * `prefers-reduced-motion` alike, and in that case there is NO state here — the
 * render uses `target` directly, so nothing is ever left mid-tween.
 */
function useEasedValue(target: number, ms: number): number {
  const [tween, setTween] = useState<number | null>(null);
  const fromRef = useRef(target);

  // A LAYOUT effect, and it seeds the tween synchronously. The render in which
  // a new value arrives would otherwise be PAINTED at that value, and the first
  // animation frame 16ms later would drop back to the old one and ease forward
  // from there — a flick backwards on every step, which is what a stepping
  // animation looks like when you try to ease it after the fact.
  useLayoutEffect(() => {
    // Whenever there is no tween to run, drop any one in flight: the cleanup
    // below has already cancelled its frame, so leaving `tween` set would pin
    // the value mid-ease instead of at `target`.
    if (!Number.isFinite(target)) {
      setTween(null);
      return;
    }
    const from = fromRef.current;
    fromRef.current = target;
    if (ms <= 0 || !Number.isFinite(from) || from === target || typeof requestAnimationFrame !== "function") {
      setTween(null);
      return;
    }
    setTween(from);
    const start = Date.now();
    let raf = requestAnimationFrame(function tick() {
      const k = Math.min(1, (Date.now() - start) / ms);
      // easeOutCubic — quick off the step, settling into the new domain.
      const eased = 1 - Math.pow(1 - k, 3);
      setTween(k < 1 ? from + (target - from) * eased : null);
      if (k < 1) raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);

  return tween ?? target;
}

/**
 * One legend entry: a toggle, and a menu on a right-click or a long press. A component
 * rather than inline in the `.map` because the trigger is a hook.
 */
function LegendToggle({
  id,
  on,
  onToggle,
  onMenu,
  children,
}: {
  id: string;
  on: boolean;
  onToggle: (id: string) => void;
  onMenu?: (id: string, at: { x: number; y: number }) => void;
  children: React.ReactNode;
}) {
  const { cancel: _cancelPress, style, ...trigger } = useContextMenuTrigger((at) => onMenu?.(id, at));
  return (
    <button
      type="button"
      data-series-toggle={id}
      aria-pressed={on}
      onClick={() => onToggle(id)}
      {...(onMenu ? trigger : {})}
      style={onMenu ? style : undefined}
      className={cn(
        "touch-target inline-flex items-center gap-1.5 rounded px-1 py-0.5",
        "hover:text-fg focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus",
        // An off series stays legible — it is a control, not a disabled
        // one — but reads as off at a glance.
        !on && "opacity-45 line-through decoration-1",
      )}
    >
      {children}
    </button>
  );
}
