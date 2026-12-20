// Interpolate from a server anchor to avoid a 1 Hz push.

import type { ObsStatusDTO } from "../types/live.js";
import { formatHms } from "./duration-format.js";

/** As much of the OBS snapshot as the clock reads. */
export type RecordAnchor = Pick<
  ObsStatusDTO,
  "recording" | "recordPaused" | "recordAnchorMs" | "recordSampledAt"
>;

/** Return null without an anchor and hold at the anchor while paused. */
export function recordElapsedMs(s: RecordAnchor, at: number): number | null {
  if (!s.recording || s.recordAnchorMs == null) return null;
  if (s.recordPaused) return Math.max(0, s.recordAnchorMs);
  const sampled = Date.parse(s.recordSampledAt ?? "");
  if (!Number.isFinite(sampled)) return null;
  return Math.max(0, s.recordAnchorMs + (at - sampled));
}

/** "HH:MM:SS", hours unpadded past 99 — the shape OBS's own timecode has, minus
 *  the milliseconds nobody reads off a wall. */
export function formatRecordTimecode(ms: number): string {
  return formatHms(ms / 1000, { round: "floor", hours: "always", padHours: true });
}

/** Use serverNow for interpolation so the kiosk clock cannot skew the display. */
export function obsRecordTimecode(s: RecordAnchor | null, serverNow: number): string | null {
  if (!s) return null;
  const ms = recordElapsedMs(s, serverNow);
  return ms == null ? null : formatRecordTimecode(ms);
}
