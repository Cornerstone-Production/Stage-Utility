// A record whose samples are raw counts (no baseline: a legacy record, or one
// merged with one) that goes live again under its own key keeps every raw
// count. The recorder used to read a null baseline as "not stamped yet" and
// stamp the live reading there, so the old samples read hundreds of people
// high (500 + 560) and the record was not even marked. A null baseline on a
// record that already holds samples is the raw frame, so the recorder stamps
// 0 there: the next reading lands as a raw count beside the old ones.

import assert from "node:assert/strict";
import { it, mock } from "node:test";

import type { ServiceAttendance } from "../types/stage.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { makeLive, readForState } from "./fixtures/live-dto.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-attendance-resume-raw-", { home: true });

const { settingsStore } = await import("./settings-store.js");
await settingsStore.patch({ timezone: "America/Chicago" });
const { stageController } = await import("./stage-controller.js");
const { attendanceRecorder } = await import("./attendance-recorder.js");
const { attendanceStore } = await import("./attendance-store.js");
const { sensourceService } = await import("./sensource-service.js");
const { mergeServiceRecords } = await import("./history-edit.js");

const recorder = attendanceRecorder as unknown as { current: ServiceAttendance | null };
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Date.parse("2026-11-08T15:00:00.000Z");
const planId = "plan-r";
const KEY = `75953:${planId}:occ-a`;

function rec(key: string, baseline: number | null, raws: number[], startMs: number): ServiceAttendance {
  const off = baseline ?? 0;
  return {
    serviceKey: key, serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "R", seriesTitle: null,
    serviceDate: "2026-11-08", serviceTimeId: "occ-a", serviceTimeStartsAt: iso(T0),
    startedAt: iso(startMs), serviceStartedAt: iso(startMs), endedAt: iso(startMs + raws.length * MIN),
    samples: raws.map((raw, i) => ({ t: iso(startMs + i * MIN), attendance: raw - off, occupancy: 100 })),
    attendanceBaseline: baseline, totalAttendance: raws.at(-1)!, peakAttendance: 0, peakOccupancy: 100, minOccupancy: 100,
    lastAttendance: 0, lastOccupancy: 100,
  } as unknown as ServiceAttendance;
}

it("a merged raw-count record that goes live again keeps every raw count", async (t) => {
  captureConsole(t, "log", "warn", "error");
  await attendanceStore.upsert(rec("legacy-frag", null, [500, 510], T0 - 30 * MIN));
  await attendanceStore.upsert(rec(KEY, 500, [520, 540], T0 - 20 * MIN));
  await mergeServiceRecords("legacy-frag", KEY);
  const merged = (await attendanceStore.get(KEY))!;
  assert.equal(merged.attendanceBaseline, null, "precondition: the merge left raw counts");

  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  t.after(() => mock.timers.reset());
  t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: 560, occupancy: 250 } }) as never);
  t.mock.method(stageController, "getState", () => ({ serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "R", planSeriesTitle: null }) as never);
  for (const at of [T0, T0 + MIN]) {
    mock.timers.setTime(at);
    await attendanceRecorder.onLiveTick(
      makeLive({
        mode: "item", currentItemId: "song", label: "song", itemType: "item", lengthSec: null, liveStartAt: iso(T0), targetAt: null,
        serverNow: iso(at), currentItemTitle: "song", nextItemTitle: null, serviceTimeId: "occ-a", serviceTimeStartsAt: iso(T0),
        serviceEnded: false, beforeServiceStart: false,
      }), readForState(stageController.getState()),
    );
  }
  const cur = recorder.current!;
  assert.equal(cur.serviceKey, KEY, "the live tick did not resume the merged record");
  const raws = cur.samples.map((s) => s.attendance + (cur.attendanceBaseline ?? 0));
  assert.deepEqual(raws.slice(0, 4), [500, 510, 520, 540], `old raw counts lost on baseline ${cur.attendanceBaseline}`);
  assert.ok(raws.length > 4 && raws.slice(4).every((r) => r === 560), `new readings not raw: ${raws.join(", ")}`);
});

// The same shape where arrival counts move into the next service's record: one
// that holds raw counts already is in the raw frame, and the moved counts join
// it as raw counts, never re-based on the first of them.
it("arrival counts moved into a raw-count record land as raw counts", () => {
  const from = { ...rec("from-rec", 500, [500, 600, 610], T0 - 10 * MIN) };
  from.samples = from.samples.map((s, i) => (i ? { ...s, phase: "pre" as const } : s));
  const into = rec("into-rec", null, [700, 710], T0 + 10 * MIN);
  const take = (attendanceRecorder as unknown as {
    takeAfterStop(f: ServiceAttendance, i: ServiceAttendance, stopIso: string): boolean;
  }).takeAfterStop.bind(attendanceRecorder);
  assert.equal(take(from, into, iso(T0 - 9 * MIN)), true, "nothing moved");
  const raws = into.samples.map((s) => s.attendance + (into.attendanceBaseline ?? 0));
  assert.deepEqual(raws, [600, 610, 700, 710], `raw counts lost on baseline ${into.attendanceBaseline}`);
});
