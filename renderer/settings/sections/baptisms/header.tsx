// The Baptisms tab's sticky header. Mirrors history-service-header.tsx on purpose
// (RecordingPill, useSectionNav, useHeaderInset are reused) so sections of a page
// work the same on both tabs.
//
// Mirrored deliberately: a sticky band above an IntersectionObserver-highlighted nav,
// over a scroller shared with every route, must not swallow an anchor jump into the
// section below it; a second, differently-behaving solution would teach operators that
// sections work differently on two tabs. StatStrip and CustomizePopover come from the
// history-chart module every other section's figures use.
//
// Layout (sticky, the ResizeObserver measurement, the action group's wrap) is not
// unit-tested: jsdom loads no stylesheet and reports every geometry as 0. Drive it in
// a real browser, light and dark. baptismFigures is tested in figures.test.ts; the
// Rebuild button's logic (target, disabled reason, confirm) is in header.test.tsx.

import { useMemo, useRef } from "react";
import { CopyIcon, DownloadIcon, WrenchIcon } from "lucide-react";

import { cn } from "../../../lib/cn";
import { Button } from "../../../components/ui";
import { copyReport } from "../../../lib/copy-report";
import { useServerNow } from "../../../lib/server-clock";
import { fmtBaptizeMs, fmtClock, fmtDate } from "../../../main/use-baptism-state";
import { RecordingPill, useSectionNav, useHeaderInset } from "../history-service-header";
import { CustomizePopover, StatStrip, useStoredKeys, type StatFigure } from "../history-chart";
import {
  BAPTISM_FIGURES,
  BAPTISM_FIGURE_KEYS,
  BAPTISM_FIGURES_STORAGE_KEY,
  DEFAULT_BAPTISM_FIGURES,
  baptismFigures,
} from "./figures";
import { useServiceLive } from "./use-service-live";
import { baptismRebuildDisabledReason, rebuildTargetLabel, runBaptismRebuild } from "./rebuild";
import { toastStoreFailure } from "../../../lib/store-failure-toast";

/** The sections the nav links to, in page order. Ids live here so the nav and the
 *  cards in baptism-operator.tsx cannot disagree about where a link lands. */
export const BAPTISM_SECTIONS = [
  { id: "s-timer", label: "Timer" },
  { id: "s-session", label: "Session" },
  { id: "s-people", label: "People" },
  { id: "s-past", label: "Past sessions" },
  { id: "s-trends", label: "Trends" },
] as const;

/**
 * What the header says under the title. Reads only BaptismState, never the live
 * plan: `serviceTitle` is the session's own snapshot (taken in start(), kept through
 * finalize()), so a finished session keeps naming the service it ran during after the
 * live plan moves on. It is null only when idle and nothing has run this visit
 * (idleState()/reset() clear it together), the one case that returns the bare
 * "No session running".
 */
export function baptismSubline(state: BaptismState): string {
  if (state.phase !== "idle") {
    return state.serviceTitle
      ? `${state.serviceTitle} · ${fmtDate(state.sessionStartedAt ?? "")}`
      : fmtDate(state.sessionStartedAt ?? "");
  }
  if (!state.finishedAt) return "No session running";
  return state.serviceTitle ? `Session finished · ${state.serviceTitle}` : "Session finished";
}

/**
 * The Copy report text for the current (or just-finished) session. Not buildReport's
 * BAPTISMS section (service-history-section.tsx), which summarizes a finished
 * service's archived sessions: this one comes off the figures on screen, so the
 * pasted text cannot disagree with the strip.
 */
export function baptismReportText(state: BaptismState, figures: readonly StatFigure[]): string {
  const lines: string[] = [state.serviceTitle ?? "Baptisms"];
  if (state.sessionStartedAt) lines.push(fmtDate(state.sessionStartedAt));
  lines.push("", ...figures.map((f) => `${f.label}: ${f.value}`));
  if (state.people.length) {
    lines.push("", "PEOPLE");
    // fmtBaptizeMs, not fmtClock: a mid-testimony entry (baptizeMs 0) reads as a dash.
    state.people.forEach((p, i) =>
      lines.push(`${i + 1}. testimony ${fmtClock(p.testimonyMs)} · baptism ${fmtBaptizeMs(p.baptizeMs)}`),
    );
  }
  return lines.join("\n");
}

export interface BaptismHeaderProps {
  state: BaptismState;
  /** A hovered Session-chart segment's figures, replacing the at-rest strip while hovered. */
  hoverFigures?: StatFigure[] | null;
  /** Finished sessions, newest first; only `sessions[0]` is read (the Rebuild target when nothing is showing). */
  sessions: BaptismSession[];
  /** The fetch behind `sessions` failed: distinct from an empty list, so "nothing recorded yet" is never shown for a page that could not find out. */
  sessionsLoadFailed?: boolean;
  /** Called after Rebuild reaches the server, so Past sessions and Trends re-read the store. */
  onRebuilt: () => void;
}

