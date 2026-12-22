// The Session card: a baptism session as two lanes on one time axis, timer over
// plan. See "The Session chart" in docs/features/servicecue-and-baptisms.md.
//
// Not HistoryChart (no y axis): it reuses the lane geometry (laneSegments,
// laneLabel, segmentAt), the text measurer and keepAxisLabels. The axis ticks are
// its own (sessionAxisTicks), since timeTicks' 10-minute floor draws no axis for a
// session under ten minutes.
//
// Not unit-tested: placement, label overflow and the live-edge pulse. jsdom loads no
// stylesheet and lays nothing out. Checked in a browser against seeded sessions.

import { useEffect, useMemo, useRef, useState } from "react";

import { chartWidth, useElementSize } from "../../../lib/use-element-size";

import type { BaptismSpan } from "@main/services/archive/baptism-lane";
import { errorMessage } from "@main/services/errors";

import { invoke, onNotification } from "../../../lib/api";
import { formatClock } from "../../../lib/clock-format";
import { logToServer } from "../../../lib/client-log";
import { prefersReducedMotion } from "../../../lib/reduced-motion";
import { useServerNow } from "../../../lib/server-clock";
import { useServiceTimeline } from "../../../main/use-service-timeline";
import { ErrorNote } from "../../../components/ui/error-note";
import { PeopleTable } from "./people-table";
import {
  CustomizePopover,
  keepAxisLabels,
  laneLabel,
  laneSegments,
  segmentAt,
  useStoredKeys,
  type LaneItem,
  type LaneSegment,
  type StatFigure,
} from "../history-chart";
import { LANE_LABEL_PADDING } from "../history-chart/lane";
import { makeTextMeasurer } from "../history-chart/measure-text";
import {
  clipToSession,
  gapSpans,
  planLaneItems,
  sessionAxisLabel,
  sessionAxisTicks,
  sessionSpans,
  sessionWindow,
  timerHoverFigures,
  timerLaneItems,
  type TimerLaneItem,
} from "./session-lane";
import { useLatestRef } from "../../../lib/use-latest-ref";
import { toastStoreFailure } from "../../../lib/store-failure-toast";

/** Customize's one choice: whether the plan lane draws. A per-browser view
 *  preference (see history-chart/prefs.ts), not a recording setting. */
export const SESSION_LANES_STORAGE_KEY = "baptism:sessionLanes";
const SESSION_LANE_KEYS = ["planItems"];

const LANE_FONT = "500 11px \"IBM Plex Mono\", ui-monospace, monospace";
const PAD_L = 46;
const PAD_R = 14;
const PAD_T = 10;
const ROW_H = 30;
const ROW_GAP = 6;
/** Air between the timer and plan lane groups: different kinds of thing on one axis. */
const LANE_SPACING = 14;
const AXIS_H = 18;
const TESTIMONY_FILL = "color-mix(in srgb, var(--color-accent) 78%, transparent)";
const BAPTISM_FILL = "color-mix(in srgb, var(--color-live-9) 72%, transparent)";

/**
 * Fetch `fetchFor(key)` once per `key` (again when `rev` changes), keyed by the key
 * it was fetched FOR so switching or losing a key shows loading/empty, not the previous
 * key's data for the render before the new fetch resolves. A failure is
 * logged to /log and held in its own `error`, never folded into `empty`.
 * `loaded` is false until the current key's answer arrives; a null key or
 * inactive fetch is loaded with `empty`.
 */
