// recomputeAttendance leaves a record with no baseline without one.
//
// It advanced the baseline as (baseline ?? 0) + first sample, so a record whose
// baseline was null (after a legacy merge, or a Recalculate on an old record)
// came out holding the first sample's value, normally 0, as if it were a known
// frame. The next History merge then aligned the other record against that
// invented number and shifted it by its whole baseline.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { alignAttendance, recomputeAttendance } from "./attendance-aggregate.js";
import type { ServiceAttendance } from "../types/history.js";

function record(attendanceBaseline: number | null, readings: unknown[]): ServiceAttendance {
  return {
    serviceKey: "k",
    serviceDate: "2026-10-04",
    startedAt: "2026-10-04T14:00:00.000Z",
    endedAt: null,
    samples: readings.map((attendance, i) => ({ t: `2026-10-04T14:0${i}:00.000Z`, attendance, occupancy: 0 })),
    attendanceBaseline,
    totalAttendance: 0,
  } as unknown as ServiceAttendance;
}

test("a legacy record with no baseline keeps its raw counts: nothing is re-based", () => {
  const att = record(null, [500, 520, 540]);
  recomputeAttendance(att);
  assert.equal(att.attendanceBaseline, null);
  assert.deepEqual(
    att.samples.map((s) => s.attendance),
    [500, 520, 540],
    "re-basing a null-baseline record loses the raw counts for good",
  );
  assert.equal(att.peakAttendance, 540);
});

// A record with no baseline is in the raw frame, so a merge after the
// recompute converts the other record to raw counts: its reading 10 on a
// baseline of 500 is raw 510, and the result keeps no baseline.
test("a merge after the recompute puts the other record in the raw frame", () => {
  const mine = record(null, [40, 100]);
  recomputeAttendance(mine);
  const other = { ...record(500, [10, 20]), samples: [{ t: "2026-10-04T15:00:00.000Z", attendance: 10, occupancy: 0 }] };
  const aligned = alignAttendance(mine, other);
  assert.equal(aligned.frames, "aligned");
  assert.equal(aligned.attendanceBaseline, null, "a baseline was invented for raw counts");
  assert.deepEqual(aligned.samples.map((s) => s.attendance), [40, 100, 510]);
});

test("a known baseline advances by the first sample, as before", () => {
  const att = record(100, [40, 100]);
  recomputeAttendance(att);
  assert.equal(att.attendanceBaseline, 140);
  assert.deepEqual(att.samples.map((s) => s.attendance), [0, 60]);
});

test("a first sample that is not a number advances nothing and poisons nothing", () => {
  const att = record(100, ["40", 100]);
  recomputeAttendance(att);
  assert.equal(att.attendanceBaseline, 100);
});

// A record marked attendanceUnaligned holds samples from more than one frame,
// and its baseline describes only some of them. Re-basing it by its first
// sample shifts the other frame's samples too, and moving its baseline makes
// the next join read the wrong offset. Its figures are re-derived; nothing
// else moves.
test("a record joined without aligning keeps its samples and its baseline exactly as stored", () => {
  const att = { ...record(100, [30, 40, 50]), attendanceUnaligned: true as const };
  const reason = recomputeAttendance(att);
  assert.equal(att.attendanceBaseline, 100, "the baseline of a mixed-frame record moved");
  assert.deepEqual(att.samples.map((s) => s.attendance), [30, 40, 50], "a mixed-frame record was re-based");
  assert.equal(att.peakAttendance, 50, "the figures are still re-derived");
  assert.equal(att.lastAttendance, 50);
  assert.equal(reason, "unaligned");
});

test("Recalculate says why it did not re-base, and says nothing when it did", () => {
  assert.equal(recomputeAttendance(record(null, [500, 520])), "no-baseline");
  assert.equal(recomputeAttendance(record(100, [40, 100])), null);
  assert.equal(recomputeAttendance(record(null, [])), null, "nothing to re-base is not a skipped re-base");
});

// Two frames at the same offset, one of them raw: the result is raw (no
// baseline), never a 0 the next recompute would re-base as if per-service.
test("a numeric-0 target merged with a no-baseline source ends in the raw frame", () => {
  const into = record(0, [500, 520]);
  const from = { ...record(null, [540]), samples: [{ t: "2026-10-04T15:00:00.000Z", attendance: 540, occupancy: 0 }] };
  for (const [a, b] of [[into, from], [from, into]]) {
    const aligned = alignAttendance(a, b);
    assert.equal(aligned.frames, "aligned");
    assert.equal(aligned.attendanceBaseline, null, "a baseline of 0 was kept for raw counts");
    assert.deepEqual(aligned.samples.map((s) => s.attendance), [500, 520, 540]);
  }
});

test("a reading that is not a number is carried as is, not coerced by the re-base", () => {
  // Recorders write numbers; a hand edit or an old restore can leave text.
  // `-=` turned "7" into 2 and moved it into the frame as if it were a count.
  const att = record(100, [5, "7", 9]);
  recomputeAttendance(att);
  assert.deepEqual(att.samples.map((s) => s.attendance), [0, "7", 4]);
  assert.equal(att.attendanceBaseline, 105);
});
