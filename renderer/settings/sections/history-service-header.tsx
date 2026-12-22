// The sticky header of one service's History page: identity, actions, six KPIs
// on the stat strip's scale, and a nav that follows the section on screen.
//
// NOT unit-tested where jsdom cannot see it (`position: sticky`, the KPI row's
// phone scroller, the separator before Delete are all stylesheet): driven in a
// real browser at 1280 and 600 wide. Tested: `serviceKpis`, the recording pill,
// the destructive action, and the nav highlight through a stubbed IntersectionObserver.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ClockIcon, CopyIcon, GitMergeIcon, RotateCcwIcon, Trash2Icon, WrenchIcon } from "lucide-react";

import { cn } from "../../lib/cn";
import { prefersReducedMotion } from "../../lib/reduced-motion";
import { Button } from "../../components/ui";
import { StatStrip, type StatFigure } from "./history-chart";

import { servicePeakLevel, type ServicePeakLevel } from "./spl-history-section";
import { peakLabel, type PlotPrefs } from "./sound-plot";
import { fmtDelta, fmtDur, fmtTime, isCountedItem, summarize } from "./overview-data";
import { QUIET_LINK } from "../../lib/link-classes";
import { observeResize } from "../../lib/use-element-size";

/** Mean per-item over/under (seconds) + how many ran over, for items with both planned and actual times. The text report imports it. */
export function overrunStats(tl: ServiceTimeline) {
  const deltas = tl.items
    .filter((it) => isCountedItem(it, tl) && it.plannedLengthSec != null && it.actualDurationSec != null)
    .map((it) => (it.actualDurationSec as number) - (it.plannedLengthSec as number));
  if (!deltas.length) return { avg: null as number | null, over: 0, total: 0 };
  return {
    avg: deltas.reduce((a, b) => a + b, 0) / deltas.length,
    over: deltas.filter((d) => d > 0).length,
    total: deltas.length,
  };
}

/** The three sections the nav links to, in page order. The ids are real element ids; the links are plain anchors. */
export const SERVICE_SECTIONS = [
  { id: "history-rundown", label: "Rundown" },
  { id: "history-attendance", label: "Attendance" },
  { id: "history-sound", label: "Sound" },
] as const;

/** "recording", in green, while a record is still open: one component for both pages
 *  that say it (a service's own page and the arrival-ramp page before its first item).
 *  The pulse is the chart's live-edge beat, on opacity (`r` does nothing on an HTML
 *  dot), dropped outright under reduced motion to avoid a one-frame flash. */
export function RecordingPill() {
  return (
    <span
      data-testid="recording-pill"
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-live-9/45 bg-live-9/12 px-2 py-0.5 text-[10px] font-semibold text-live-11"
    >
      <RecordingDot />
      recording
    </span>
  );
}

/** The pill's dot on its own, for a list row. ONE definition so pill and row share
 *  colour and beat. `label` names it where it stands alone; inside the pill it is
 *  hidden from a screen reader rather than read twice. */
export function RecordingDot({ label }: { label?: string } = {}) {
  const reduced = prefersReducedMotion();
  return (
    <span
      data-testid={label ? "recording-dot" : undefined}
      aria-hidden={label ? undefined : "true"}
      role={label ? "img" : undefined}
      aria-label={label}
      title={label}
      className={cn("inline-block size-1.5 shrink-0 rounded-full bg-live-9", !reduced && "su-history-pulse-dot")}
    />
  );
}

/** What the peak-level figure says when there is no level, per reason. */
const LEVEL_EMPTY_NOTE: Record<ServicePeakLevel["kind"], string | undefined> = {
  level: undefined,
  "no-record": "no sound recorded",
  "no-metrics": "no metrics recorded",
  "no-samples": "no peak recorded",
};

/** Figures for a service whose sound record could not be READ: "sound unavailable"
 *  (the Trends card's words), never "no sound recorded", which is a claim about the service. */
export function markSoundUnavailable<F extends StatFigure & { sub?: string }>(figures: F[]): F[] {
  return markLevel(figures, "sound unavailable");
}

/** Figures for a service whose sound record is still being READ. */
function markSoundLoading<F extends StatFigure & { sub?: string }>(figures: F[]): F[] {
  return markLevel(figures, "loading");
}

function markLevel<F extends StatFigure & { sub?: string }>(figures: F[], sub: string): F[] {
  return figures.map((f) => (f.key === "level" ? { ...f, sub } : f));
}

