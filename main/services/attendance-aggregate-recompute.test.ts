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

test("a merge after the recompute does not shift the other record by its whole baseline", () => {
  const mine = record(null, [40, 100]);
  recomputeAttendance(mine);
  const other = { ...record(500, [10, 20]), samples: [{ t: "2026-10-04T15:00:00.000Z", attendance: 10, occupancy: 0 }] };
  const aligned = alignAttendance(mine, other);
  assert.equal(aligned.frames, "unknown", "no baseline is no frame to align on");
  assert.equal(aligned.samples.find((s) => s.t === "2026-10-04T15:00:00.000Z")!.attendance, 10);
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
