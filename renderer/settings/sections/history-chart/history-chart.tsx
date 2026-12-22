// One chart for every History surface (Attendance, Sound, Trends): stat strip,
// plot (one line per series, hatched outside the service window), and the item
// lane on the same x scale. Theme tokens only, no colour literal.
//
// NOT UNIT-TESTED: jsdom lays nothing out (every box is 0, no stylesheet), so a
// test cannot see a hatch on the wrong rect or a label overflowing its block;
// those were checked in a headless browser. Tests cover the arithmetic
// (geometry.ts, lane.ts) and the structure (which elements exist, that the path
// element survives a live append).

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

/** The width below which the lane keeps only its in-service row and labels drop to
 *  rundown numbers: the chart's own floor (how much room a BLOCK has), not Tailwind's `sm`. */
const NARROW_PX = 600;

const LANE_FONT = "500 11px \"IBM Plex Mono\", ui-monospace, monospace";

/** A dated mark under the x axis: a triangle, a dashed guide up the plot, and a label
 *  when there is room. ONLY the Trends chart passes these: on a single service's plot
 *  "we moved to two services" would read as something that happened during it. */
export interface ChartMilestone {
  id: string;
  /** Epoch ms. */
  t: number;
  label: string;
  /** The operator's own entry, or one derived from a series title changing; the hover label says which. */
  kind: "operator" | "series";
  /** The `ChartSeries.id` this mark belongs to, or absent for every series. A scoped
   *  mark is drawn ONLY while its series is (else it reads as a statement about
   *  whatever is still on screen) and takes its colour; an unscoped one stays neutral. */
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
  /** True while the record is still open: live edge, the strip's LIVE state, a growing current item. */
  live?: boolean;
  /** The Customize trigger. Rendered at the strip's right end. */
  customize?: React.ReactNode;
  /** Names the plot for a screen reader. */
  ariaLabel: string;
  /** What to say when there is nothing to draw (the default assumes a service not yet recorded). */
  emptyNote?: string;
  /** Makes the legend a toggle. Wire it to the SAME handler Customize uses. */
  onToggleSeries?: (id: string) => void;
  /** Test seam: the wall clock the live edge and a live item's block run to. */
  nowMs?: number;
  /** What the x axis counts: `clock` (default) is one service, `date` is weeks or a year.
   *  Not inferred from the domain's width: the two overlap, and a guess would relabel
   *  itself when somebody corrected a record's times. */
  xAxis?: "clock" | "date";
  /** Dated marks under the axis. See ChartMilestone. */
  milestones?: ChartMilestone[];
  /** A right-click or long press on a legend entry or the plot. `id` is the entry's series,
   *  or null for the plot (a 2px line is not reliably hit), where the menu lists every series. */
  onSeriesMenu?: (id: string | null, at: { x: number; y: number }) => void;
  /** Whether an item's `peakLabel` draws its tick on the lane. Default true. */
  peakMarks?: boolean;
  /** Take the hovered instant and draw it YOURSELF; passing it removes the strip (a chart
   *  cannot both hand the hover over and print it). For a chart with no at-rest figures,
   *  where an in-flow strip is a void and an overlay covers the line. Called with null when
   *  the pointer leaves and when the chart unmounts. Only the Trends card passes it. */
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
  /** Which milestone the pointer is on. Its own state, not `hoverX`: the marks sit BELOW the plot's pointer handler. */
  const [hoverMark, setHoverMark] = useState<string | null>(null);
  /** The item whose peak the pointer is on, and the one whose triangle has keyboard focus.
   *  Their own state as with `hoverMark`: the triangle sits above the plot's handler. */
  const [hoverPeak, setHoverPeak] = useState<string | null>(null);
  const [focusPeak, setFocusPeak] = useState<string | null>(null);

  // 1 unit = 1 px: the viewBox tracks the measured width so a label's CSS-px width compares
  // directly with a segment's width; a fixed viewBox would drift the label rule with the window.
  // jsdom reports 0 for every box; keep the default rather than collapsing the chart.
  const width = chartWidth(useElementSize(hostRef).w);

  const narrow = width < NARROW_PX;
  const reduced = prefersReducedMotion();

