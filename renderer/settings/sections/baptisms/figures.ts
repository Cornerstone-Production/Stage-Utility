// The Baptisms tab's stat strip, a pure function over BaptismState + "now" (testable
// without a DOM or timer, see figures.test.ts). `count` and the two averages come off
// summarizeBaptism, not a second derivation: a person counts as baptized only once
// baptizeMs is real (a grouped session's `people` fills during the testimony pass,
// before anyone is in the water), and a second copy is a second place that rule must
// stay right.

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

// Per-browser view preference (see prefs.ts). All six show by default: unlike the
// sound strip's five, no one figure here is obviously secondary.
export const BAPTISM_FIGURES_STORAGE_KEY = "baptism:visibleFigures";
export const DEFAULT_BAPTISM_FIGURES: string[] = [...BAPTISM_FIGURE_KEYS];

/**
 * `now` is the caller's clock (the server's, ticking only while a session is live),
 * never read here so this stays pure; it matters only for a started, unfinished
 * session. WALL CLOCK is real time, start to finish (or to now while running). TIMED is
 * what got measured: every banked split (summarizeBaptism's totalMs), the just-closed
 * testimony awaiting its baptism (pendingTestimonyMs, per-person mode only, between
 * baptized() and next()), and the running segment. NOT COUNTED is the difference:
 * vows, prayer, the walk to the water, an explicit pause, or the armed wait for the
 * first person (BaptismState.armed: nothing banked, nothing running, wall keeps moving).
 * A person's own time is press to press, never time submerged; so is this.
 */
export function baptismFigures(state: BaptismState, now: number): StatFigure[] {
  const sum = summarizeBaptism(state);
  const live = state.phase !== "idle";
  const liveMs = live ? segmentElapsedMs(state, now) : 0;
  const pendingMs = state.pendingTestimonyMs ?? 0;
  const timedMs = sum.totalMs + pendingMs + liveMs;

  const startMs = state.sessionStartedAt ? Date.parse(state.sessionStartedAt) : NaN;
  // An unparseable finishedAt falls back to `now` rather than propagating NaN into
  // every figure below as "NaN:NaN" (fmtDate is as defensive about a bad timestamp).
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
