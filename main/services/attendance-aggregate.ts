// attendance-aggregate.ts — combining and re-deriving attendance records.
//
// Two paths put two recordings of one service's attendance together: History's
// "merge into" (history-edit.ts), which repairs a service split in two on one
// box, and an archive import (archive/merge-records.ts), which fills one box's
// gaps from another box's recording of the same service. Both have to solve the
// same problem first, and this is the one place that solves it.
//
// Each record stores `attendance` as the raw daily counter minus ITS OWN
// baseline: the counter's value when that record began (attendance-recorder.ts).
// Two records are therefore in two frames, and a sample from one cannot sit
// beside a sample from the other until both are shifted into a common one. The
// history merge learned that from a cliff to zero at the seam; the import merge
// had never shifted at all, so two boxes' series interleaved twenty people
// apart and the curve saw-toothed across the whole overlap.
//
// Pure: no stores, no recorders, no logging. A caller that cannot align two
// records is told so and says it on its own tag.

import type { AttendanceSample, ServiceAttendance } from "../types/history.js";

/** The slice of a record these functions read. Archive records arrive from a
 *  bundle unvalidated, so every field is treated as possibly absent. */
export interface AttendanceFrame {
  samples?: AttendanceSample[];
  attendanceBaseline?: number | null;
  attendanceUnaligned?: true;
}

/** A number that arithmetic can use, or null. Imported records are
 *  unvalidated, and a string or NaN that reaches a sum poisons every figure
 *  after it ("12" + 0 is "120"). */
export function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Oldest first. By time where both stamps parse, by text otherwise, so a record
 *  with a stamp Date cannot read still sorts the same way every time. */
function byTime(a: AttendanceSample, b: AttendanceSample): number {
  const ta = Date.parse(a.t);
  const tb = Date.parse(b.t);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
  if (a.t === b.t) return 0;
  return a.t < b.t ? -1 : 1;
}

/** Converts a value from one record's frame into another's. */
export type FrameShift = (v: number) => number;

/**
 * Where a record's samples sit: raw daily counter = sample + this. A baseline
 * that is null or absent means the samples ARE raw counts (a record from before
 * baselines existed), so the raw frame, 0. One that is present but not a finite
 * number (an unvalidated import) is no frame at all: null.
 */
export function frameOffset(r: AttendanceFrame): number | null {
  const b = r.attendanceBaseline;
  return b === null || b === undefined ? 0 : finiteOrNull(b);
}

/** Two series in one frame, and how each record's values convert into it. */
export interface AlignedAttendance {
  /** Both series, shifted into one frame, oldest first. Every sample is a new
   *  object, so re-basing the result cannot reach into either input record —
   *  the stores hand out their live records. */
  samples: AttendanceSample[];
  /** The raw counter the merged samples are measured from; null when they
   *  are raw counts. */
  attendanceBaseline: number | null;
  /**
   * "aligned": both series are in one frame, so each sample's raw count is
   * sample + baseline, or one side had no samples to place.
   * "unknown": both sides have samples and one is marked attendanceUnaligned
   * (its baseline describes only some of its samples) or has a baseline that
   * is present but not a number, so neither was shifted. The result is what
   * the two records held, side by side, with `into`'s baseline, and the
   * caller marks it and says so. The raw counts of the side whose baseline
   * was not kept are then not recoverable: no one number describes them all.
   */
  frames: "aligned" | "unknown";
  /** A side with a baseline was converted to raw counts to join one with
   *  none: the merged record's figures now read as the day's running total. */
  convertedToRaw: boolean;
  /** Converts a value recorded in `into`'s frame into the merged one. */
  intoShift: FrameShift;
  /** Converts a value recorded in `from`'s frame into the merged one. */
  fromShift: FrameShift;
}