/** Everything derived from one recording that a figure about it is built from: ONE
 *  derivation for the header's six KPIs and the All services row's four. */
function serviceFigureParts(timeline: ServiceTimeline, spl: ServiceSplHistory | null, plot: PlotPrefs, now?: number) {
  const sum = summarize(timeline, now);
  const over = overrunStats(timeline);
  const firstStartMs = Date.parse(sum.firstStart);
  const projectedEnd =
    sum.planned != null && Number.isFinite(firstStartMs)
      ? new Date(firstStartMs + sum.planned * 1000).toISOString()
      : null;
  const totalDelta = sum.planned != null ? sum.actual - sum.planned : null;
  // The last COUNTED item's end: neither the trailing buffer nor a pre-service item is when it ended.
  const actualEnd =
    [...timeline.items].reverse().find((it) => isCountedItem(it, timeline) && it.endedAt)?.endedAt ??
    timeline.endedAt ??
    null;
  return { sum, over, projectedEnd, totalDelta, actualEnd, peakLevel: servicePeakLevel(spl, plot) };
}

/** The six figures in the header row. Pure, so the early/late sign and the "3 of 12
 *  over" tail are testable without a DOM. `now` is consulted only while the record is
 *  open, so Actual ticks up. */
export function serviceKpis(
  timeline: ServiceTimeline,
  attendance: ServiceAttendanceSummary | null,
  spl: ServiceSplHistory | null,
  /** What the peak figure plots: the Trends metric, unless this browser chose its own. */
  plot: PlotPrefs,
  now?: number,
): (StatFigure & { sub?: string })[] {
  return serviceKpisFrom(serviceFigureParts(timeline, spl, plot, now), attendance);
}

/** The formatting half, over parts already derived, so a caller wanting both does not derive twice. */
function serviceKpisFrom(
  parts: ReturnType<typeof serviceFigureParts>,
  attendance: ServiceAttendanceSummary | null,
): (StatFigure & { sub?: string })[] {
  const { sum, over, projectedEnd, totalDelta, actualEnd, peakLevel } = parts;
  return [
    {
      key: "started",
      label: "Started",
      value: fmtTime(sum.firstStart),
      // More than a minute late is the one timing figure worth a colour.
      color: sum.lateStartSec != null && sum.lateStartSec > 60 ? "var(--color-warn-11)" : undefined,
      // "on time", not "±0:00 late": `fmtDelta` spells zero "±0:00", which the word after it contradicts.
      sub:
        sum.lateStartSec == null
          ? undefined
          : sum.lateStartSec === 0
            ? "on time"
            : `${fmtDelta(sum.lateStartSec)} ${sum.lateStartSec > 0 ? "late" : "early"}`,
    },
    {
      key: "planned",
      label: "Planned",
      value: fmtDur(sum.planned),
      sub: projectedEnd ? `ends ${fmtTime(projectedEnd)}` : undefined,
    },
    {
      key: "actual",
      label: "Actual",
      value: fmtDur(sum.actual),
      color: "var(--color-accent)",
      sub:
        [totalDelta != null ? `${fmtDelta(totalDelta)} vs plan` : null, actualEnd ? `ended ${fmtTime(actualEnd)}` : null]
          .filter(Boolean)
          .join(" · ") || undefined,
    },
    {
      key: "overrun",
      label: "Avg overrun",
      value: over.avg != null ? fmtDelta(over.avg) : "—",
      color: over.avg != null && over.avg > 0 ? "var(--color-danger-11)" : undefined,
      sub: over.total ? `${over.over} of ${over.total} over` : undefined,
    },
    {
      key: "attendance",
      // ATTENDANCE IS PEOPLE IN THE ROOM (`peakOccupancy`); entries is the cumulative
      // door count, which double-counts anyone who steps out and back. Both are the
      // recorder's stored fields, so the header, Attendance card, report and layouts
      // quote one number each. Labelled "Peak in room", the All services row's words:
      // "Peak attendance" (the mockup's) did not distinguish itself from the door count.
      label: "Peak in room",
      value: attendance && attendance.peakOccupancy > 0 ? attendance.peakOccupancy.toLocaleString() : "—",
      sub: attendance ? `${attendance.peakAttendance.toLocaleString()} entries` : undefined,
    },
    {
      key: "level",
      // Named after the metric it read (a church metering LCeq is not told LAeq).
      label: peakLevel.kind === "level" ? peakLabel(peakLevel.metric, "prefix") : "Peak level",
      value: peakLevel.kind === "level" ? `${Math.round(peakLevel.db)} dB` : "—",
      // WHY there is no level: only one of these is a fault in the recording.
      sub: LEVEL_EMPTY_NOTE[peakLevel.kind],
    },
  ];
}