  const W = width;
  const plotX0 = PAD_L;
  const plotX1 = W - PAD_R;
  /** What is actually drawn; `series` is the whole offering (ChartSeries.on). */
  const shown = useMemo(() => series.filter((s) => s.on !== false), [series]);
  // The peak row is reserved only when a peak triangle will be drawn. Everything below derives from `plotY0`.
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
  // The milestone band sits between the axis and the item lane; no milestones, no band.
  const markY0 = plotY1 + AXIS_H;
  const markBandH = marks.length ? MARK_BAND_H : 0;
  const laneY0 = markY0 + markBandH;

  const all = useMemo(() => shown.flatMap((s) => s.points), [shown]);
  const axis = useMemo(() => niceAxis(all.map((p) => p.v), yScale), [all, yScale]);

  const firstT = all.length ? minOf(all.map((p) => p.t)) : NaN;
  const lastT = all.length ? maxOf(all.map((p) => p.t)) : NaN;
  const now = useWallClock(live, nowMs);
  // A live record's right edge is the clock, not the newest sample: a quiet counter shows empty axis, not stopped time.
  const rightT = live ? Math.max(lastT, now) : lastT;
  const targetEnd = Number.isFinite(firstT) ? (live ? tenMinuteDomainEnd(firstT, rightT) : rightT) : NaN;
  const domainEnd = useEasedValue(targetEnd, live && !reduced ? EASE_MS : 0);
  const domainStart = firstT;
  const span = domainEnd - domainStart || 1;

  const xOf = (t: number) => plotX0 + ((t - domainStart) / span) * (plotX1 - plotX0);
  const yOf = (v: number) => plotY1 - ((v - axis.lo) / (axis.hi - axis.lo || 1)) * PLOT_H;
  const project = (p: ChartPoint) => ({ x: xOf(p.t), y: yOf(p.v) });

  /** Marks actually drawn: inside the domain and, if scoped, only while its series is on,
   *  so "room before the next mark" measures against the next DRAWN mark. */
  const drawnMarks = marks.filter((m) => {
    const x = xOf(m.t);
    if (!Number.isFinite(x) || x < plotX0 || x > plotX1) return false;
    return !m.seriesId || shown.some((s) => s.id === m.seriesId);
  });

  const measure = useMemo(() => makeTextMeasurer(LANE_FONT), []);
  /** Which marks get WORDS; the rest are a triangle and a hover (keepMilestoneLabels). */
  const labelledMarks = keepMilestoneLabels(drawnMarks, {
    xOf: (i) => xOf(drawnMarks[i].t),
    measure,
    plotX1,
  });
  const axisTicks = useMemo(
    () => (xAxis === "date" ? dateTicks(domainStart, domainEnd) : timeTicks(domainStart, domainEnd)),
    [domainStart, domainEnd, xAxis],
  );
  // A tick's words, all in the APP's zone (the one the ticks are placed in; the browser's
  // would name the wrong day). THE YEAR APPEARS once the domain crosses one, or two
  // "Sep 20" labels a year apart are indistinguishable.
  const spansYears = Number.isFinite(domainStart) && Number.isFinite(domainEnd)
    && zonedParts(domainStart, displayTimeZone()).year !== zonedParts(domainEnd, displayTimeZone()).year;
  // A clock axis stepped in whole days names the day: "00:00" under every tick says nothing.
  const axisText = (t: number) =>
    xAxis === "date"
      ? formatDate(t, spansYears ? { month: "short", year: "numeric" } : { month: "short", day: "numeric" })
      : ticksByDay(domainEnd - domainStart) ? formatDate(t, { month: "short", day: "numeric" }) : formatClock(t);