/**
 * Put two recordings of one service's attendance into ONE frame and union them.
 *
 * Every sample keeps sample + baseline, its raw daily count, so each record's
 * raw counts read back exactly off the result, whichever way round it ran.
 * Both are shifted into the EARLIER of the two frames, not into `into`'s.
 * `into` is not necessarily the later record — History offers every same-day
 * recording as a merge target, and an archive's box may have started first —
 * and shifting into the later frame makes an offset negative, which a clamp at
 * zero would turn into deleted attendees. A common floor makes both shifts
 * non-negative. The shift is exact: both baselines are the raw daily counter
 * at their own record's start, so their difference IS the offset.
 *
 * A record with no baseline holds raw counts, which is the earliest frame
 * there is: the other side is converted to raw counts and the result keeps no
 * baseline, rather than an invented 0. Dropping the other side's baseline
 * instead, as both merges did, lost its raw counts for good.
 *
 * A side marked attendanceUnaligned is not aligned on, whichever side it is:
 * its samples are in more than one frame, so no one shift is right for them,
 * and a baseline the other side brings is not checked against it (the archive
 * import's framesDisagree cannot judge a mixed record either). The pair is
 * joined as stored; the archive import checks the mark before it gets here.
 *
 * A sample stamped at the same instant on both sides is kept once, `into`'s.
 * A sample whose attendance is not a number is carried as it is, never shifted:
 * the stored records are the operator's, and this deletes nothing from them.
 *
 * A baseline that is a finite number is trusted here. Records a Recalculate,
 * window edit or merge touched in v1.9.3 or v1.9.4 (fixed in v1.10.0) may
 * carry an already-baselined value there (normally 0), which shifts wrongly.
 * The archive import checks for that first (framesDisagree in
 * archive/merge-records.ts) and does not align such a pair. History's merge
 * does not: it is the repair tool, and has always trusted the baseline.
 *
 * A side with no samples contributes no frame, whatever its baseline: there is
 * nothing of its to place, and a baseline on an empty record (an Edit times on
 * a record that never got a reading used to stamp 0 there) says nothing.
 */
export function alignAttendance(into: AttendanceFrame, from: AttendanceFrame): AlignedAttendance {
  const intoList = Array.isArray(into.samples) ? into.samples : [];
  const fromList = Array.isArray(from.samples) ? from.samples : [];
  const baselineOf = (r: AttendanceFrame) => finiteOrNull(r.attendanceBaseline);

  let base: number | null;
  let intoBy = 0;
  let fromBy = 0;
  let frames: AlignedAttendance["frames"] = "aligned";
  let convertedToRaw = false;
  const intoOff = frameOffset(into);
  const fromOff = frameOffset(from);
  if (!intoList.length || !fromList.length) {
    base = baselineOf(intoList.length ? into : from);
  } else if (intoOff == null || fromOff == null || into.attendanceUnaligned || from.attendanceUnaligned) {
    base = baselineOf(into);
    frames = "unknown";
  } else {
    // The earlier frame; on a tie the raw one, so no baseline is invented.
    const frame = intoOff !== fromOff ? (intoOff < fromOff ? into : from) : baselineOf(into) == null ? into : from;
    const frameOff = frame === into ? intoOff : fromOff;
    base = baselineOf(frame);
    intoBy = intoOff - frameOff;
    fromBy = fromOff - frameOff;
    convertedToRaw = base == null && (baselineOf(into) != null || baselineOf(from) != null);
  }

  const shifted = (list: AttendanceSample[], n: number) =>
    list.map((s) => (finiteOrNull(s.attendance) == null ? { ...s } : { ...s, attendance: s.attendance + n }));
  const mine = shifted(intoList, intoBy);
  const seen = new Set(mine.map((s) => s.t));
  const theirs = shifted(fromList, fromBy).filter((s) => !seen.has(s.t));

  return {
    samples: [...mine, ...theirs].sort(byTime),
    attendanceBaseline: base,
    frames,
    convertedToRaw,
    intoShift: (v) => v + intoBy,
    fromShift: (v) => v + fromBy,
  };
}

/** The figures a History row, Trends and the exports read off a record. */
export type AttendanceStats = Pick<
  ServiceAttendance,
  "peakAttendance" | "peakOccupancy" | "minOccupancy" | "lastAttendance" | "lastOccupancy"
