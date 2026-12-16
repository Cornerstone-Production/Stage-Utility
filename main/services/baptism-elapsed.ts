// How long the segment currently being timed has run.
//
// A segment is time already banked plus time since it last resumed, so a pause is
// expressible and the server and the display compute the same value from two fields:
//
//   accum = 0,   startedAt = t0      → running
//   accum = 90s, startedAt = null    → paused, 90s banked
//   accum = 90s, startedAt = t1      → resumed, counting on from 90s

export interface Segment {
  /** Milliseconds banked by earlier runs of this segment. */
  segmentAccumMs?: number;
  /** When the current run began, or null while paused (or armed — see below). */
  segmentStartedAt?: string | null;
  /** Grouped baptisms: phase begun, no clock yet; unlike a pause there is nothing to resume. */
  armed?: boolean;
}

/** Elapsed milliseconds for a segment, paused or running. */
export function segmentElapsedMs(seg: Segment, now = Date.now()): number {
  const banked = Math.max(0, seg.segmentAccumMs ?? 0);
  if (!seg.segmentStartedAt) return banked;
  const started = Date.parse(seg.segmentStartedAt);
  if (!Number.isFinite(started)) return banked;
  return banked + Math.max(0, now - started);
}

/** True when the segment exists, is not currently counting, and has time banked
 *  to resume — an armed segment is also not counting but has nothing to resume,
 *  so it must not read as paused. */
export function isPaused(seg: Segment, phase: string): boolean {
  return phase !== "idle" && !seg.armed && !seg.segmentStartedAt;
}