export function BaptismHeader({
  state,
  hoverFigures = null,
  sessions,
  sessionsLoadFailed = false,
  onRebuilt,
}: BaptismHeaderProps) {
  // Ticks only while live: an idle or finished session's figures do not move, and the
  // shell is a persistent app (not a route that unmounts), so an idle ticker would
  // outlive the page for no reason.
  const now = useServerNow(1000, state.phase !== "idle");
  const [figureKeys, toggleFigure] = useStoredKeys(BAPTISM_FIGURES_STORAGE_KEY, BAPTISM_FIGURE_KEYS, DEFAULT_BAPTISM_FIGURES);
  const allFigures = useMemo(() => baptismFigures(state, now), [state, now]);
  const shown = useMemo(() => allFigures.filter((f) => figureKeys.includes(f.key)), [allFigures, figureKeys]);
  const displayed = hoverFigures ?? shown;

  // Rebuild targets the service this page shows (state.serviceKey survives past
  // Finish), else the newest past session's key; null when neither exists.
  const mostRecentSession = sessions[0] ?? null;
  const targetServiceKey = state.serviceKey ?? mostRecentSession?.serviceKey ?? null;

  // Named for the confirm below.
  const targetTitle = state.serviceKey ? state.serviceTitle : (mostRecentSession?.title ?? null);
  const targetDate = state.serviceKey ? (state.sessionStartedAt ?? state.finishedAt) : (mostRecentSession?.startedAt ?? null);
  const targetLabel = rebuildTargetLabel(targetTitle, targetDate);

  // Whether the SERVICE (not the baptism timer) is live, asked of the server: see useServiceLive.
  const liveCheck = useServiceLive(targetServiceKey);

  const disabledReason = baptismRebuildDisabledReason({
    targetServiceKey,
    liveStatus: liveCheck.status,
    sessionsLoadFailed,
    mostRecentSession,
  });

  const rebuildTooltip = disabledReason ?? "Recompute this service's baptism sessions from the raw rows in the data archive";

  async function onRebuild() {
    if (!targetServiceKey || disabledReason) return;
    await runBaptismRebuild({ serviceKey: targetServiceKey, targetLabel, liveCheck, onRebuilt });
  }

  // Measured, not a fixed number: the action group wraps to a second line on a narrow
  // window, so the settled height differs from the first render's (useHeaderInset).
  const ref = useRef<HTMLElement | null>(null);
  const bottom = useHeaderInset(ref);
  const active = useSectionNav(BAPTISM_SECTIONS.map((s) => s.id), bottom);

  return (
    <header
      ref={ref}
      data-testid="baptism-header"
      className={cn(
        // The app's one scroller is the shell's <main> (PAGE_SCROLLER_ID in shell.tsx), so `sticky top-0` pins under the context bar.
        "sticky top-0 z-20 -mx-1 flex flex-col gap-3 bg-bg px-1 pb-2 pt-1",
        "border-b border-line",
        "before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-4 before:bg-bg before:content-['']",
      )}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col">
          <span className="flex items-center gap-2">
            <span className="truncate text-title3 font-semibold text-fg">Baptisms</span>
            {state.phase !== "idle" && <RecordingPill />}
          </span>
          <span className="truncate text-caption1 text-fg-muted">{baptismSubline(state)}</span>
        </div>

        <div data-testid="baptism-actions" className="flex flex-wrap items-center gap-2 sm:shrink-0">
          <Button variant="filled" size="small" onClick={() => void copyReport(baptismReportText(state, allFigures), "baptism")} tooltip="Copy a plain-text summary of this session">
            <CopyIcon className="size-3.5 text-fg-muted" /> Copy report
          </Button>
          <Button variant="filled" size="small" onClick={() => window.location.assign("/api/history/export?include=baptisms")} tooltip="Download every baptism ever recorded, as a spreadsheet">
            <DownloadIcon className="size-3.5 text-fg-muted" /> Export
          </Button>
          <Button
            variant="filled"
            size="small"
            disabled={disabledReason != null}
            onClick={() => void onRebuild()}
            tooltip={rebuildTooltip}
          >
            <WrenchIcon className="size-3.5 text-fg-muted" /> Rebuild from raw
          </Button>
        </div>
      </div>

      {/* Not announced at rest: the figures change every second while a session records,
          and a polite live region would read all six out on every tick. A hovered
          segment is a static reading that changes only when the pointer moves to another
          segment, so that swap is announced. */}
      <div data-testid="baptism-kpis" className="max-sm:-mx-1 max-sm:px-1">
        <StatStrip
          figures={displayed}
          hover={null}
          live={null}
          announce={hoverFigures != null}
          right={
            <CustomizePopover
              label="Customize the Baptisms figures"
              groups={[{ id: "figures", label: "Figures", options: BAPTISM_FIGURES.map((f) => ({ ...f })) }]}
              selected={figureKeys}
              onToggle={(key) => toastStoreFailure(toggleFigure(key))}
            />
          }
        />
      </div>

      <nav aria-label="Sections of the Baptisms tab" className="flex items-center gap-1 text-caption1">
        {BAPTISM_SECTIONS.map((s) => (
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