function useKeyedFetch<T>(
  key: string | null,
  active: boolean,
  rev: number,
  fetchFor: (key: string) => Promise<T>,
  failureLabel: string,
  empty: T,
): { data: T; loaded: boolean; error: boolean } {
  const [fetched, setFetched] = useState<{ key: string; data: T; error: boolean } | null>(null);
  useEffect(() => {
    if (!active || !key) return;
    let cancelled = false;
    fetchFor(key)
      .then((data) => {
        if (!cancelled) setFetched({ key, data, error: false });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        logToServer("baptism", `${failureLabel} for ${key}: ${errorMessage(err)}`);
        setFetched({ key, data: empty, error: true });
      });
    return () => {
      cancelled = true;
    };
    // `rev` only retriggers the fetch.
  }, [key, active, rev, fetchFor, failureLabel, empty]);
  if (!active || !key) return { data: empty, loaded: true, error: false };
  if (fetched?.key !== key) return { data: empty, loaded: false, error: false };
  return { data: fetched.data, loaded: true, error: fetched.error };
}

const NO_SPANS: BaptismSpan[] = [];
const NO_ITEMS: ServiceTimelineItem[] = [];
const fetchLaneSpans = (serviceKey: string) =>
  invoke<{ spans: BaptismSpan[] }>("baptism:lane", { serviceKey }).then((res) => res.spans);
const fetchPlanItems = (serviceKey: string) =>
  invoke<ServiceTimeline | null>("serviceTimeline:get", { serviceKey }).then((tl) => tl?.items ?? NO_ITEMS);

/**
 * The session's timer lane, fetched once and refetched on every LIVE (not replayed)
 * "baptism:state" push for THIS `serviceKey`. Keyed because HistorySessionChart uses
 * it too, and every live press broadcasts whatever service is live, not the past one
 * shown (refetching on every push re-read a lane that could not have changed). A REPLAYED
 * frame is skipped: the mount fetch already accounts for it. `error` is its own field,
 * never folded into an empty `spans: []` (a failed fetch is not a session that recorded
 * nothing); a later push clears it, since fetching is already change-driven. Exported for session-chart-refetch.test.tsx, which proves the
 * fetch count tracks pushes, not time.
 */
export function useSessionLane(
  serviceKey: string | null,
): { spans: BaptismSpan[]; loaded: boolean; error: boolean } {
  const [rev, setRev] = useState(0);

  useEffect(() => {
    if (!serviceKey) return;
    return onNotification("baptism:state", (payload, replayed) => {
      if (replayed) return;
      // Every live service's presses broadcast this channel; only this key's mean the lane changed.
      if ((payload as BaptismState).serviceKey !== serviceKey) return;
      setRev((n) => n + 1);
    });
  }, [serviceKey]);

  const { data, loaded, error } = useKeyedFetch(serviceKey, true, rev, fetchLaneSpans, "session lane fetch failed", NO_SPANS);
  return { spans: data, loaded, error };
}

/**
 * The plan lane for the live tab's SessionChart while no session is live: fetched
 * once per serviceKey, since a finished timeline does not change. HistorySessionChart
 * does not use it (its caller passes `det.items`). A failure degrades to an empty
 * plan lane, never a wrong statement; it is logged and the caller shows a note.
 */
function usePastPlanItems(
  serviceKey: string | null,
  active: boolean,
): { items: ServiceTimelineItem[]; error: boolean } {
  const { data, error } = useKeyedFetch(serviceKey, active, 0, fetchPlanItems, "plan timeline fetch failed", NO_ITEMS);
  return { items: data, error };
}

/** Pointer position as an x in the SVG's own coordinates, for the lane hover. */
function useLaneHover(svgRef: React.RefObject<SVGSVGElement | null>, width: number) {
  const [hoverX, setHoverX] = useState<number | null>(null);
  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const svg = svgRef.current;
    if (!svg) return;
    const r = svg.getBoundingClientRect();
    if (r.width === 0) return;
    setHoverX(((e.clientX - r.left) / r.width) * width);
  }
  return { hoverX, onMove, onLeave: () => setHoverX(null) };
}

/**
 * One PAST session's chart on its own window, so several can share one width
 * measurement and fetch. Each owns its hover: a pointer over session 1 must not
 * highlight session 2.
 */