/**
 * The figures one row of All services carries, and the time it started.
 *
 * PICKED OUT of `serviceKpis` by key, so a row and the page it opens cannot quote
 * different numbers. Four of the six: "how full, how long, how far off, how loud".
 * Two presentational differences:
 *   - `Actual` is "Ran", or "Running" while the record is open.
 *   - versus-plan is its own figure here and DROPPED while the record is open: half a
 *     plan not yet run shows as "−38:45", which reads as a service running short.
 * `started` comes back separately: it is the row's left-hand identity, not a figure.
 */
export function serviceRowFigures(
  timeline: ServiceTimeline,
  attendance: ServiceAttendanceSummary | null,
  spl: ServiceSplHistory | null,
  plot: PlotPrefs,
  now?: number,
): { started: StatFigure & { sub?: string }; figures: (StatFigure & { sub?: string })[] } {
  const live = timeline.endedAt == null;
  const at = live ? now : undefined;
  // ONE derivation: a second `serviceFigureParts` call would run `summarize` and
  // `overrunStats` over every item of every row twice.
  const parts = serviceFigureParts(timeline, spl, plot, at);
  const by = new Map(serviceKpisFrom(parts, attendance).map((k) => [k.key, k]));
  const pick = (key: string): StatFigure & { sub?: string } =>
    by.get(key) ?? { key, label: key, value: "—" };
  const { totalDelta } = parts;
  const actual = pick("actual");
  return {
    started: pick("started"),
    figures: [
      { ...pick("attendance"), sub: undefined },
      { ...actual, label: live ? "Running" : "Ran", sub: undefined },
      ...(live || totalDelta == null
        ? []
        : [
          {
            key: "vs-plan",
            label: "vs plan",
            value: fmtDelta(totalDelta),
            // As the header's Avg overrun: over is the one direction worth a colour.
            color: totalDelta > 0 ? "var(--color-danger-11)" : undefined,
          },
        ]),
      // The level's `sub` is KEPT: a bare "—" sends an operator to check a meter that is fine.
      pick("level"),
    ],
  };
}

/** Which of `ids` the operator is looking at, from an IntersectionObserver. Ratio-ranked,
 *  not first-hit (first-hit sat on Rundown the whole page). Stays on the first id
 *  where there is no IntersectionObserver: the nav still navigates, it just does not follow. */
export function useSectionNav(ids: readonly string[], headerBottom = 150): string {
  const key = ids.join("|");
  const [active, setActive] = useState<string>(ids[0] ?? "");
  useEffect(() => {
    const list = key.split("|").filter(Boolean);
    if (!list.length || typeof IntersectionObserver === "undefined") return;
    const ratios = new Map<string, number>();
    const obs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) ratios.set(e.target.id, e.isIntersecting ? e.intersectionRatio : 0);
        let best = "";
        let bestRatio = 0;
        for (const id of list) {
          const r = ratios.get(id) ?? 0;
          if (r > bestRatio) {
            bestRatio = r;
            best = id;
          }
        }
        if (best) setActive(best);
      },
      // Everything above the header's bottom edge is covered by it (a fixed 150px
      // chose Attendance while Sound filled a 600px window, where it is 220px tall).
      { rootMargin: `-${Math.round(headerBottom)}px 0px -30% 0px`, threshold: [0, 0.05, 0.25, 0.5, 0.75, 1] },
    );
    for (const id of list) {
      const el = document.getElementById(id);
      if (el) obs.observe(el);
    }
    return () => obs.disconnect();
    // `ids` is a fresh array on every render; `key` is its content.
  }, [key, headerBottom]);
  return active;
}

/**
 * How much of the scroller's top the sticky header covers, in px: the header's BOTTOM
 * EDGE against the pane's own top, not its height. A sticky element pins BELOW the
 * pane's top padding (16px at 1280, 0 on a phone via `sm:pt-4`), so reading the height
 * put every scroll target 16px too high and the padding cannot be a constant.
 *
 * Read by the one scrolling pane's `scroll-padding-top` (shell.tsx), which clears ANY
 * scroll target (anchor, focused input, find-in-page, `scrollIntoView`). The section
 * cards carry no scroll margin of their own: both would overshoot by a header's height.
 * jsdom reports every geometry as 0, so this is browser-verified only.
 */