  const labelledTicks = useMemo(
    () => keepAxisLabels(axisTicks, { xOf, text: axisText, measure, plotX0, plotX1 }),
    // `xOf` and `axisText` are fresh closures; they depend on the domain, width and axis.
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

  // Where each row starts once overlapping items are stacked. The PRE row's extra lanes
  // push the service row down, or a pre item in lane 1 and an in-service item in lane 0
  // draw on top of each other: the invisibility the stacking exists to fix.
  const lastLaneIn = (row: "pre" | "service") =>
    segments.reduce((m, seg) => (seg.row === row ? Math.max(m, seg.lane) : m), -1);
  const preLines = narrow ? 0 : lastLaneIn("pre") + 1;
  // The service row keeps its line when no pre item was recorded, so the lane sits where it always does.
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
  // A peak under the pointer wins; focus answers only while the pointer is off the plot
  // (a click leaves the triangle focused, and it must not hold the readout).
  const activePeakKey = hoverX != null ? hoverPeak : focusPeak;
  const activePeak = peakPoints.find((p) => peakKey(p.item) === activePeakKey) ?? null;
  /** The instant the pointer's readout is ABOUT. Snapped to the nearest drawn node on a DATE
   *  axis (a date on screen must be a day something happened); left alone on a CLOCK axis,
   *  where samples are 30s apart and snapping would make the crosshair stutter. */
  const snappedT = pointerT != null && xAxis === "date" ? nearestNodeT(shown, pointerT) ?? pointerT : pointerT;
  /** The instant the readout is about: a peak's own, or the pointer's. */
  const hoverT = activePeak ? activePeak.t : snappedT;
  /** Where the crosshair stands, from `snappedT` so line, date and figures cannot come apart. A peak draws its own line. */
  const pointerCrosshairX = snappedT != null && Number.isFinite(snappedT) ? xOf(snappedT) : hoverX;
  const crosshairX = activePeak ? null : pointerCrosshairX;
  const hoveredSegment: LaneSegment | null =
    hoverX != null && hoverRow && hoverRow !== "plot" ? segmentAt(segments, hoverX, hoverRow) : null;
  /** The item the readout describes: the peak under the pointer or focus, or the block the pointer is on. */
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
      // `axisText`: the axis's own words (a time on a service's chart, a date on a trend's).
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

  // Hand the hovered instant to a caller that draws it ITSELF (the Trends card's subtitle
  // line, since an overlay hid the line where it is highest). From an EFFECT keyed on the
  // readout's CONTENT: a parent's setState during render is a React warning, and
  // `hoverStrip` is a fresh object every render. Nothing is serialised when nobody asked.
  const reportedHover = onHover && all.length ? hoverStrip : null;
  const hoverKey = reportedHover ? JSON.stringify(reportedHover) : "";
  const onHoverRef = useLatestRef(onHover);
  useEffect(() => {
    onHoverRef.current?.(reportedHover);
    // `reportedHover` is rebuilt every render; `hoverKey` is what is IN it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoverKey]);
  // A chart that goes away leaves no readout behind it.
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
    // A peak's column (triangle and line down to just below the point) answers for the item, ahead of the moment readout.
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

  // The legend renders in BOTH branches: it is the only way a series comes back, so
  // dropping it from the empty branch left no control to undo switching every series off.
  const legend = (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption2 text-fg-muted">
      {series.map((s) => {
        const on = s.on !== false;
        // The swatch IS the line: a 2px rule in the series colour, dashed when the line is.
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
      {/* The peak triangle, NAMED; the swatch is the mark itself, in the primary series' colour. */}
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
      {/* Names the triangles under the axis (each is 8px of glyph carrying the only copy of a
          sentence); at the right end, away from the series entries, because it names a mark. */}
      {marks.length > 0 && (
        <span data-legend-milestones className="ml-auto text-fg-subtle">
          ▲ milestone · hover for the label
        </span>
      )}
    </div>
  );

  if (!all.length) {
    return (
      // THE REF GOES ON BOTH BRANCHES. The width observer (useElementSize) attaches once, on
      // mount, and returns early without the host; a chart whose data arrives AFTER the first
      // paint (sound) would mount empty and stay at its 640px default for the page's life.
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
      {/* No strip when the caller draws the readout itself (`onHover`). */}
      {!onHover && <StatStrip figures={figures} hover={hoverStrip} live={liveStrip} right={customize} />}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        height={H}
        className="block select-none"
        role="img"
        aria-label={ariaLabel}
        // The drawn x domain, for a test of the ten-minute stepping: the axis LABELS cannot show it
        // (the last tick is the last half-hour INSIDE the domain and does not move with it).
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
          {/* 45° hatch for the time outside the service window: a pattern, not a tint ("dimmed data" vs "not the service"). */}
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

        {/* Grid at the y ticks. No plot-area fill: two stacked charts read as one surface. */}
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

        {/* Series. Paths are keyed by series id and run index, NEVER sample count, so an append
            updates `d` on the existing element (history-chart-live.test.tsx). */}
        {shown.map((s) => {
          // A PROVISIONAL last point comes off the solid line (drawn dashed below). `s.points`
          // stays whole: hover must still answer about the day in progress.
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

        {/* The segment into an unfinished day, and its node: a child component per series because it holds a hook. */}
        {shown.map((s) =>
          s.provisional && s.points.length >= 2
            ? <ProvisionalTail key={`${s.id}-prov`} series={s} xOf={xOf} yOf={yOf} reduced={reduced} />
            : null,
        )}

        {/* The stretch that just arrived, drawn in over 200ms. A SEPARATE element on purpose:
            restarting a CSS animation on the series path would need a keyed remount, which
            the live guard forbids. Keyed by the newest timestamp, it replays per append. */}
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

        {/* Time axis. A label that would hang off either edge is dropped; its tick stays. */}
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

        {/* Milestones: a label only when it fits the gap to the next mark, never clipped or
            overprinted. The <title> carries the full one for the marks that got none. */}
        {drawnMarks.map((m) => {
          const x = xOf(m.t);
          // Whole label or none — see keepMilestoneLabels.
          const label = labelledMarks.has(m.id) ? m.label : "";
          const active = hoverMark === m.id;
          // A scoped mark takes its series' colour; an unscoped one stays neutral (a colour would claim a series).
          const own = m.seriesId ? shown.find((s) => s.id === m.seriesId)?.color : undefined;
          const resting = own ?? "var(--color-fg-muted)";
          const restingGuide = own ?? "var(--color-line-strong)";
          return (
            <g
              key={m.id}
              data-milestone={m.id}
              data-milestone-kind={m.kind}
              data-milestone-series={m.seriesId ?? undefined}
              // Focusable, the full label as its name: 8px of glyph carrying the only copy of a sentence.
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
              {/* A generous hit area: 8px of glyph is hard to land on. */}
              <rect x={x - 9} y={markY0} width={18} height={MARK_BAND_H} fill="transparent" />
              {(active || label) && (
                <text
                  x={x + MARK_LABEL_OFFSET}
                  y={markY0 + 15}
                  data-milestone-label={m.id}
                  className="fill-fg-muted text-[11px]"
                  pointerEvents="none"
                >
                  {/* A hovered mark shows its label whether or not it won one at rest, fitted to the
                      plot's right edge (the viewBox would clip it, which the label rule forbids). */}
                  {active
                    ? fitLabel(m.label, Math.max(0, plotX1 - x - MARK_LABEL_OFFSET), measure)
                    : label}
                </text>
              )}
            </g>
          );
        })}

        {/* Item peaks: a triangle above the plot at the item's loudest instant. Its line and
            point draw only while the item is lit (hovered, focused), so no extra ink at rest. */}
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

        {/* Crosshair, at the instant the READOUT is about (a date axis's nearest recorded day,
            not the raw pointer); on a clock axis it lands back where the cursor is. */}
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

/** How much air two axis labels need; two that abut read as one word. */
export const AXIS_LABEL_GAP = 6;

/** How far a milestone's label sits right of its triangle, and the air two need between them. */
export const MARK_LABEL_OFFSET = 6;
export const MARK_LABEL_GAP = 8;

/**
 * Which milestones get a label (the triangle always draws). ALL OR NOTHING, and the
 * LATER mark wins: an ellipsised stub ("Wor…" against "Worth the Risk") reads as one
 * broken label and names neither. A mark is labelled only when its label fits WHOLE in
 * the room before the next LABELLED mark; the walk runs right to left so the later of two
 * colliding marks keeps its words (the right edge is the recent end), and a dropped label
 * frees the room before it. The full label stays on `<title>` and the accessible name.
 * Pure and exported to be testable: a closure in the component only renders with every
 * string measured as zero.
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
 * Which ticks get a LABEL (the tick itself always draws). One that would hang off either
 * end of the plot is dropped, and so is one that would touch the previous kept label
 * (ten "Aug 24"-sized labels across 540px ran together). Greedy from the left, so
 * survivors spread evenly. Pure and exported to be testable against a fixed-width measurer.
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

/** The most of `text` that fits in `room` px, or "" when even an ellipsis does not.
 *  Nothing is clipped (the lane's rule); the full label is always in the <title>. */
export function fitLabel(text: string, room: number, measure: (t: string) => number): string {
  const trimmed = text.trim();
  if (!trimmed || room <= 0) return "";
  if (measure(trimmed) <= room) return trimmed;
  const at = (n: number) => `${trimmed.slice(0, n).trimEnd()}\u2026`;
  // BINARY SEARCH, not a walk down: `measure` is a canvas call and the chart redraws every
  // resize frame. Exact, as a longer prefix is never narrower in any real font.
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
 * Why an empty plot is empty when the lines WITH READINGS are switched off: not "nothing
 * recorded yet", and it outranks a caller's own empty note. It points at the legend (and
 * Customize). Asked of the readings, not of how many lines are on: the Trends card keeps a
 * type with no reading as a line that is on and empty.
 */
function hiddenLinesNote(
  series: readonly ChartSeries[],
  shown: readonly ChartSeries[],
  hasCustomize: boolean,
): string | undefined {
  if (shown.some((s) => s.points.length > 0)) return undefined;
  const hidden = series.filter((s) => s.on === false && s.points.length > 0);
  if (!hidden.length) return undefined;
  // Some still on and empty: name what is hidden ("every line is hidden" would be untrue).
  const [subject, count] = shown.length
    ? [hidden.length === 1 ? `${hidden[0]!.label} is` : "Every line with readings is", hidden.length]
    : [series.length === 1 ? "The line is" : "Every line is", series.length];
  return `${subject} hidden. Turn ${count === 1 ? "it" : "one"} on in the legend${hasCustomize ? " or in Customize" : ""}.`;
}

/** A series' drawn stroke width (ChartSeries.role): ONE definition for the line, its draw-in stretch and its provisional tail. */
function seriesLineWidth(s: ChartSeries): number {
  return s.width ?? (s.role === "primary" ? 1.8 : 1.2);
}

/** One key per item run: a record can reopen an item, so `itemId` alone is not unique. */
function peakKey(it: LaneItem): string {
  return `${it.itemId}:${it.sequence}`;
}

/** The primary series' colour, or the accent token: what a mark belonging to no particular series draws in. */
function primarySeriesColor(shown: readonly ChartSeries[]): string {
  return shown.find((s) => s.role === "primary")?.color ?? "var(--color-accent)";
}

function axisLabel(v: number, scale: YScale): string {
  return scale.kind === "db" ? String(Math.round(v)) : v.toLocaleString();
}

/** The narrow lane never prints a title but still measures the number (two characters in a six-pixel block is no better). */
function numberOnly(seg: LaneSegment, width: number, measure: (t: string) => number) {
  return laneLabel({ ...seg.item, title: "" }, width, measure);
}

/**
 * The clock, while a record is open: re-renders the chart without new data every 15s (half
 * the attendance sampling interval, a quarter of a pixel on an hour-wide plot) so the right
 * edge and the live item's block keep moving. The SERVER's clock, since everything compared
 * against is a server-recorded instant (renderer/lib/server-clock.ts). It READS that clock;
 * the context bar feeds it, so chromeless `/history` falls back to the host's clock.
 */
function useWallClock(enabled: boolean, override?: number): number {
  const now = useServerNow(15_000, enabled && override == null);
  return override ?? now;
}

/**
 * The dashed tail into a day that is still filling, and its node. ITS OWN COMPONENT because
 * it holds a hook: the node EASES to each new reading (a broadcast every few seconds against
 * a day building over an hour), and the dashed segment is drawn to the eased value so the
 * line grows with the node. Same machinery as the x domain (`useEasedValue`, `EASE_MS`);
 * under reduced motion `ms` is 0, which means no state. DASHED and MARKED regardless: the
 * dash is the information and survives reduced motion, the `su-history-pulse` beat does not.
 *
 * ONE FRAME of the target shows before the ease begins (the tween is set from an effect, which
 * runs after paint): a pixel or two for 16ms, and a fix would touch machinery the service chart shares.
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
      {/* Hollow: a reading not yet taken, not one more node. */}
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

/** How long an eased value takes to arrive: one speed for the x domain and a day still filling. */
const EASE_MS = 600;

/** Ease toward `target` over `ms` (the x domain steps ten minutes at a time, so the curve would
 *  jump left by a sixth of the plot). `ms <= 0` (finished record, reduced motion) means no
 *  motion and NO state: the render uses `target` directly. */
function useEasedValue(target: number, ms: number): number {
  const [tween, setTween] = useState<number | null>(null);
  const fromRef = useRef(target);

  // A LAYOUT effect that seeds the tween synchronously: otherwise the new value is PAINTED once
  // and the first frame drops back to the old one, a flick backwards on every step.
  useLayoutEffect(() => {
    // With no tween to run, drop one in flight: the cleanup already cancelled its frame, so a set `tween` would pin the value mid-ease.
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
      // easeOutCubic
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
        // An off series stays legible (it is a control, not disabled) but reads as off.
        !on && "opacity-45 line-through decoration-1",
      )}
    >
      {children}
    </button>
  );
}