function PastSessionChart({
  width,
  win,
  spans,
  planItems,
  reduced,
  measure,
}: {
  width: number;
  win: { startMs: number; endMs: number };
  spans: BaptismSpan[];
  planItems: LaneItem[];
  reduced: boolean;
  measure: (s: string) => number;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const { hoverX, onMove, onLeave } = useLaneHover(svgRef, width);
  return (
    <SessionSvg
      svgRef={svgRef}
      width={width}
      win={win}
      live={false}
      now={win.endMs}
      reduced={reduced}
      measure={measure}
      spans={spans}
      timerItems={timerLaneItems(spans)}
      planItems={planItems}
      showPlanLane
      hoverX={hoverX}
      onMove={onMove}
      onLeave={onLeave}
    />
  );
}

export interface HistorySessionChartProps {
  serviceKey: string;
  /** Every baptism session History linked to this service (usually one), each with its own chart-or-note and splits. */
  sessions: readonly BaptismSession[];
  /** The service's plan items, the same `serviceTimeline:get` read the caller holds
   *  (`det.items`). A private fetch let an item-time edit move the caller's "Vs plan"
   *  figure while this lane kept the old times. The caller handles a failed read. */
  items: readonly ServiceTimelineItem[];
}

/**
 * The read-only past-service entry point onto the Session chart, for the History
 * Baptisms card. It shares useSessionLane (one fetch for the whole service) and
 * slices per session with sessionWindow/sessionSpans/clipToSession. A session with no
 * spans in its window, or matched only by time overlap, gets its splits and one
 * plain "no timeline" line, never an empty chart.
 */
export function HistorySessionChart({ serviceKey, sessions, items }: HistorySessionChartProps) {
  const { spans, loaded, error } = useSessionLane(serviceKey);
  const reduced = prefersReducedMotion();
  const measure = useMemo(() => makeTextMeasurer(LANE_FONT), []);

  const hostRef = useRef<HTMLDivElement>(null);
  // The ref must sit on always-rendered content: useElementSize reads the host once on
  // mount (deps are the ref), and useSessionLane's fetch cannot resolve synchronously, so
  // an early return above the div, or a ref only on a later-mounted element, attaches to
  // nothing and never reruns: the chart stays at its 640px default for the page's life
  // (the same bug as history-chart.tsx, "THE REF GOES ON BOTH BRANCHES").
  const width = chartWidth(useElementSize(hostRef).w);

  const multiple = sessions.length > 1;

  return (
    <div ref={hostRef} className="flex flex-col gap-5">
      {!loaded ? null : sessions.map((session) => {
        // Only a session keyed to this exact service has rows in its lane (see linkBaptisms).
        const win = session.serviceKey === serviceKey
          ? sessionWindow(session.startedAt, session.finishedAt, { live: false, nowMs: 0 })
          : null;
        const sessionOnlySpans = win ? sessionSpans(spans, win.startMs, win.endMs) : [];
        const hasChart = !error && win && sessionOnlySpans.length > 0;
        return (
          <div key={session.id} className="flex flex-col gap-3">
            {multiple && (
              <span className="text-caption2 font-medium uppercase tracking-wider text-fg-subtle">
                Session · {formatClock(session.startedAt)}
              </span>
            )}
            {hasChart ? (
              <>
                <PastSessionChart
                  width={width}
                  win={win}
                  spans={sessionOnlySpans}
                  planItems={clipToSession(planLaneItems(items), win.startMs, win.endMs)}
                  reduced={reduced}
                  measure={measure}
                />
                <Legend />
              </>
            ) : error ? (
              <ErrorNote>Couldn't load the timing lane. Reload the page to try again.</ErrorNote>
            ) : (
              <EmptyNote text="No timing detail was recorded for this session." />
            )}
            <PeopleTable people={session.people} />
          </div>
        );
      })}
    </div>
  );
}

/** The deepest lane index in use, or -1. */
function maxLane(segments: readonly LaneSegment[]): number {
  return segments.reduce((m, s) => Math.max(m, s.lane), -1);
}

export interface SessionChartProps {
  state: BaptismState;
  /** A hovered timer segment's figures for the header strip; null when none is hovered, and once more on unmount. */
  onHover?: (figures: StatFigure[] | null) => void;
}

export function SessionChart({ state, onHover }: SessionChartProps) {
  const serviceKey = state.serviceKey ?? null;
  // "Live" means the wall clock keeps moving (armed and paused close their last span,
  // see baptism-lane.ts): the domain and trailing gap grow toward now.
  const live = state.phase !== "idle";

  const { spans, loaded, error } = useSessionLane(serviceKey);
  const currentTimeline = useServiceTimeline();
  const { items: pastItems, error: planError } = usePastPlanItems(serviceKey, !live);
  // The live timeline can outrun this session, so use it only while its serviceKey matches.
  const rawPlanItems: ServiceTimelineItem[] =
    live && currentTimeline?.serviceKey === serviceKey ? currentTimeline.items : !live ? pastItems : [];

  const now = useServerNow(1000, live);
  const reduced = prefersReducedMotion();

  const [laneKeys, toggleLane] = useStoredKeys(SESSION_LANES_STORAGE_KEY, SESSION_LANE_KEYS, SESSION_LANE_KEYS);
  const showPlanLane = laneKeys.includes("planItems");

  const hostRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  // The ref goes on the always-rendered content div, not SessionSvg's wrapper: while the
  // lane loads, no branch renders SessionSvg, so a ref there is absent when the hook runs
  // once on mount and never gets a second chance (see HistorySessionChart).
  // jsdom reports 0 for every box; keep the default rather than collapsing.
  const width = chartWidth(useElementSize(hostRef).w);

  const measure = useMemo(() => makeTextMeasurer(LANE_FONT), []);
  // `now` is a once-a-second sample (useServerNow), but a press stamps its new span at
  // the exact instant, which can be later than that sample since the push-triggered lane
  // refetch resolves well inside the second. Without folding the latest span's start in,
  // sessionSpans would filter out the span just opened (and clip the one it closed) for up
  // to a second. The window is this session's own start/finish, never from spans or items.
  const latestSpanStartMs = spans.length ? Date.parse(spans[spans.length - 1]!.startedAt) : NaN;
  const liveNowMs = live && Number.isFinite(latestSpanStartMs) ? Math.max(now, latestSpanStartMs) : now;
  const win = sessionWindow(state.sessionStartedAt, state.finishedAt, { live, nowMs: liveNowMs });
  // Plain calls, not useMemo: both are one small array map (tens of spans at most), and
  // `rawPlanItems`, fresh each render from two hook results, would only move the
  // "changes every render" problem into a dependency array.
  const sessionOnlySpans = win ? sessionSpans(spans, win.startMs, win.endMs) : [];
  const timerItems = timerLaneItems(sessionOnlySpans);
  const planItems = win ? clipToSession(planLaneItems(rawPlanItems), win.startMs, win.endMs) : [];

  const { hoverX, onMove, onLeave } = useLaneHover(svgRef, width);

  return (
    <div id="s-session" className="su-card flex flex-col">
      <div className="flex items-center gap-2 border-b border-line px-4 py-3">
        <h2 className="text-body font-semibold text-fg">Session</h2>
        <span className="flex-1" />
        <CustomizePopover
          label="Customize the Session chart"
          groups={[{ id: "lanes", label: "Lanes", options: [{ key: "planItems", label: "Plan items" }] }]}
          selected={laneKeys}
          onToggle={(key) => toastStoreFailure(toggleLane(key))}
        />
      </div>
      <div ref={hostRef} className="flex flex-col gap-3 p-4">
        {!loaded ? null : !serviceKey ? (
          live ? (
            // The timer IS running with no PCO service open (emitRaw's `raw: no
            // service open, session not archived` case), so "draws once the timer
            // starts" would be false: nothing is being written for this chart.
            <EmptyNote text="No service is open, so this session's presses are not being archived and the chart has nothing to draw." />
          ) : (
            <EmptyNote text="No session recorded yet — the chart draws once the timer starts." />
          )
        ) : error ? (
          // Not an empty note: a failed fetch is not a session that recorded nothing. The
          // lane refetches on mount and on a live baptism:state push, which only a press
          // sends, so a finished session is told to reload rather than promised a retry.
          <ErrorNote>
            {live
              ? "Couldn't load the timing lane — it tries again at the next press."
              : "Couldn't load the timing lane. Reload the page to try again."}
          </ErrorNote>
        ) : !win || sessionOnlySpans.length === 0 ? (
          <EmptyNote text="No timing detail was recorded for this session." />
        ) : (
          <SessionSvg
            svgRef={svgRef}
            width={width}
            win={win}
            live={live}
            now={now}
            reduced={reduced}
            measure={measure}
            spans={sessionOnlySpans}
            timerItems={timerItems}
            planItems={planItems}
            showPlanLane={showPlanLane}
            hoverX={hoverX}
            onMove={onMove}
            onLeave={onLeave}
            onHover={onHover}
          />
        )}
        {/* Only when the plan lane would draw and look empty unexplained. */}
        {showPlanLane && planError && (
          <p role="alert" className="text-caption2 text-danger-11">
            Plan items could not be loaded; the log has the details.
          </p>
        )}
        <Legend />
      </div>
    </div>
  );
}

function EmptyNote({ text }: { text: string }) {
  return (
    <div className="rounded-lg border border-dashed border-line-strong px-4 py-10 text-center text-caption1 text-fg-muted">
      {text}
    </div>
  );
}

function Legend() {
  const swatch = (bg: string, outline?: boolean) => (
    <span
      className={outline ? "inline-block size-2.5 rounded-[2px] border border-line-strong" : "inline-block size-2.5 rounded-[2px]"}
      style={{ background: bg }}
    />
  );
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption2 text-fg-muted">
      <span className="inline-flex items-center gap-1.5">
        {swatch(TESTIMONY_FILL)}
        Testimony
      </span>
      <span className="inline-flex items-center gap-1.5">
        {swatch(BAPTISM_FILL)}
        Baptism
      </span>
      <span className="inline-flex items-center gap-1.5">
        {swatch("var(--color-fill)", true)}
        Not counted (gap, pause)
      </span>
      <span className="inline-flex items-center gap-1.5">
        {swatch("var(--color-surface-raised)", true)}
        Plan item
      </span>
    </div>
  );
}