export const HEADER_INSET_VAR = "--su-history-header-inset";

/**
 * A sticky header's own geometry, measured against the app's one scroller. Two
 * consumers, one measurement: the pane's `scroll-padding-top` (published as a custom
 * property, to reach an element this hook does not render) and a section nav's
 * `rootMargin` (the return value, the same edge against the viewport origin). The
 * height varies by page and width (184px at 1280, 220px at 600 for History's own), so
 * a fixed number was wrong in a real browser.
 *
 * A ResizeObserver, not a one-shot: the action group wraps on a narrow window and the
 * content comes and goes. Shared by History's ServiceHeader and the Baptisms tab's
 * BaptismHeader, so the two tabs' sections behave alike. jsdom reports every geometry
 * as 0; driven in a real browser on both tabs.
 */
export function useHeaderInset(ref: React.RefObject<HTMLElement | null>): number {
  const [bottom, setBottom] = useState(150);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const write = () => {
      const r = el.getBoundingClientRect();
      // The app's one scroller, by the name the router knows it by.
      const pane = el.closest<HTMLElement>("[data-scroll-restoration-id]");
      const paneTop = pane ? pane.getBoundingClientRect().top : 0;
      root.style.setProperty(HEADER_INSET_VAR, `${Math.max(0, Math.round(r.bottom - paneTop))}px`);
      setBottom(Math.round(r.bottom));
    };
    write();
    const drop = () => {
      // A stale inset would push the NEXT page's scroll targets down.
      root.style.removeProperty(HEADER_INSET_VAR);
    };
    const stop = observeResize(el, write);
    return () => {
      stop();
      drop();
    };
    // `ref` is a parameter, so exhaustive-deps cannot assume it is stable; it is for both callers.
  }, [ref]);
  return bottom;
}

export interface ServiceHeaderProps {
  timeline: ServiceTimeline;
  /** A summary is enough: the header quotes peaks, never samples. */
  attendance: ServiceAttendanceSummary | null;
  spl: ServiceSplHistory | null;
  /** The page's plot preferences (`usePlotPrefs`): what the peak figure plots. */
  plot: PlotPrefs;
  /** The sound record could not be read, so the level figure must not say "no sound recorded". */
  soundUnavailable?: boolean;
  /** The sound record has not been read yet; same reason, not a fault. */
  soundLoading?: boolean;
  /** Ticks every second while the record is open, so Actual counts up. */
  now?: number;
  readOnly?: boolean;
  /** Muted meta line: series · service type · date · time. Already formatted. */
  meta: string;
  onBack: () => void;
  onEditTimes: () => void;
  onCopyReport: () => void;
  /** Absent when there is no other recording that day to merge into. */
  onMerge?: () => void;
  onRebuild: () => void;
  onDelete: () => void;
  /** Live only — items before now stop counting toward the pacing readout. */
  onResetPacing: () => void;
  /** One of the service's actions is out: the writing ones are disabled until it answers. */
  busy?: boolean;
  /** The nav's list, SERVICE_SECTIONS by default; the caller passes a longer one for a
   *  service the Baptisms card applies to (no second const here that could drift). */
  sections?: readonly { id: string; label: string }[];
}

/** The way back from a service to the list, on this header and every page History draws for a service without one. */
export function AllServicesLink({ onClick }: { onClick: () => void }) {
  return (
    <button className={cn(QUIET_LINK, "self-start text-caption1")} onClick={onClick}>
      ← All services
    </button>
  );
}