>;

/** The samples the figures are taken over: the service proper. */
export function inServiceSamples(samples: AttendanceSample[]): AttendanceSample[] {
  return samples.filter((x) => !x.phase);
}

/**
 * Peak, lowest and last, from a series already in its record's frame.
 *
 * Peak/Lowest/Last reflect the SERVICE, not the pre-service arrival ramp or the
 * post-service emptying room — those tagged samples still draw the curve but
 * must not drag the floor or the last figure toward an empty room. Falls back to
 * every sample when a record has no in-service samples at all. Attendance is
 * clamped at zero only against a negative left by a hand-edited window.
 */
export function attendanceStats(samples: AttendanceSample[]): AttendanceStats {
  const svc = inServiceSamples(samples);
  const stat = svc.length ? svc : samples;
  const nonNegative = (v: number) => Math.max(0, v);
  // A reading that is not a number is passed over rather than let NaN or a
  // string into a figure.
  const att = stat.map((x) => finiteOrNull(x.attendance)).filter((v): v is number => v != null);
  const occ = stat.map((x) => finiteOrNull(x.occupancy)).filter((v): v is number => v != null);
  return {
    peakAttendance: att.reduce((m, v) => Math.max(m, nonNegative(v)), 0),
    peakOccupancy: occ.reduce((m, v) => Math.max(m, v), 0),
    minOccupancy: occ.length ? occ.reduce((m, v) => Math.min(m, v)) : null,
    lastAttendance: att.length ? nonNegative(att[att.length - 1]) : 0,
    lastOccupancy: occ.length ? occ[occ.length - 1] : 0,
  };
}

/** Why recomputeAttendance left the samples and the baseline as stored. */
export type RebaseSkipped = "no-baseline" | "unaligned";

/** Re-derive attendance aggregates from the (possibly trimmed or merged) sample
 *  series, in place. totalAttendance is a raw daily counter that cannot be
 *  reconstructed from baselined samples, so it is left as it is.
 *
 *  Returns why the samples were not re-based, or null when they were (or there
 *  were none). The caller logs it: this module does not. */
export function recomputeAttendance(att: ServiceAttendance): RebaseSkipped | null {
  const s = att.samples;
  // Per-service attendance = value − first sample (the count when this window
  // began), so a service not reset off the prior one reads its own count; on a
  // trim, the new first in-window sample re-baselines automatically.
  // A first reading that is not a number (an import is not validated) re-bases
  // nothing, rather than turning every sample into NaN or a string sum.
  const base = (s.length ? finiteOrNull(s[0].attendance) : null) ?? 0;
  // attendanceBaseline is the RAW daily counter at this record's start — that is
  // what the recorder writes and what a merge needs to convert between two
  // records' frames. Advancing it by the same amount the samples are about to be
  // re-based by keeps raw = sample + baseline true.
  //
  // Two kinds of record are left exactly as stored, samples and baseline, and
  // only their figures re-derived:
  // - A record marked attendanceUnaligned holds samples from more than one
  //   frame. Its first sample may be another machine's or another record's, so
  //   subtracting it shifts the rest by a number that is not their offset, and
  //   moving its baseline makes the next join read the wrong one.
  // - A record with no baseline (one from before baselines existed, or merged
  //   with one) holds RAW counts: the recorder reads a null baseline on a
  //   record with samples that way too, and stamps 0 when it resumes one. Re-basing it throws
  //   the raw counts away with nowhere to record the offset, and inventing a
  //   baseline gives the next merge a frame to shift the other record by.
  // Nothing to re-base in a record with no samples either.
  const baseline = finiteOrNull(att.attendanceBaseline);
  let skipped: RebaseSkipped | null = null;
  if (s.length) {
    if (att.attendanceUnaligned) skipped = "unaligned";
    else if (baseline == null) skipped = "no-baseline";
    else {
      att.attendanceBaseline = baseline + base;
      if (base !== 0) for (const x of s) x.attendance -= base;
    }
  }
  Object.assign(att, attendanceStats(s));
  return skipped;
}