interface SessionSvgProps {
  svgRef: React.RefObject<SVGSVGElement | null>;
  width: number;
  win: { startMs: number; endMs: number };
  live: boolean;
  now: number;
  reduced: boolean;
  measure: (s: string) => number;
  spans: BaptismSpan[];
  timerItems: TimerLaneItem[];
  planItems: LaneItem[];
  /** Off, the layout closes up to the timer lane's height (no empty row left behind). */
  showPlanLane: boolean;
  hoverX: number | null;
  onMove: (e: React.PointerEvent<SVGSVGElement>) => void;
  onLeave: () => void;
  onHover?: (figures: StatFigure[] | null) => void;
}

function SessionSvg({
  svgRef,
  width,
  win,
  live,
  now,
  reduced,
  measure,
  spans,
  timerItems,
  planItems,
  showPlanLane,
  hoverX,
  onMove,
  onLeave,
  onHover,
}: SessionSvgProps) {
  const plotX0 = PAD_L;
  const plotX1 = Math.max(plotX0 + 40, width - PAD_R);
  const domainStartMs = win.startMs;
  const domainEndMs = win.endMs;
  const laneOpts = { domainStartMs, domainEndMs, liveEdgeMs: domainEndMs, plotX0, plotX1 };

  const timerSegments = laneSegments(timerItems, laneOpts) as (LaneSegment & { item: TimerLaneItem })[];
  const planSegments = laneSegments(planItems, laneOpts);
  const gaps = gapSpans(spans, new Date(domainEndMs).toISOString());

  const timerLanes = Math.max(1, maxLane(timerSegments) + 1);
  const planLanes = showPlanLane ? Math.max(1, maxLane(planSegments) + 1) : 0;
  const timerY0 = PAD_T;
  const timerBandH = timerLanes * ROW_H + (timerLanes - 1) * ROW_GAP;
  const planY0 = timerY0 + timerBandH + (showPlanLane ? LANE_SPACING : 0);
  const planBandH = showPlanLane ? planLanes * ROW_H + (planLanes - 1) * ROW_GAP : 0;
  const axisY = planY0 + planBandH + 8;
  const H = axisY + AXIS_H + 6;

  const xOf = (ms: number) => {
    const span = domainEndMs - domainStartMs || 1;
    return plotX0 + ((ms - domainStartMs) / span) * (plotX1 - plotX0);
  };
  // Elapsed minutes ("0m", "1m"), not a clock time; see sessionAxisTicks.
  const axisText = (t: number) => sessionAxisLabel(t, domainStartMs);
  const ticks = useMemo(() => sessionAxisTicks(domainStartMs, domainEndMs), [domainStartMs, domainEndMs]);
  const labelledTicks = keepAxisLabels(ticks, { xOf, text: axisText, measure, plotX0, plotX1 });

  // segmentAt returns the declared LaneSegment, losing the TimerLaneItem narrowing; assert it back.
  const hoveredTimerSeg = hoverX != null
    ? (segmentAt(timerSegments, hoverX, "service") as (LaneSegment & { item: TimerLaneItem }) | null)
    : null;
  // A running span's endedAt stays null, so a key built from it alone is identical the
  // whole time the pointer rests on it: the effect below would never rerun and the
  // header's hover figures would freeze while the bar and Timer card keep counting.
  // Folding in domainEndMs (recomputed every 1s render) keeps the key moving while the
  // span is open and leaves a closed segment's key (endedAt wins) its own identity only.
  const hoveredKey = hoveredTimerSeg
    ? `${hoveredTimerSeg.item.itemId}-${hoveredTimerSeg.item.endedAt ?? `running-${Math.floor(domainEndMs / 1000)}`}`
    : "";
  const hoverFigs = hoveredTimerSeg ? timerHoverFigures(hoveredTimerSeg.item, domainEndMs) : null;
  const onHoverRef = useLatestRef(onHover);
  useEffect(() => {
    onHoverRef.current?.(hoverFigs);
    // `hoverFigs` is a fresh array every render; `hoveredKey` is what is IN it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoveredKey]);
  useEffect(() => () => onHoverRef.current?.(null), [onHoverRef]);

  const lastSpan = spans[spans.length - 1];
  const running = live && !!lastSpan && lastSpan.endedAt === null;

  return (
    <div className="lane-wrap">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${width} ${H}`}
        width="100%"
        height={H}
        className="block select-none"
        role="img"
        aria-label="Baptism session timeline"
        onPointerMove={onMove}
        onPointerLeave={onLeave}
      >
        {ticks.map((t) => {
          const x = xOf(t);
          return (
            <g key={t}>
              <line x1={x} y1={timerY0 - 4} x2={x} y2={axisY} stroke="var(--color-line)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
              {labelledTicks.has(t) && (
                <text x={x} y={axisY + 14} textAnchor="middle" className="fill-fg-subtle font-mono text-[11px] tabular-nums">
                  {axisText(t)}
                </text>
              )}
            </g>
          );
        })}

        <text x={4} y={timerY0 + ROW_H / 2 + 4} className="fill-fg-subtle font-mono text-[11px]">timer</text>
        {showPlanLane && (
          <text x={4} y={planY0 + ROW_H / 2 + 4} className="fill-fg-subtle font-mono text-[11px]">plan</text>
        )}

        {gaps.map((g, i) => {
          const x0 = Math.min(plotX1, Math.max(plotX0, xOf(Date.parse(g.startedAt))));
          const x1 = Math.min(plotX1, Math.max(plotX0, xOf(Date.parse(g.endedAt))));
          const w = Math.max(0, x1 - x0);
          if (w <= 0) return null;
          const fits = measure("not counted") + LANE_LABEL_PADDING <= w;
          return (
            <g key={`gap-${i}`} data-gap={i}>
              <rect
                x={x0}
                y={timerY0}
                width={w}
                height={ROW_H}
                rx={3}
                fill="var(--color-fill)"
                stroke="var(--color-line-strong)"
                strokeWidth={1}
                strokeDasharray="3 3"
                vectorEffect="non-scaling-stroke"
              />
              {fits && (
                <text x={x0 + w / 2} y={timerY0 + ROW_H / 2 + 4} textAnchor="middle" className="fill-fg-subtle font-mono text-[10px]">
                  not counted
                </text>
              )}
            </g>
          );
        })}

        {timerSegments.filter((s) => s.visible).map((seg) => {
          const y = timerY0 + seg.lane * (ROW_H + ROW_GAP);
          const w = Math.max(0, seg.x1 - seg.x0);
          const label = laneLabel(seg.item, w, measure);
          const isTestimony = seg.item.kind === "testimony";
          const hovered = hoveredTimerSeg?.item.itemId === seg.item.itemId;
          const openLive = live && seg.item.endedAt === null;
          return (
            <g key={seg.item.itemId} data-timer-segment={seg.item.itemId}>
              <rect
                x={seg.x0}
                y={y}
                width={w}
                height={ROW_H}
                rx={4}
                fill={isTestimony ? TESTIMONY_FILL : BAPTISM_FILL}
                stroke={hovered ? "var(--color-accent)" : openLive ? "var(--color-fg)" : undefined}
                strokeWidth={hovered ? 2 : openLive ? 1.5 : undefined}
                vectorEffect="non-scaling-stroke"
              />
              {label.kind !== "none" && (
                <text
                  x={seg.x0 + w / 2}
                  y={y + ROW_H / 2 + 4}
                  textAnchor="middle"
                  pointerEvents="none"
                  className="fill-on-accent text-[11px] font-semibold"
                >
                  {label.text}
                </text>
              )}
            </g>
          );
        })}

        {showPlanLane &&
          planSegments.filter((s) => s.visible).map((seg, i) => {
            const y = planY0 + seg.lane * (ROW_H + ROW_GAP);
            const w = Math.max(0, seg.x1 - seg.x0);
            const label = laneLabel(seg.item, w, measure);
            return (
              <g key={`${seg.item.itemId}-${i}`} data-plan-segment={seg.item.itemId}>
                <rect
                  x={seg.x0}
                  y={y}
                  width={w}
                  height={ROW_H}
                  rx={4}
                  fill="var(--color-surface-raised)"
                  stroke="var(--color-line-strong)"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
                {label.kind !== "none" && (
                  <text x={seg.x0 + 8} y={y + ROW_H / 2 + 4} pointerEvents="none" className="fill-fg-muted text-[11px]">
                    {label.text}
                  </text>
                )}
              </g>
            );
          })}

        {running && (
          <>
            <line
              x1={xOf(now)}
              y1={timerY0 - 6}
              x2={xOf(now)}
              y2={axisY}
              stroke="var(--color-fg)"
              strokeWidth={1}
              opacity={0.45}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              data-live-edge=""
              cx={xOf(now)}
              cy={timerY0 - 6}
              r={4}
              fill="var(--color-live-9)"
              className={reduced ? undefined : "su-history-pulse"}
            />
          </>
        )}
      </svg>
    </div>
  );
}