export function ServiceHeader({
  timeline,
  attendance,
  spl,
  plot,
  soundUnavailable = false,
  soundLoading = false,
  now,
  readOnly = false,
  meta,
  onBack,
  onEditTimes,
  onCopyReport,
  onMerge,
  onRebuild,
  onDelete,
  onResetPacing,
  busy = false,
  sections = SERVICE_SECTIONS,
}: ServiceHeaderProps) {
  const live = timeline.endedAt == null;
  // The plotted metric is chosen in the Sound card's Customize, a different component;
  // `plot` is the page's one subscription, passed as a value so the memo depends on it.
  const kpis = useMemo(
    () => {
      const figures = serviceKpis(timeline, attendance, spl, plot, live ? now : undefined);
      if (spl) return figures;
      if (soundUnavailable) return markSoundUnavailable(figures);
      if (soundLoading) return markSoundLoading(figures);
      return figures;
    },
    [timeline, attendance, spl, plot, soundUnavailable, soundLoading, live, now],
  );

  // Geometry: see useHeaderInset.
  const ref = useRef<HTMLElement | null>(null);
  const bottom = useHeaderInset(ref);
  const active = useSectionNav(sections.map((s) => s.id), bottom);

  return (
    <header
      ref={ref}
      data-testid="history-service-header"
      className={cn(
        // The app's one scroller is the shell's <main>, so `sticky top-0` pins under the context bar.
        "@container sticky top-0 z-20 -mx-1 flex flex-col gap-3 bg-bg px-1 pb-2 pt-1",
        "border-b border-line",
        // `sticky top-0` pins BELOW the pane's padding; this paints the strip above in the page background.
        "before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-4 before:bg-bg before:content-['']",
      )}
    >
      <AllServicesLink onClick={onBack} />

      {/* Title beside the actions once the HEADER has room for both, not the viewport (at 640px the actions scrolled the page sideways). */}
      <div className="flex flex-col gap-3 @min-[44rem]:flex-row @min-[44rem]:items-start @min-[44rem]:justify-between">
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-title3 font-semibold text-fg">
            {timeline.planTitle ?? timeline.serviceKey}
          </span>
          <span className="flex items-center gap-2 text-caption1 text-fg-muted">
            <span className="truncate">{meta}</span>
            {live && <RecordingPill />}
          </span>
        </div>

        {/* Delete sits past a hairline because it cannot be undone. */}
        <div data-testid="history-actions" className="flex flex-wrap items-center gap-2 @min-[44rem]:shrink-0">
          {!readOnly && live && (
            <Button
              variant="filled"
              size="small"
              disabled={busy}
              onClick={onResetPacing}
              tooltip="Stop items before now from counting toward the pacing readout — the recording itself is untouched"
            >
              <RotateCcwIcon className="size-3.5 text-fg-muted" /> Reset pacing
            </Button>
          )}
          {!readOnly && (
            <Button
              variant="filled"
              size="small"
              onClick={onEditTimes}
              tooltip="Fix the recorded start/end (trims samples + items outside the window)"
            >
              <ClockIcon className="size-3.5 text-fg-muted" /> Edit times
            </Button>
          )}
          <Button variant="filled" size="small" onClick={onCopyReport} tooltip="Copy a full text report (timing + attendance + audio)">
            <CopyIcon className="size-3.5 text-fg-muted" /> Copy report
          </Button>
          {!readOnly && onMerge && (
            <Button
              variant="filled"
              size="small"
              disabled={busy}
              onClick={onMerge}
              tooltip="Merge this recording into another service (fixes a split service), then delete this one"
            >
              <GitMergeIcon className="size-3.5 text-fg-muted" /> Merge…
            </Button>
          )}
          {!readOnly && (
            <Button
              variant="filled"
              size="small"
              disabled={busy}
              onClick={onRebuild}
              tooltip="Recompute timing, sound and attendance from the raw rows, and merge in this service's baptism sessions — your per-item time corrections are kept"
            >
              <WrenchIcon className="size-3.5 text-fg-muted" /> Rebuild from raw
            </Button>
          )}
          {!readOnly && (
            <>
              <span aria-hidden="true" className="h-5 w-px bg-line-strong" />
              <Button
                variant="filled"
                size="small"
                disabled={busy}
                onClick={onDelete}
                className="text-danger-11 hover:bg-danger-9/12 active:bg-danger-9/20"
                tooltip="Delete this recording — timings, SPL and attendance"
              >
                <Trash2Icon className="size-3.5" /> Delete
              </Button>
            </>
          )}
        </div>
      </div>

      {/* `announce` off: a live region would read all six figures out every second. */}
      <div data-testid="service-kpis" className="max-sm:-mx-1 max-sm:px-1">
        <StatStrip figures={kpis} hover={null} live={null} announce={false} />
      </div>

      <nav aria-label="Sections of this service" className="flex items-center gap-1 text-caption1">
        {sections.map((s) => (
          <a
            key={s.id}
            href={`#${s.id}`}
            aria-current={active === s.id ? "true" : undefined}
            className={cn(
              "rounded-md px-2 py-1 transition-colors",
              active === s.id ? "bg-fill text-fg" : "text-fg-muted hover:bg-fill hover:text-fg",
            )}
          >
            {s.label}
          </a>
        ))}
      </nav>
    </header>
  );
}
