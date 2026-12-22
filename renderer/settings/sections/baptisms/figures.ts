// The Baptisms tab's stat strip. `count` and the two averages come off
// summarizeBaptism so the "baptized only once baptizeMs is real" rule lives once.

import { segmentElapsedMs } from "@main/services/baptism-elapsed";

import { summarizeBaptism, fmtClock } from "../../../main/use-baptism-state";
import type { StatFigure } from "../history-chart";

/** Every figure the strip can show, in the mockup's order: Customize's offering. */
export const BAPTISM_FIGURES = [
  { key: "count", label: "Baptized" },
  { key: "timed", label: "Timed" },
  { key: "wall", label: "Wall clock" },
  { key: "gap", label: "Not counted" },
  { key: "avgTestimony", label: "Avg testimony" },
  { key: "avgBaptism", label: "Avg baptism" },
] as const;

export const BAPTISM_FIGURE_KEYS = BAPTISM_FIGURES.map((f) => f.key);

// Per-browser view preference (see prefs.ts). All six show by default.
export const BAPTISM_FIGURES_STORAGE_KEY = "baptism:visibleFigures";
export const DEFAULT_BAPTISM_FIGURES: string[] = [...BAPTISM_FIGURE_KEYS];

/**
 * `now` is the caller's clock, never read here. WALL CLOCK is start to finish (or
 * to now while running); TIMED is every banked split plus the pending testimony
 * and the running segment; NOT COUNTED is the difference (walk, prayer, pauses,
 * the armed wait).
 */
export function baptismFigures(state: BaptismState, now: number): StatFigure[] {
  const sum = summarizeBaptism(state);
  const live = state.phase !== "idle";
  const liveMs = live ? segmentElapsedMs(state, now) : 0;
  const pendingMs = state.pendingTestimonyMs ?? 0;
  const timedMs = sum.totalMs + pendingMs + liveMs;

  const startMs = state.sessionStartedAt ? Date.parse(state.sessionStartedAt) : NaN;
  // An unparseable finishedAt falls back to `now` rather than showing "NaN:NaN".
  const parsedFinish = state.finishedAt ? Date.parse(state.finishedAt) : NaN;
  const endMs = Number.isFinite(parsedFinish) ? parsedFinish : now;
  const wallMs = Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : null;
  const gapMs = wallMs != null ? Math.max(0, wallMs - timedMs) : null;

  const testified = state.people.length;

  return [
    { key: "count", label: "Baptized", value: String(sum.count) },
    { key: "timed", label: "Timed", value: wallMs != null ? fmtClock(timedMs) : "—", sub: "testimony + baptism" },
    { key: "wall", label: "Wall clock", value: wallMs != null ? fmtClock(wallMs) : "—", sub: "start to finish" },
    { key: "gap", label: "Not counted", value: gapMs != null ? fmtClock(gapMs) : "—", sub: "gap between phases" },
    {
      key: "avgTestimony",
      label: "Avg testimony",
      value: testified ? fmtClock(sum.avgTestimonyMs) : "—",
      color: "var(--color-accent)",
    },
    {
      key: "avgBaptism",
      label: "Avg baptism",
      value: sum.count ? fmtClock(sum.avgBaptizeMs) : "—",
      color: "var(--color-live-11)",
    },
  ];
}
