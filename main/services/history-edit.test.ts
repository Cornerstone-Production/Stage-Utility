// Merging a mis-split service used to corrupt the record it was fixing.
//
// A service overruns, PCO rolls the service time, and the tail lands as a
// separate occurrence. The operator merges the tail into the original — the
// documented repair. But each record stores its samples as raw-minus-its-OWN
// baseline, so the tail's start near zero while the original's end near its full
// count. Concatenating them raw put a cliff to zero at the seam and pulled the
// service average and lastAttendance down with it.

import assert from "node:assert/strict";
import { describe, it, beforeEach, type TestContext } from "node:test";

import type { ServiceAttendance, ServiceSplHistory, ServiceTimeline, ServiceTimelineItem } from "../types/stage.js";
import { recordConsole } from "./fixtures/console-record.js";
import { attendanceRecord, baptismSession, splItem as splRun, splRecord, timelineRecord, older, olderItem, without } from "./fixtures/history-records.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-history-edit-", { home: true });

const { attendanceStore } = await import("./attendance-store.js");
const { splHistoryStore } = await import("./spl-history-store.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { attendanceRecorder } = await import("./attendance-recorder.js");
const { splRecorder } = await import("./spl-recorder.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { baptismStore } = await import("./baptism-store.js");
const {
  deleteServiceRecords,
  editServiceWindow,
  InvalidWindowError,
  mergeServiceRecords,
  recalcAttendance,
  ServiceIsLiveError,
  setItemTimes,
  rebuildServiceRecords,
  WindowTrimsDataError,
} = await import("./history-edit.js");
const { overlaidTimeline } = await import("./history-item-times.js");
const { addBroadcastListener } = await import("./broadcaster.js");

const broadcasts: { channel: string; payload: unknown }[] = [];
addBroadcastListener((channel, payload) => broadcasts.push({ channel, payload }));

const T0 = Date.parse("2026-08-09T14:00:00.000Z");

/** The removal frames broadcast since `from`, as channel → serviceKey, sorted. */
function removalsSince(from: number): string[] {
  return broadcasts
    .slice(from)
    .filter((b) => b.channel.endsWith(":removed"))
    .map((b) => `${b.channel} ${(b.payload as { serviceKey: string }).serviceKey}`)
    .sort();
}

/** A record whose samples are already baselined against `baseline`. */
function record(key: string, baseline: number, raws: number[], startMin: number): ServiceAttendance {
  return older(
    attendanceRecord({
      serviceKey: key,
      serviceTypeId: "st1",
      serviceTypeName: null,
      planId: "p1",
      planTitle: "Sunday",
      seriesTitle: null,
      serviceDate: "2026-08-09",
      serviceTimeId: key,
      serviceTimeStartsAt: new Date(T0).toISOString(),
      startedAt: new Date(T0 + startMin * 60_000).toISOString(),
      serviceStartedAt: new Date(T0 + startMin * 60_000).toISOString(),
      endedAt: new Date(T0 + (startMin + raws.length) * 60_000).toISOString(),
      samples: raws.map((raw, i) => ({
        t: new Date(T0 + (startMin + i) * 60_000).toISOString(),
        attendance: raw - baseline,
        occupancy: raw,
      })),
      attendanceBaseline: baseline,
      totalAttendance: raws[raws.length - 1] ?? 0,
      peakAttendance: Math.max(...raws.map((r) => r - baseline)),
      peakOccupancy: Math.max(...raws),
      minOccupancy: Math.min(...raws),
      lastAttendance: (raws[raws.length - 1] ?? 0) - baseline,
      lastOccupancy: raws[raws.length - 1] ?? 0,
    }),
  );
}

describe("merging a split attendance record", () => {
  it("does not put a cliff at the seam", async () => {
    // The 9am ran from a raw counter of 100 up to 550 — 450 people.
    const target = record("st-9", 100, [100, 300, 550], 0);
    // The tail was recorded separately, so it baselined itself at 550 and its own
    // samples read 0, 20, 30 — while representing 550, 570, 580 people in the room.
    const source = record("st-tail", 550, [550, 570, 580], 10);
    await attendanceStore.upsert(target);
    await attendanceStore.upsert(source);

    await mergeServiceRecords("st-tail", "st-9");

    const merged = await attendanceStore.get("st-9");
    assert.ok(merged, "target record missing after merge");
    const series = merged.samples.map((s) => s.attendance);

    // The curve must not fall back toward zero after the seam.
    for (let i = 1; i < series.length; i++) {
      assert.ok(
        series[i] >= series[i - 1] - 50,
        `cliff at index ${i}: ${series.join(", ")}`,
      );
    }
    // And the tail must read as the ~480 it actually was, not the 30 it stored.
    assert.ok(series.at(-1)! > 400, `tail collapsed to ${series.at(-1)} — series ${series.join(", ")}`);
  });

  it("carries the later end time onto the merged record", async () => {
    const merged = await attendanceStore.get("st-9");
    assert.ok(merged?.endedAt);
  });

  it("removes the source record", async () => {
    assert.equal(await attendanceStore.get("st-tail"), null);
  });
});

describe("merging in the other direction, and after a recalculate", () => {
  it("does not flatten a source that is EARLIER than the target", async () => {
    // The panel offers every same-day recording as a target, and merging a
    // spurious leading fragment INTO the main record is the natural repair. That
    // makes the offset negative; clamping it at zero deleted the fragment's
    // attendees outright.
    const fragment = record("frag", 100, [100, 120, 150], 0); // raw 100-150
    const main = record("main", 150, [150, 300, 550], 20); // raw 150-550
    await attendanceStore.upsert(fragment);
    await attendanceStore.upsert(main);

    await mergeServiceRecords("frag", "main");

    const merged = await attendanceStore.get("main");
    const series = merged!.samples.map((s) => s.attendance);
    assert.ok(series.some((v) => v > 0 && v < 60), `fragment flattened: ${series.join(", ")}`);
    assert.equal(series.at(-1), 450, `tail should be 550-100: ${series.join(", ")}`);
  });

  it("survives a record whose baseline was rewritten by a recalculate", async () => {
    // recomputeAttendance used to overwrite attendanceBaseline with an already
    // baselined value, so a later merge read it as raw and shifted by ~100 people.
    const target = record("t2", 100, [100, 300, 550], 0);
    await attendanceStore.upsert(target);
    await recalcAttendance("t2"); // rewrites the baseline

    const tail = record("tail2", 550, [550, 570, 580], 10);
    await attendanceStore.upsert(tail);
    await mergeServiceRecords("tail2", "t2");

    const series = (await attendanceStore.get("t2"))!.samples.map((s) => s.attendance);
    assert.equal(series.at(-1), 480, `expected 580-100=480, got ${series.join(", ")}`);
  });
});

// ── Deleting and re-windowing, against the real stores and real recorders ───
//
// Three more defects of the same family — an edit here, a recorder there, both
// holding the same record.
//
//   Deleting a service removed one of its three records. The attendance,
//   timeline and SPL stores each had their own DELETE route, and History called
//   exactly one; the two settings panels that called the others were removed as
//   unreachable, taking the last callers with them. The SPL and attendance
//   records stayed on disk, invisible and undeletable, and still counted by
//   every aggregate reading those stores.
//
//   Editing a window was undone. forget() was added to the delete and merge
//   paths when a record was found resurrecting itself; the edit paths were
//   missed, so a trim survived until the recorder's next debounce wrote the
//   untrimmed copy back.
//
//   Editing a LIVE service cannot be made safe by ordering. forget() releases
//   the recorder's copy, but the next tick re-establishes the same key and
//   starts a fresh empty record. So it is refused instead.

const LIVE_KEY = "st1:plan9:11am";
const LIVE_DATE = "2026-07-26";

/** The lifecycle fields the base class owns, reached directly: these cases are
 *  about what an edit does to a recorder that is mid-service, and driving a real
 *  PCO tick to get there would test the poller, not this. */
type Held = {
  current: Record<string, unknown> | null;
  currentKey: string | null;
  lastLiveAt: number;
  persistTimer: ReturnType<typeof setTimeout> | null;
  dirty: boolean;
};
const RECORDERS: [string, Held][] = [
  ["attendance", attendanceRecorder as unknown as Held],
  ["spl", splRecorder as unknown as Held],
  ["timeline", serviceTimelineRecorder as unknown as Held],
];

function idle() {
  for (const [, r] of RECORDERS) {
    if (r.persistTimer) clearTimeout(r.persistTimer);
    r.current = null;
    r.currentKey = null;
    r.lastLiveAt = 0;
    r.persistTimer = null;
    r.dirty = false;
  }
}

/** Put every recorder mid-service on LIVE_KEY, the way a Sunday morning would. */
function goLive() {
  for (const [, r] of RECORDERS) {
    r.current = { serviceKey: LIVE_KEY, endedAt: null };
    r.currentKey = LIVE_KEY;
    r.lastLiveAt = Date.now();
  }
}

const identity = {
  serviceTypeId: "st1", planId: "plan9", planTitle: null, seriesTitle: null,
  serviceDate: LIVE_DATE, serviceTimeId: "11am", serviceTimeStartsAt: null,
  startedAt: "2026-07-26T11:00:00.000Z", endedAt: "2026-07-26T12:00:00.000Z",
};

async function seedAll(key = LIVE_KEY) {
  await serviceTimelineStore.upsert(without(timelineRecord({ ...identity, serviceKey: key, items: [] }), "serviceTypeName", "openingItemId", "pacingResetAt"));
  await attendanceStore.upsert(
    without(
      attendanceRecord({
        ...identity, serviceKey: key,
        attendanceBaseline: 0, totalAttendance: 0, peakAttendance: 0, peakOccupancy: 0,
        minOccupancy: null, lastAttendance: 0, lastOccupancy: 0,
        samples: [
          { t: "2026-07-26T11:10:00.000Z", attendance: 100, occupancy: 100 },
          { t: "2026-07-26T12:30:00.000Z", attendance: 5, occupancy: 5 },
        ],
      }),
      "serviceTypeName", "openingItemId", "serviceStartedAt",
    ),
  );
  await splHistoryStore.upsert(without(splRecord({ ...identity, serviceKey: key, meterId: null, metricKey: null, items: [] }), "serviceTypeName", "openingItemId"));
}

describe("deleteServiceRecords", () => {
  beforeEach(async () => {
    idle();
    await seedAll();
  });

  it("removes all three records, not just the one whose route was called", async () => {
    // THE regression. Before the fix History's delete removed the timeline and
    // left the SPL and attendance records behind for good.
    const result = await deleteServiceRecords(LIVE_KEY);

    assert.deepEqual(result.records.slice().sort(), ["attendance", "spl", "timeline"]);
    assert.equal(result.deleted, true);
    assert.equal(await serviceTimelineStore.get(LIVE_KEY), null, "timeline record still there");
    assert.equal(await attendanceStore.get(LIVE_KEY), null, "attendance record still there");
    assert.equal(await splHistoryStore.get(LIVE_KEY), null, "SPL record still there");
  });

  it("reports honestly when there was nothing to delete", async () => {
    await deleteServiceRecords(LIVE_KEY);
    assert.deepEqual(await deleteServiceRecords(LIVE_KEY), { deleted: false, records: [] });
  });

  it("releases every recorder, so the delete is not written back", async () => {
    // Closed and still held, as each recorder keeps its last record (one
    // still open is refused: see the open-record tests).
    for (const [, r] of RECORDERS) {
      r.current = { serviceKey: LIVE_KEY, endedAt: "2026-07-26T12:00:00.000Z" };
      r.currentKey = LIVE_KEY;
      r.dirty = true;
      r.persistTimer = setTimeout(() => {}, 60_000);
    }
    await deleteServiceRecords(LIVE_KEY);
    for (const [name, r] of RECORDERS) {
      assert.equal(r.current, null, `${name} still holds the deleted record`);
      assert.equal(r.persistTimer, null, `${name} still has a persist queued`);
    }
  });

  it("refuses while the service is recording", async () => {
    goLive();
    await assert.rejects(() => deleteServiceRecords(LIVE_KEY), ServiceIsLiveError);
    assert.notEqual(await serviceTimelineStore.get(LIVE_KEY), null, "nothing may be deleted on a refusal");
    assert.notEqual(await attendanceStore.get(LIVE_KEY), null);
    assert.notEqual(await splHistoryStore.get(LIVE_KEY), null);
  });

  it("allows the delete once the service has ended", async () => {
    goLive();
    // The recorder stamps endedAt when the service closes; that alone releases
    // the lock, without waiting out the ten-minute gap.
    for (const [, r] of RECORDERS) r.current!.endedAt = "2026-07-26T12:00:00.000Z";
    await deleteServiceRecords(LIVE_KEY);
    assert.equal(await serviceTimelineStore.get(LIVE_KEY), null);
  });

  it("does not lock a DIFFERENT service because this one is live", async () => {
    goLive();
    await seedAll("st1:plan9:9am");
    const r = await deleteServiceRecords("st1:plan9:9am");
    assert.equal(r.deleted, true, "the 9am must still be deletable while the 11am runs");
  });

  it("tells an open History page which of its records are gone, and nothing when none were", async () => {
    // A History page on another screen holds this row until it is told; the
    // page that deleted it drops it itself.
    const from = broadcasts.length;
    await deleteServiceRecords(LIVE_KEY);
    assert.deepEqual(removalsSince(from), [`attendance:removed ${LIVE_KEY}`, `service-timeline:removed ${LIVE_KEY}`]);
    const again = broadcasts.length;
    await deleteServiceRecords(LIVE_KEY);
    assert.deepEqual(removalsSince(again), [], "a removal was announced for a record that was not there");
  });

  it("announces the records it did delete when another store's delete fails, and still fails", async (t) => {
    t.mock.method(splHistoryStore, "delete", async () => {
      throw new Error("disk full");
    });
    const from = broadcasts.length;
    await assert.rejects(() => deleteServiceRecords(LIVE_KEY), /disk full/);
    assert.equal(await attendanceStore.get(LIVE_KEY), null, "precondition: the attendance record was deleted");
    assert.deepEqual(removalsSince(from), [`attendance:removed ${LIVE_KEY}`, `service-timeline:removed ${LIVE_KEY}`]);
  });

  it("deletes an attendance-only record — the pre-service arrival ramp, before any timeline record exists", async () => {
    // The attendance recorder opens its record up to an hour before the first
    // PCO item goes live (main/services/attendance-recorder.ts) — History's
    // "arriving" row is exactly this case, with no timeline or SPL record yet.
    // "Delete recording" on that row must not assume all three stores are there.
    const key = "st1:plan9:arriving-only";
    await attendanceStore.upsert(
      without(
        attendanceRecord({
          ...identity, serviceKey: key,
          attendanceBaseline: 0, totalAttendance: 0, peakAttendance: 0, peakOccupancy: 0,
          minOccupancy: null, lastAttendance: 0, lastOccupancy: 0, samples: [],
        }),
        "serviceTypeName", "openingItemId", "serviceStartedAt",
      ),
    );
    assert.equal(await serviceTimelineStore.get(key), null, "precondition: no timeline record");
    assert.equal(await splHistoryStore.get(key), null, "precondition: no SPL record");

    const result = await deleteServiceRecords(key);
    assert.deepEqual(result, { deleted: true, records: ["attendance"] });
    assert.equal(await attendanceStore.get(key), null, "attendance record still there");
  });
});

describe("editServiceWindow and recalcAttendance", () => {
  beforeEach(async () => {
    idle();
    await seedAll();
  });

  it("releases the recorder before writing, so the edit is not reverted", async () => {
    // Without forget(), this pending persist fires and writes the untrimmed
    // record straight back over the trimmed one.
    const att = attendanceRecorder as unknown as Held;
    att.current = { serviceKey: LIVE_KEY, endedAt: "2026-07-26T12:00:00.000Z" }; // closed, in its taper
    att.currentKey = LIVE_KEY;
    att.dirty = true;
    att.persistTimer = setTimeout(() => {}, 60_000);

    await editServiceWindow(LIVE_KEY, { endedAt: "2026-07-26T12:00:00.000Z" });

    assert.equal(att.current, null, "the recorder still holds the pre-edit record");
    assert.equal(att.persistTimer, null, "a persist is still queued over the edit");
  });

  it("re-tags a sample past the new end rather than deleting it", async () => {
    // This asserted the sample was GONE, which was the data-loss bug: the 12:30
    // reading is the room emptying, half an hour into a 60-minute taper window,
    // and trimming the end to 12:00 is exactly when you want to keep looking at
    // it. It is kept and tagged `post`, which is what excludes it from
    // Peak/Lowest without excluding it from the curve.
    await editServiceWindow(LIVE_KEY, { endedAt: "2026-07-26T12:00:00.000Z" });
    const after = await attendanceStore.get(LIVE_KEY);
    assert.equal(after?.samples.length, 2, "a taper sample was deleted by a window edit");
    assert.equal(after?.samples.find((x) => x.t.startsWith("2026-07-26T12:30"))?.phase, "post");
  });

  it("still drops a sample beyond the taper window entirely", async () => {
    // Trimming a bad capture has to actually trim. 12:30 is 85 minutes past an
    // 11:05 end, well outside the 60-minute taper. Sent as a trim: it deletes.
    // (Not 11:00: that is the start, and an empty window is refused.)
    await editServiceWindow(LIVE_KEY, { endedAt: "2026-07-26T11:05:00.000Z", trim: true });
    assert.equal((await attendanceStore.get(LIVE_KEY))?.samples.length, 1, "a sample past the taper survived");
  });

  it("pulls an item time correction back inside the new window", async () => {
    // The items are trimmed to the window; the corrections OVER them were not,
    // so trimming an 85-minute recording to 15 minutes left a correction saying
    // an item ended at 12:30 — an 85-minute row inside a 15-minute service, and
    // the Actual tile with it. setItemTimes refuses exactly this when it is
    // typed; a window edit produced it by the back door.
    await serviceTimelineStore.upsert(
      without(
        timelineRecord({
          ...identity,
          serviceKey: LIVE_KEY,
          items: [
            olderItem({ itemId: "a", title: "Doors", sequence: 0, plannedLengthSec: null, startedAt: "2026-07-26T11:00:00.000Z", endedAt: "2026-07-26T11:10:00.000Z", actualDurationSec: 600 }),
          ],
          itemTimeEdits: [{ itemId: "a", sequence: 0, endedAt: "2026-07-26T12:30:00.000Z", editedAt: "2026-07-26T13:00:00.000Z" }],
        }),
        "serviceTypeName", "openingItemId", "pacingResetAt",
      ),
    );

    // A trim: the 12:30 sample is 75 minutes past the new end.
    await editServiceWindow(LIVE_KEY, { endedAt: "2026-07-26T11:15:00.000Z", trim: true });

    const tl = (await serviceTimelineStore.get(LIVE_KEY))!;
    assert.equal(
      tl.itemTimeEdits?.[0]?.endedAt,
      "2026-07-26T11:15:00.000Z",
      "the correction still points past the new end of the recording",
    );
    assert.equal(
      overlaidTimeline(tl).items[0].actualDurationSec,
      900,
      "15 minutes, the most the window allows — not the 90 the correction asked for",
    );
  });

  it("a stored entry that is not a correction stops neither a window edit nor an item's times, and is kept", async () => {
    await serviceTimelineStore.upsert(
      without(
        timelineRecord({
          ...identity,
          serviceKey: LIVE_KEY,
          items: [
            olderItem({ itemId: "a", title: "Doors", sequence: 0, plannedLengthSec: null, startedAt: "2026-07-26T11:00:00.000Z", endedAt: "2026-07-26T11:10:00.000Z", actualDurationSec: 600 }),
          ],
          itemTimeEdits: [null] as never,
        }),
        "serviceTypeName", "openingItemId", "pacingResetAt",
      ),
    );
    const trim = await editServiceWindow(LIVE_KEY, { endedAt: "2026-07-26T11:15:00.000Z", trim: true });
    assert.equal(trim.itemTimeEdits, 0, "it was counted as a correction the trim removed");
    await setItemTimes(LIVE_KEY, "a", 0, { endedAt: "2026-07-26T11:12:00.000Z" });
    const edits = (await serviceTimelineStore.get(LIVE_KEY))!.itemTimeEdits!;
    assert.deepEqual(edits.map((e) => e?.endedAt ?? null), [null, "2026-07-26T11:12:00.000Z"]);
  });

  it("drops a correction whose run the window edit trimmed away, and says so", async (t) => {
    await serviceTimelineStore.upsert(
      without(
        timelineRecord({
          ...identity,
          serviceKey: LIVE_KEY,
          items: [
            olderItem({ itemId: "a", title: "Doors", sequence: 0, plannedLengthSec: null, startedAt: "2026-07-26T11:00:00.000Z", endedAt: "2026-07-26T11:10:00.000Z", actualDurationSec: 600 }),
            olderItem({ itemId: "b", title: "Message", sequence: 1, plannedLengthSec: null, startedAt: "2026-07-26T11:40:00.000Z", endedAt: "2026-07-26T11:50:00.000Z", actualDurationSec: 600 }),
          ],
          itemTimeEdits: [{ itemId: "b", sequence: 1, endedAt: "2026-07-26T11:42:00.000Z", editedAt: "2026-07-26T13:00:00.000Z" }],
        }),
        "serviceTypeName", "openingItemId", "pacingResetAt",
      ),
    );

    const wrote = recordConsole(t);
    await editServiceWindow(LIVE_KEY, { endedAt: "2026-07-26T11:15:00.000Z", trim: true });

    const tl = (await serviceTimelineStore.get(LIVE_KEY))!;
    assert.equal(tl.items.length, 1, "precondition: the window edit dropped the Message item");
    assert.equal(tl.itemTimeEdits, undefined, "its correction must go with it, not dangle");
    const warnings = wrote.text("warn");
    assert.equal(
      warnings.filter((l) => l.includes("[history]") && l.includes("b#1")).length,
      1,
      `the drop was not reported: ${JSON.stringify(warnings)}`,
    );
  });

  it("refuses a window edit while the service is recording", async () => {
    goLive();
    await assert.rejects(
      () => editServiceWindow(LIVE_KEY, { endedAt: "2026-07-26T11:30:00.000Z" }),
      ServiceIsLiveError,
    );
    assert.equal((await attendanceStore.get(LIVE_KEY))?.samples.length, 2, "a refused edit changed data");
  });

  it("recalcAttendance releases the recorder too", async () => {
    const att = attendanceRecorder as unknown as Held;
    att.current = { serviceKey: LIVE_KEY, endedAt: "2026-07-26T12:00:00.000Z" }; // closed, in its taper
    att.currentKey = LIVE_KEY;
    att.dirty = true;
    att.persistTimer = setTimeout(() => {}, 60_000);

    await recalcAttendance(LIVE_KEY);

    assert.equal(att.current, null);
    assert.equal(att.persistTimer, null);
  });

  it("refuses a recalculate while the service is recording", async () => {
    goLive();
    await assert.rejects(() => recalcAttendance(LIVE_KEY), ServiceIsLiveError);
  });
});

describe("mergeServiceRecords, live", () => {
  it("refuses when either side is recording", async () => {
    idle();
    await seedAll("merge-a");
    await seedAll("merge-b");
    const [, r] = RECORDERS[0];
    r.current = { serviceKey: "merge-b", endedAt: null };
    r.currentKey = "merge-b";
    r.lastLiveAt = Date.now();

    await assert.rejects(() => mergeServiceRecords("merge-a", "merge-b"), ServiceIsLiveError);
    await assert.rejects(() => mergeServiceRecords("merge-b", "merge-a"), ServiceIsLiveError);
    assert.notEqual(await attendanceStore.get("merge-a"), null, "a refused merge deleted the source");
    idle();
  });
});

describe("merging when only one side has a record in a store", () => {
  // The archive is moved FIRST and unconditionally, but each store used to merge
  // only `if (src && tgt)`. When the target had no record in a store — the
  // attendance sensor was offline for the main service but the fragment caught
  // samples, or SPL was recorded on one side only — that source record was
  // neither merged nor deleted, and its raw rows had already been moved out from
  // under it. The operator was told the merge succeeded, the fragment stayed in
  // the History list, and a rebuild of either record produced wrong numbers.
  beforeEach(async () => {
    for (const k of ["src", "tgt"]) {
      await attendanceStore.delete(k);
      await splHistoryStore.delete(k);
      await serviceTimelineStore.delete(k);
    }
    for (const s of await baptismStore.listSessions()) {
      if (s.serviceKey === "src" || s.serviceKey === "tgt") await baptismStore.deleteSession(s.id);
    }
  });

  it("re-keys a source-only record onto the target instead of orphaning it", async () => {
    // Target exists in attendance only; source exists in attendance AND spl.
    await attendanceStore.upsert(record("tgt", 100, [100, 110], 0));
    await attendanceStore.upsert(record("src", 200, [200, 210], 30));
    await splHistoryStore.upsert(
      older(
        splRecord({
          serviceKey: "src",
          serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "Sunday",
          seriesTitle: null, serviceDate: "2026-08-09", serviceTimeId: "src",
          serviceTimeStartsAt: new Date(T0).toISOString(),
          startedAt: new Date(T0).toISOString(), endedAt: null,
          meterId: null, metricKey: null, items: [],
        }),
      ),
    );

    const outcome = await mergeServiceRecords("src", "tgt");

    assert.deepEqual(outcome.merged, ["attendance"], "attendance had both sides");
    assert.deepEqual(outcome.moved, ["spl"], "spl had only the source and must be re-keyed");

    assert.equal(await splHistoryStore.get("src"), null, "the orphan must not be left behind");
    const spl = await splHistoryStore.get("tgt");
    assert.ok(spl, "the source's SPL data must survive under the target key");
    assert.equal(spl.serviceKey, "tgt", "and must be re-keyed, not just copied");
  });

  it("tells an open History page the source's rows are gone, merged or moved", async () => {
    await attendanceStore.upsert(record("tgt", 100, [100, 110], 0));
    await attendanceStore.upsert(record("src", 200, [200, 210], 30));
    await serviceTimelineStore.upsert({ ...record("src", 0, [0], 30), items: [] } as never);
    const from = broadcasts.length;

    const outcome = await mergeServiceRecords("src", "tgt");

    assert.deepEqual(outcome.merged, ["attendance"]);
    assert.deepEqual(outcome.moved, ["timeline"]);
    assert.deepEqual(removalsSince(from), ["attendance:removed src", "service-timeline:removed src"]);
  });

  it("tells it the same for the other two paths: a timeline merged, an attendance moved", async () => {
    await serviceTimelineStore.upsert({ ...record("tgt", 0, [0], 0), items: [] } as never);
    await serviceTimelineStore.upsert({ ...record("src", 0, [0], 30), items: [] } as never);
    await attendanceStore.upsert(record("src", 200, [200, 210], 30));
    const from = broadcasts.length;

    const outcome = await mergeServiceRecords("src", "tgt");

    assert.deepEqual(outcome.merged, ["timeline"]);
    assert.deepEqual(outcome.moved, ["attendance"]);
    assert.deepEqual(removalsSince(from), ["attendance:removed src", "service-timeline:removed src"]);
  });

  it("reports which stores it touched rather than a bare ok", async () => {
    await attendanceStore.upsert(record("tgt", 100, [100], 0));
    await attendanceStore.upsert(record("src", 200, [200], 30));

    const outcome = await mergeServiceRecords("src", "tgt");

    // Partial success used to be indistinguishable from complete success.
    assert.deepEqual(outcome.merged, ["attendance"]);
    assert.deepEqual(outcome.moved, []);
    assert.equal(typeof outcome.archivesMoved, "boolean");
  });

  it("refuses when the target has no record at all, before anything moves", async () => {
    await attendanceStore.upsert(record("src", 200, [200], 30));
    await assert.rejects(
      () => mergeServiceRecords("src", "tgt"),
      /Nothing to merge into/,
      "merging into nothing must fail loudly, not move an archive under a record that is not there",
    );
    assert.ok(await attendanceStore.get("src"), "the source must be untouched");
  });

  // Pre-existing (not new in this release): mergeArchives moves baptism.csv to
  // the target's archive directory, but the STORED sessions (baptismStore
  // holds them in one flat list, not per-serviceKey like the stores above)
  // kept the source's serviceKey — orphaned the moment this same merge
  // deletes the source's own service record.
  it("re-keys stored baptism sessions onto the target instead of orphaning them", async () => {
    await attendanceStore.upsert(record("tgt", 100, [100], 0));
    await attendanceStore.upsert(record("src", 200, [200], 30));
    const session1 = baptismSession({
      id: "bap-merge-1",
      startedAt: new Date(T0).toISOString(),
      finishedAt: new Date(T0 + 60_000).toISOString(),
      people: [{ testimonyMs: 1, baptizeMs: 1 }],
      title: null,
      serviceTypeId: null,
      planId: null,
      serviceKey: "src",
    });
    await baptismStore.addSession(session1);

    const outcome = await mergeServiceRecords("src", "tgt");

    assert.ok(outcome.moved.includes("baptism sessions"), "the merge must report the re-key");
    const all = await baptismStore.listSessions();
    assert.equal(all.find((s) => s.id === "bap-merge-1")?.serviceKey, "tgt", "the session must follow the archive it belongs to");
  });

  // Re-keying the store (above) is silent to everything BUT the next fetch of
  // it. A Baptisms tab or History page already open on the target — or on the
  // source, before it disappears from the list — keeps showing what it last
  // fetched until something tells it to reload. reload-on-baptism-change.ts
  // (shared by both pages) reloads unconditionally on `baptism:rebuilt`, the
  // same channel a rebuild's own restoredIds push already uses.
  it("announces the re-key on baptism:rebuilt, so an open Baptisms tab or History page reloads", async () => {
    await attendanceStore.upsert(record("tgt", 100, [100], 0));
    await attendanceStore.upsert(record("src", 200, [200], 30));
    const session2 = baptismSession({
      id: "bap-merge-2",
      startedAt: new Date(T0).toISOString(),
      finishedAt: new Date(T0 + 60_000).toISOString(),
      people: [{ testimonyMs: 1, baptizeMs: 1 }],
      title: null,
      serviceTypeId: null,
      planId: null,
      serviceKey: "src",
    });
    await baptismStore.addSession(session2);

    broadcasts.length = 0;
    await mergeServiceRecords("src", "tgt");

    const push = broadcasts.find((p) => p.channel === "baptism:rebuilt");
    assert.ok(push, `expected a baptism:rebuilt push once a session actually re-keyed, got: ${JSON.stringify(broadcasts.map((p) => p.channel))}`);
    assert.deepEqual(push?.payload, { serviceKey: "tgt", ids: ["bap-merge-2"] });
  });

  it("does not announce baptism:rebuilt when nothing was re-keyed", async () => {
    await attendanceStore.upsert(record("tgt", 100, [100], 0));
    await attendanceStore.upsert(record("src", 200, [200], 30));

    broadcasts.length = 0;
    await mergeServiceRecords("src", "tgt");

    assert.equal(
      broadcasts.some((p) => p.channel === "baptism:rebuilt"),
      false,
      "no baptism session moved, so baptism:rebuilt must not fire",
    );
  });
});

// The bug this exists for: History's Edit times read and wrote its fields in the
// BROWSER's zone, anchored on the service date. An evening service in Chicago
// viewed from a UTC browser sits on the next UTC day, so the stamps Save sent back
// — both of them, changed or not — were a day early. The window moved a day, and
// everything recorded in the real one fell outside it and was deleted: every
// item, every SPL item, every attendance sample, from pressing Save on an
// untouched form. Attendance re-derives from these stored samples, so Rebuild
// from raw does not bring them back.
describe("a window edit that would delete recorded data", () => {
  const KEY = "st1:plan-eve:6pm";
  // 18:00-19:30 in Chicago on 22 Nov 2026 — 00:00-01:30 UTC on the 23rd.
  const START = "2026-11-23T00:00:00.000Z";
  const END = "2026-11-23T01:30:00.000Z";
  const DAY_MS = 86_400_000;
  const shift = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();
  const eve = {
    serviceTypeId: "st1", planId: "plan-eve", planTitle: null, seriesTitle: null,
    serviceDate: "2026-11-22", serviceTimeId: "6pm", serviceTimeStartsAt: START,
    startedAt: START, endedAt: END,
  };
  const item = (itemId: string, sequence: number, startMin: number, endMin: number) =>
    olderItem({
      itemId, title: itemId, sequence, plannedLengthSec: null,
      startedAt: shift(START, startMin * 60_000), endedAt: shift(START, endMin * 60_000),
      actualDurationSec: (endMin - startMin) * 60,
    });
  /** A sound-level item as an older install kept it: no type, and no equivalent level yet. */
  const splItem = (itemId: string, sequence: number, startMin: number, endMin: number) =>
    without(
      splRun({
        itemId, title: itemId, sequence, metrics: {}, maxSpl: 90, sampleCount: 10,
        startedAt: shift(START, startMin * 60_000), endedAt: shift(START, endMin * 60_000),
      }),
      "itemType", "leqSpl",
    );

  async function seed(): Promise<void> {
    await serviceTimelineStore.upsert(
      without(
        timelineRecord({
          ...eve, serviceKey: KEY,
          items: [item("welcome", 0, 0, 10), item("worship", 1, 10, 40), item("message", 2, 40, 85)],
        }),
        "serviceTypeName", "openingItemId", "pacingResetAt",
      ),
    );
    await splHistoryStore.upsert(
      without(
        splRecord({
          ...eve, serviceKey: KEY, meterId: null, metricKey: null,
          items: [splItem("welcome", 0, 0, 10), splItem("worship", 1, 10, 40), splItem("message", 2, 40, 85)],
        }),
        "serviceTypeName", "openingItemId",
      ),
    );
    await attendanceStore.upsert(
      without(
        attendanceRecord({
          ...eve, serviceKey: KEY, serviceStartedAt: START,
          attendanceBaseline: 0, totalAttendance: 0, peakAttendance: 0, peakOccupancy: 0,
          minOccupancy: null, lastAttendance: 0, lastOccupancy: 0,
          samples: [5, 20, 45, 70].map((min) => ({ t: shift(START, min * 60_000), attendance: 100, occupancy: 100 })),
        }),
        "serviceTypeName", "openingItemId",
      ),
    );
  }

  /** What each store answers now — read through `get`, which hands back the
   *  live in-memory record, so a refusal that trimmed in place shows here. */
  async function held() {
    const tl = (await serviceTimelineStore.get(KEY))!;
    const att = (await attendanceStore.get(KEY))!;
    const spl = (await splHistoryStore.get(KEY))!;
    return {
      window: [tl.startedAt, tl.endedAt, att.startedAt, att.endedAt, spl.startedAt, spl.endedAt],
      items: tl.items.length,
      samples: att.samples.length,
      splItems: spl.items.length,
    };
  }

  beforeEach(async () => {
    idle();
    await seed();
  });

  it("refuses the window a UTC browser sent back a day early, and changes nothing", async (t) => {
    const before = await held();
    const wrote = recordConsole(t);
    await assert.rejects(
      () => editServiceWindow(KEY, { startedAt: shift(START, -DAY_MS), endedAt: shift(END, -DAY_MS) }),
      (err: Error & { code?: string; status?: number }) => {
        assert.ok(err instanceof WindowTrimsDataError, `not the trim refusal: ${err.message}`);
        assert.equal(err.status, 409);
        assert.equal(err.code, "trims-data");
        assert.match(err.message, /3 timeline items, 4 attendance samples and 3 SPL items/);
        return true;
      },
    );
    assert.deepEqual(await held(), before, "a refused window edit changed a record");
    const warnings = wrote.text("warn");
    assert.equal(
      warnings.filter((l) => l.includes("[history]") && l.includes("refused")).length,
      1,
      `the refusal was not logged: ${JSON.stringify(warnings)}`,
    );
  });

  it("applies the same edit when it is sent as a trim, and logs what it dropped", async (t) => {
    const wrote = recordConsole(t);
    const trimmed = await editServiceWindow(KEY, { endedAt: shift(START, 30 * 60_000), trim: true });
    // The end moved to 18:30: the message (18:40) goes, and with the 60-minute
    // taper every sample stays, re-tagged.
    assert.deepEqual(trimmed, { items: 1, itemTimeEdits: 0, samples: 0, splItems: 1 });
    const after = await held();
    assert.equal(after.items, 2);
    assert.equal(after.splItems, 2);
    const warnings = wrote.text("warn");
    assert.equal(
      warnings.filter((l) => l.includes("[history]") && l.includes("trimmed 1 timeline item and 1 SPL item")).length,
      1,
      `the trim was not logged: ${JSON.stringify(warnings)}`,
    );
  });

  it("applies an edit that deletes nothing without asking", async () => {
    await editServiceWindow(KEY, { endedAt: shift(END, 5 * 60_000) });
    assert.equal((await held()).window[1], shift(END, 5 * 60_000));
  });

  it("refuses an end that is not after the start, and changes nothing", async () => {
    // A service past midnight whose end was put on the start's date: the end
    // lands before the start. Nothing about that is a window.
    const before = await held();
    await assert.rejects(
      () => editServiceWindow(KEY, { endedAt: shift(START, -60 * 60_000), trim: true }),
      (err: Error & { status?: number }) => err instanceof InvalidWindowError && err.status === 400,
    );
    assert.deepEqual(await held(), before);
  });

  it("refuses a stamp that is not a time, and changes nothing", async () => {
    // Date.parse of this is NaN, and a NaN end once filtered out every item.
    const before = await held();
    await assert.rejects(
      () => editServiceWindow(KEY, { endedAt: "19:30", trim: true }),
      (err: Error & { status?: number }) => err instanceof InvalidWindowError && err.status === 400,
    );
    assert.deepEqual(await held(), before);
  });
});

describe("a refused window edit leaves the recorders alone", () => {
  // forgetAll releases every recorder's copy of the service. It ran before the
  // trim refusal, so a refused (409) edit, or an end before the start (400),
  // still dropped the recorders' caches. A refusal changes nothing.
  const KEY = "st1:plan-forget:9am";
  const START = "2026-11-22T15:00:00.000Z";
  const END = "2026-11-22T16:30:00.000Z";
  const at = (min: number) => new Date(Date.parse(START) + min * 60_000).toISOString();
  let order: string[] = [];
  const real = {
    forget: RECORDERS.map(([, r]) => (r as unknown as { forget: (k: string) => void }).forget),
    upsert: serviceTimelineStore.upsert,
  };

  beforeEach(async () => {
    idle();
    await serviceTimelineStore.upsert(
      without(
        timelineRecord({
          serviceKey: KEY, serviceTypeId: "st1", planId: "plan-forget", planTitle: null, seriesTitle: null,
          serviceDate: "2026-11-22", serviceTimeId: "9am", serviceTimeStartsAt: START, startedAt: START, endedAt: END,
          items: [
            olderItem({ itemId: "a", title: "a", sequence: 0, plannedLengthSec: null, startedAt: at(0), endedAt: at(40), actualDurationSec: 2400 }),
            olderItem({ itemId: "b", title: "b", sequence: 1, plannedLengthSec: null, startedAt: at(40), endedAt: at(85), actualDurationSec: 2700 }),
          ],
        }),
        "serviceTypeName", "openingItemId", "pacingResetAt",
      ),
    );
    order = [];
    for (const [name, r] of RECORDERS) {
      const rec = r as unknown as { forget: (k: string) => void };
      const was = rec.forget.bind(rec);
      rec.forget = (k: string) => {
        order.push(`forget:${name}`);
        was(k);
      };
    }
    serviceTimelineStore.upsert = (async (...a: Parameters<typeof serviceTimelineStore.upsert>) => {
      order.push("upsert");
      return real.upsert.apply(serviceTimelineStore, a);
    }) as typeof serviceTimelineStore.upsert;
  });

  const restore = () => {
    RECORDERS.forEach(([, r], i) => ((r as unknown as { forget: unknown }).forget = real.forget[i]));
    serviceTimelineStore.upsert = real.upsert;
  };

  it("a refused trim (409) forgets nothing", async () => {
    try {
      await assert.rejects(() => editServiceWindow(KEY, { endedAt: at(30) }), WindowTrimsDataError);
      assert.deepEqual(order, [], "a refused edit released the recorders' copies");
    } finally {
      restore();
    }
  });

  it("an end before the start (400) forgets nothing", async () => {
    try {
      await assert.rejects(() => editServiceWindow(KEY, { endedAt: at(-30), trim: true }), InvalidWindowError);
      assert.deepEqual(order, [], "a refused edit released the recorders' copies");
    } finally {
      restore();
    }
  });

  it("a refused item time (an end before its start) forgets nothing", async () => {
    try {
      await assert.rejects(() => setItemTimes(KEY, "a", 0, { startedAt: at(30), endedAt: at(10) }), /end has to come after the start/);
      assert.deepEqual(order, [], "a refused item time released the recorders' copies");
    } finally {
      restore();
    }
  });

  it("an edit that lands forgets every recorder's copy before its first write", async () => {
    try {
      await editServiceWindow(KEY, { endedAt: at(95) });
      assert.equal(order.at(-1), "upsert", order.join(", "));
      assert.deepEqual(order.slice(0, -1).sort(), ["forget:attendance", "forget:spl", "forget:timeline"], order.join(", "));
    } finally {
      restore();
    }
  });
});

describe("editing a service window keeps the ramp and the taper", () => {
  // The bug this exists for: `att.samples` was filtered to the service window
  // and then upserted, so the FIRST timing correction deleted every pre-service
  // and post-service sample from the stored record. The arrival ramp and the
  // emptying-room fade an operator was looking at vanished because they nudged
  // an end time by a minute — and the write is destructive, so they do not come
  // back.
  const KEY = "taper-key";

  /** A record with 10 in-service minutes, a 20-minute ramp before it and a
   *  20-minute taper after — the shape the recorder actually writes. */
  async function seed(): Promise<void> {
    const startMs = T0 + 30 * 60_000;
    const endMs = startMs + 10 * 60_000;
    const at = (ms: number, phase?: "pre" | "post") => ({
      t: new Date(ms).toISOString(),
      attendance: 10,
      occupancy: 10,
      ...(phase ? { phase } : {}),
    });
    await attendanceStore.upsert(
      older(
        attendanceRecord({
          serviceKey: KEY,
          serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "Sunday",
          seriesTitle: null, serviceDate: "2026-08-09", serviceTimeId: KEY,
          serviceTimeStartsAt: new Date(T0).toISOString(),
          startedAt: new Date(startMs).toISOString(),
          serviceStartedAt: new Date(startMs).toISOString(),
          endedAt: new Date(endMs).toISOString(),
          samples: [
            at(startMs - 20 * 60_000, "pre"),
            at(startMs - 10 * 60_000, "pre"),
            at(startMs + 2 * 60_000),
            at(startMs + 8 * 60_000),
            at(endMs + 5 * 60_000, "post"),
            at(endMs + 15 * 60_000, "post"),
          ],
          attendanceBaseline: 0, totalAttendance: 10,
          peakAttendance: 10, peakOccupancy: 10, minOccupancy: 10,
          lastAttendance: 10, lastOccupancy: 10,
        }),
      ),
    );
  }

  beforeEach(seed);

  it("keeps the post-service taper when the end time is corrected", async () => {
    const before = await attendanceStore.get(KEY);
    const startMs = Date.parse(before!.startedAt);
    // Nudge the end by one minute — the smallest correction there is.
    await editServiceWindow(KEY, { endedAt: new Date(startMs + 11 * 60_000).toISOString() });

    const after = await attendanceStore.get(KEY);
    const post = after!.samples.filter((s) => s.phase === "post");
    assert.ok(post.length > 0, "the taper was deleted by a one-minute timing fix");
  });

  it("keeps the pre-service ramp too", async () => {
    const before = await attendanceStore.get(KEY);
    await editServiceWindow(KEY, { startedAt: new Date(Date.parse(before!.startedAt) + 60_000).toISOString() });

    const after = await attendanceStore.get(KEY);
    assert.ok(after!.samples.some((s) => s.phase === "pre"), "the arrival ramp was deleted");
  });

  it("re-tags a sample the new window swallowed", async () => {
    // Pull the start EARLIER than the first ramp sample: what was "pre" is now
    // inside the service, so it must stop being tagged — otherwise it goes on
    // being excluded from Peak/Lowest for a service it is now part of.
    const before = await attendanceStore.get(KEY);
    const startMs = Date.parse(before!.startedAt);
    await editServiceWindow(KEY, { startedAt: new Date(startMs - 25 * 60_000).toISOString() });

    const after = await attendanceStore.get(KEY);
    const wasRamp = after!.samples.find((s) => Date.parse(s.t) === startMs - 20 * 60_000);
    assert.ok(wasRamp, "the sample went missing entirely");
    assert.equal(wasRamp!.phase, undefined, "a sample now inside the service is still tagged as ramp");
  });

  it("still drops what falls outside even the ramp and taper", async () => {
    // Trimming a bad capture has to actually trim. The default taper window is
    // 60 minutes either side, so move the end two hours earlier and the late
    // taper samples fall outside it.
    const before = await attendanceStore.get(KEY);
    const startMs = Date.parse(before!.startedAt);
    await editServiceWindow(KEY, { endedAt: new Date(startMs + 3 * 60_000).toISOString() });

    const after = await attendanceStore.get(KEY);
    assert.ok(
      after!.samples.every((s) => Date.parse(s.t) <= startMs + 3 * 60_000 + 61 * 60_000),
      "a sample well past the taper window survived a trim",
    );
  });
});

// A plan item can appear in a record more than once — reprised, or a second
// service's run caught before the occurrence split. setItemCounted used
// `items.find`, so the override landed on the first entry and the row the
// operator actually clicked stayed as it was; the checkbox read as dead.
describe("setItemCounted with an item that ran twice", () => {
  it("sets the override on every entry for the id", async () => {
    const { setItemCounted } = await import("./history-edit.js");
    const key = "st1:p1:twice";
    await serviceTimelineStore.upsert(
      older(
        timelineRecord({
          serviceKey: key,
          serviceTypeId: "st1",
          serviceTypeName: null,
          planId: "p1",
          planTitle: "Sunday",
          seriesTitle: null,
          serviceDate: "2026-09-18",
          serviceTimeId: "twice",
          serviceTimeStartsAt: new Date(T0).toISOString(),
          startedAt: new Date(T0).toISOString(),
          endedAt: new Date(T0 + 60 * 60_000).toISOString(),
          items: [
            olderItem({ itemId: "doors", title: "Doors", sequence: 0, plannedLengthSec: 378, startedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + 500_000).toISOString(), actualDurationSec: 500 }),
            olderItem({ itemId: "song", title: "Song", sequence: 1, plannedLengthSec: 300, startedAt: new Date(T0 + 500_000).toISOString(), endedAt: new Date(T0 + 800_000).toISOString(), actualDurationSec: 300 }),
            olderItem({ itemId: "doors", title: "Doors", sequence: 2, plannedLengthSec: 378, startedAt: new Date(T0 + 800_000).toISOString(), endedAt: new Date(T0 + 1_200_000).toISOString(), actualDurationSec: 400 }),
          ],
        }),
      ),
    );

    await setItemCounted(key, "doors", false);

    const tl = await serviceTimelineStore.get(key);
    const doors = tl!.items.filter((i) => i.itemId === "doors");
    assert.equal(doors.length, 2);
    assert.deepEqual(
      doors.map((i) => i.counted),
      [false, false],
      "the second run of the item kept the default — the row the operator clicked did nothing",
    );
    assert.equal(tl!.items.find((i) => i.itemId === "song")!.counted, undefined, "an unrelated item was overridden");
  });
});

// The same "an item can run twice" shape in the MERGE path. Both stores unioned
// their items with `new Set(target.items.map((i) => i.itemId))`, so a source
// that ran an item twice contributed at most one run: merging a fragment back
// into the main record dropped the reprise, and with it its levels and timings.
describe("mergeServiceRecords with an item that ran twice on the source", () => {
  const T = Date.parse("2026-09-18T23:00:00.000Z");
  const iso = (offset: number) => new Date(T + offset).toISOString();

  function timeline(key: string, items: ServiceTimelineItem[]) {
    return older(
      timelineRecord({
        serviceKey: key,
        serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "Sunday",
        seriesTitle: null, serviceDate: "2026-09-18", serviceTimeId: key,
        serviceTimeStartsAt: iso(0), startedAt: iso(0), endedAt: iso(90 * 60_000),
        items,
      }),
    );
  }
  function spl(key: string, items: ServiceSplHistory["items"]) {
    return older(
      splRecord({
        serviceKey: key,
        serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "Sunday",
        seriesTitle: null, serviceDate: "2026-09-18", serviceTimeId: key,
        serviceTimeStartsAt: iso(0), startedAt: iso(0), endedAt: iso(90 * 60_000),
        meterId: "m1", metricKey: "SPL A Slow", items,
      }),
    );
  }
  const tlItem = (id: string, seq: number, at: number, dur: number) =>
    olderItem({
      itemId: id, title: id, sequence: seq, plannedLengthSec: 300,
      startedAt: iso(at), endedAt: iso(at + dur * 1000), actualDurationSec: dur,
    });
  const splItem = (id: string, seq: number, at: number, max: number) =>
    splRun({
      itemId: id, title: id, itemType: "item", sequence: seq,
      metrics: { "SPL A Slow": { max, avg: null, leq: max - 3, count: 10 } },
      maxSpl: max, leqSpl: max - 3, sampleCount: 10,
      startedAt: iso(at), endedAt: iso(at + 300_000),
    });

  beforeEach(async () => {
    for (const k of ["two-src", "two-tgt"]) {
      await serviceTimelineStore.delete(k);
      await splHistoryStore.delete(k);
      await attendanceStore.delete(k);
    }
  });

  it("keeps both runs of an item in the timeline and the SPL record", async () => {
    // The target caught only the first Doors; the fragment has both runs.
    await serviceTimelineStore.upsert(timeline("two-tgt", [tlItem("doors", 0, 0, 500)]));
    await serviceTimelineStore.upsert(
      timeline("two-src", [tlItem("doors", 0, 0, 1), tlItem("song", 1, 600_000, 300), tlItem("doors", 2, 4_800_000, 400)]),
    );
    await splHistoryStore.upsert(spl("two-tgt", [splItem("doors", 0, 0, 104)]));
    await splHistoryStore.upsert(
      spl("two-src", [splItem("doors", 0, 0, 1), splItem("song", 1, 600_000, 99), splItem("doors", 2, 4_800_000, 78)]),
    );

    await mergeServiceRecords("two-src", "two-tgt");

    const tl = await serviceTimelineStore.get("two-tgt");
    const tlDoors = tl!.items.filter((i) => i.itemId === "doors");
    assert.equal(tlDoors.length, 2, "the fragment's second run of Doors was dropped from the timeline");
    assert.equal(tlDoors[0]!.actualDurationSec, 500, "the local run must not be overwritten");
    assert.equal(tlDoors[1]!.actualDurationSec, 400, "the run taken is the fragment's SECOND one");

    const sp = await splHistoryStore.get("two-tgt");
    const splDoors = sp!.items.filter((i) => i.itemId === "doors");
    assert.equal(splDoors.length, 2, "the fragment's second run of Doors was dropped from the SPL record");
    assert.equal(splDoors[0]!.maxSpl, 104, "the local run's level must not be overwritten");
    assert.equal(splDoors[1]!.maxSpl, 78, "the re-run's own level");
    assert.deepEqual(
      sp!.items.map((i) => i.sequence),
      [0, 1, 2],
      "the merged record is renumbered without gaps",
    );
    assert.deepEqual(
      sp!.items.map((i) => i.itemId),
      ["doors", "song", "doors"],
      "runs taken from the source land where they happened, not after everything local",
    );
  });

  it("item time corrections follow their item through the merge's renumber", async () => {
    // The merge re-sorts by start time and reassigns every sequence, and an item
    // time edit is keyed by (itemId, sequence). Left alone, the operator's
    // correction of the source's "song" would still be in the merged record and
    // would land on whichever run took sequence 1.
    await serviceTimelineStore.upsert(timeline("two-tgt", [tlItem("doors", 0, 0, 500)]));
    const src: ServiceTimeline = { ...timeline("two-src", [tlItem("song", 0, 600_000, 300)]), itemTimeEdits: [{ itemId: "song", sequence: 0, endedAt: iso(600_000 + 120_000), editedAt: iso(0) }] };
    await serviceTimelineStore.upsert(src);

    await mergeServiceRecords("two-src", "two-tgt");

    const tl = (await serviceTimelineStore.get("two-tgt"))!;
    const song = tl.items.find((i) => i.itemId === "song")!;
    assert.equal(song.sequence, 1, "precondition: the merge renumbered it");
    assert.deepEqual(
      tl.itemTimeEdits,
      [{ itemId: "song", sequence: 1, endedAt: iso(720_000), editedAt: iso(0) }],
      "the edit must be re-keyed onto the item's new sequence",
    );
    const effective = overlaidTimeline(tl);
    assert.equal(effective.items[1].actualDurationSec, 120, "the correction still applies after a merge");
    assert.equal(effective.items[0].editedFrom, undefined, "and did not land on the wrong row");
  });
});

// ── One way to end a record, whatever its kind ─────────────────────────────
//
// A window edit clamped a timeline item that ran past the new end, and only
// DROPPED the SPL items that started after it: the SPL twin of the same item
// kept its old end, so the sound section drew an item running ten minutes past
// the service. And the merges derived the merged end three ways: the timeline
// from its latest ITEM end, attendance and SPL from the later record end. A
// target whose window outlasted its last item had its timeline end pulled back
// to that item, while its attendance and SPL kept theirs.
describe("window edits and merges end every kind of record alike", () => {
  const T = Date.parse("2026-10-04T15:00:00.000Z");
  const iso = (min: number) => new Date(T + min * 60_000).toISOString();
  /** The occurrence, as each store names it. */
  const ident = (key: string, startMin: number, endMin: number) => ({
    serviceKey: key, serviceTypeName: null, planTitle: "Sunday",
    seriesTitle: null, serviceDate: "2026-10-04", serviceTimeId: key,
    serviceTimeStartsAt: iso(0), startedAt: iso(startMin), endedAt: iso(endMin),
  });
  const tlRecord = (key: string, startMin: number, endMin: number, items: ServiceTimelineItem[]) =>
    older(timelineRecord({ ...ident(key, startMin, endMin), items }));
  const splOf = (key: string, startMin: number, endMin: number, items: ServiceSplHistory["items"]) =>
    older(splRecord({ ...ident(key, startMin, endMin), meterId: "m1", metricKey: "SPL A Slow", items }));
  const tlItem = (id: string, seq: number, from: number, to: number) =>
    olderItem({
      itemId: id, title: id, sequence: seq, plannedLengthSec: 300,
      startedAt: iso(from), endedAt: iso(to), actualDurationSec: (to - from) * 60,
    });
  const splItem = (id: string, seq: number, from: number, to: number) =>
    splRun({
      itemId: id, title: id, itemType: "item", sequence: seq,
      metrics: { "SPL A Slow": { max: 95, avg: null, leq: 92, count: 10 } },
      maxSpl: 95, leqSpl: 92, sampleCount: 10, startedAt: iso(from), endedAt: iso(to),
    });

  beforeEach(async () => {
    idle();
    for (const k of ["end-win", "end-src", "end-tgt"]) {
      await serviceTimelineStore.delete(k);
      await splHistoryStore.delete(k);
      await attendanceStore.delete(k);
    }
  });

  it("a window trim clamps an SPL item that runs past the new end, as it does the timeline's", async () => {
    await serviceTimelineStore.upsert(tlRecord("end-win", 0, 75, [tlItem("song", 0, 0, 40), tlItem("sermon", 1, 40, 70)]));
    await splHistoryStore.upsert(splOf("end-win", 0, 75, [splItem("song", 0, 0, 40), splItem("sermon", 1, 40, 70)]));

    const trim = await editServiceWindow("end-win", { endedAt: iso(60) });

    assert.deepEqual(trim, { items: 0, itemTimeEdits: 0, samples: 0, splItems: 0 }, "a clamp deletes nothing, so it is not a trim");
    const tl = (await serviceTimelineStore.get("end-win"))!;
    const spl = (await splHistoryStore.get("end-win"))!;
    assert.equal(tl.items[1].endedAt, iso(60));
    assert.equal(spl.items[1].endedAt, iso(60), "the SPL twin of the clamped timeline item kept its old end");
    assert.equal(spl.items[0].endedAt, iso(40), "an item inside the window is left alone");
  });

  it("a merge keeps the target's own end when its window outlasts its last item", async () => {
    // The target's window was extended past its last item (an Edit times), and
    // a leading fragment is merged into it.
    await serviceTimelineStore.upsert(tlRecord("end-tgt", 10, 90, [tlItem("sermon", 0, 10, 60)]));
    await serviceTimelineStore.upsert(tlRecord("end-src", 0, 10, [tlItem("doors", 0, 0, 10)]));
    await splHistoryStore.upsert(splOf("end-tgt", 10, 90, [splItem("sermon", 0, 10, 60)]));
    await splHistoryStore.upsert(splOf("end-src", 0, 10, [splItem("doors", 0, 0, 10)]));

    await mergeServiceRecords("end-src", "end-tgt");

    assert.equal((await splHistoryStore.get("end-tgt"))!.endedAt, iso(90));
    assert.equal((await serviceTimelineStore.get("end-tgt"))!.endedAt, iso(90), "the timeline's end was pulled back to its last item");
  });

  it("a merge takes the later end, from either side, for all three kinds", async () => {
    const att = (key: string, startMin: number, endMin: number) =>
      without(
        attendanceRecord({
          ...ident(key, startMin, endMin), samples: [{ t: iso(startMin + 1), attendance: 0, occupancy: 10 }],
          attendanceBaseline: 0, totalAttendance: 0, peakAttendance: 0, peakOccupancy: 10, minOccupancy: 10, lastAttendance: 0, lastOccupancy: 10,
        }),
        "openingItemId", "serviceStartedAt",
      );
    await serviceTimelineStore.upsert(tlRecord("end-tgt", 0, 60, [tlItem("song", 0, 0, 60)]));
    await serviceTimelineStore.upsert(tlRecord("end-src", 60, 95, [tlItem("sermon", 0, 60, 90)]));
    await attendanceStore.upsert(att("end-tgt", 0, 60));
    await attendanceStore.upsert(att("end-src", 60, 95));
    await splHistoryStore.upsert(splOf("end-tgt", 0, 60, [splItem("song", 0, 0, 60)]));
    await splHistoryStore.upsert(splOf("end-src", 60, 95, [splItem("sermon", 0, 60, 90)]));

    await mergeServiceRecords("end-src", "end-tgt");

    assert.equal((await serviceTimelineStore.get("end-tgt"))!.endedAt, iso(95), "timeline");
    assert.equal((await attendanceStore.get("end-tgt"))!.endedAt, iso(95), "attendance");
    assert.equal((await splHistoryStore.get("end-tgt"))!.endedAt, iso(95), "spl");
  });

  it("a leading fragment's runs are numbered first, in the order they ran", async () => {
    await splHistoryStore.upsert(splOf("end-tgt", 10, 60, [splItem("sermon", 0, 10, 60)]));
    await splHistoryStore.upsert(splOf("end-src", 0, 10, [splItem("doors", 0, 0, 10)]));
    await serviceTimelineStore.upsert(tlRecord("end-tgt", 10, 60, [tlItem("sermon", 0, 10, 60)]));

    await mergeServiceRecords("end-src", "end-tgt");

    const items = (await splHistoryStore.get("end-tgt"))!.items;
    assert.deepEqual(items.map((i) => [i.itemId, i.sequence]), [["doors", 0], ["sermon", 1]]);
  });
});

describe("merging attendance the frames cannot align", () => {
  const T = Date.parse("2026-10-11T15:00:00.000Z");
  const at = (min: number) => new Date(T + min * 60_000).toISOString();
  const rec = (key: string, baseline: number | null, mins: number[]) =>
    without(
      attendanceRecord({
        serviceKey: key, serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "Sunday",
        seriesTitle: null, serviceDate: "2026-10-11", serviceTimeId: key, serviceTimeStartsAt: at(0),
        startedAt: at(mins[0]!), endedAt: at(mins[mins.length - 1]!),
        samples: mins.map((m) => ({ t: at(m), attendance: m, occupancy: 100 })),
        attendanceBaseline: baseline, totalAttendance: 0, peakAttendance: 0, peakOccupancy: 100,
        minOccupancy: 100, lastAttendance: 0, lastOccupancy: 100,
      }),
      "openingItemId", "serviceStartedAt",
    );

  beforeEach(async () => {
    idle();
    for (const k of ["nf-src", "nf-tgt"]) {
      await serviceTimelineStore.delete(k);
      await attendanceStore.delete(k);
    }
  });

  // A baseline that is not a number describes no frame. (A null one does: the
  // raw counts, so it aligns; see "merging either way keeps every raw count
  // recoverable".)
  const unreadable = (key: string, mins: number[]) => ({ ...rec(key, null, mins), attendanceBaseline: "520" });

  it("says so on a [history-edit] line", async (t) => {
    await attendanceStore.upsert(rec("nf-tgt", 500, [0, 1, 2]) as never);
    await attendanceStore.upsert(unreadable("nf-src", [3, 4]) as never);
    const wrote = recordConsole(t);
    await mergeServiceRecords("nf-src", "nf-tgt");
    const warned = wrote.text("warn");
    assert.ok(warned.some((w) => w.startsWith("[history-edit]") && w.includes("without aligning")), warned.join("\n"));
  });

  it("carries a source's unaligned mark onto the target its samples join", async () => {
    await attendanceStore.upsert(rec("nf-tgt", 500, [0, 1, 2]) as never);
    await attendanceStore.upsert({ ...rec("nf-src", 500, [3, 4]), attendanceUnaligned: true } as never);
    await mergeServiceRecords("nf-src", "nf-tgt");
    assert.equal((await attendanceStore.get("nf-tgt"))!.attendanceUnaligned, true);
  });

  it("marks a merge it could not align, so a later archive import does not align on it", async (t) => {
    await attendanceStore.upsert(rec("nf-tgt", 500, [0, 1, 2]) as never);
    await attendanceStore.upsert(unreadable("nf-src", [3, 4]) as never);
    recordConsole(t);
    await mergeServiceRecords("nf-src", "nf-tgt");
    assert.equal((await attendanceStore.get("nf-tgt"))!.attendanceUnaligned, true);
  });

  it("keeps one copy of a sample both records hold at the same instant", async () => {
    await attendanceStore.upsert(rec("nf-tgt", 500, [0, 1, 2]) as never);
    await attendanceStore.upsert(rec("nf-src", 500, [2, 3]) as never);
    await mergeServiceRecords("nf-src", "nf-tgt");
    const ts = (await attendanceStore.get("nf-tgt"))!.samples.map((s) => s.t);
    assert.deepEqual(ts, [at(0), at(1), at(2), at(3)]);
  });
});

// ── Merging either way: every raw count stays recoverable ──────────────────
//
// raw = sample + baseline, and a null baseline means the samples ARE raw. A
// merge puts both records in one frame and keeps that sum for every sample, so
// each side's raw counts can be read back off the stored result exactly,
// whichever way round the merge ran. A legacy record with no baseline is the
// raw frame itself, so a merge with one converts the other side to raw counts.
// Dropping the source's baseline, as the merge did, lost its raw counts for
// good. A record marked attendanceUnaligned is the one case this cannot
// promise: its baseline does not describe every sample in it, so the pair is
// joined as each record stored it and the result stays marked.
describe("merging either way keeps every raw count recoverable", () => {
  /** stamp → raw count, read off a stored record alone. */
  const raws = (r: ServiceAttendance) =>
    Object.fromEntries(r.samples.map((s) => [s.t, s.attendance + (r.attendanceBaseline ?? 0)]));
  const stored = (r: ServiceAttendance) => Object.fromEntries(r.samples.map((s) => [s.t, s.attendance]));
  const legacy = (key: string, counts: number[], startMin: number) =>
    ({ ...record(key, 0, counts, startMin), attendanceBaseline: null }) as ServiceAttendance;
  const marked = (key: string, baseline: number, counts: number[], startMin: number) =>
    ({ ...record(key, baseline, counts, startMin), attendanceUnaligned: true }) as ServiceAttendance;

  /** Merge `src` into `tgt` through the real stores; the stored target. */
  async function merge(src: ServiceAttendance, tgt: ServiceAttendance) {
    await attendanceStore.upsert(structuredClone(src));
    await attendanceStore.upsert(structuredClone(tgt));
    await mergeServiceRecords(src.serviceKey, tgt.serviceKey);
    assert.equal(await attendanceStore.get(src.serviceKey), null, "the source was not removed");
    return (await attendanceStore.get(tgt.serviceKey))!;
  }

  // [name, make, marked after, peak and last in the merged frame]
  const pairs: [string, () => [ServiceAttendance, ServiceAttendance], boolean, number | null][] = [
    ["no baseline (earlier) + a numeric one", () => [legacy("raw-a", [500, 520, 540], 0), record("raw-b", 540, [540, 560, 580], 10)], false, 580],
    ["no baseline (later) + a numeric one", () => [legacy("raw-a", [540, 560, 580], 10), record("raw-b", 500, [500, 520, 540], 0)], false, 580],
    ["no baseline on either", () => [legacy("raw-a", [500, 520], 0), legacy("raw-b", [600, 620], 10)], false, 620],
    ["marked + a numeric one", () => [marked("raw-a", 100, [130, 140, 150], 0), record("raw-b", 500, [500, 520, 540], 10)], true, null],
  ];

  for (const [name, make, markedAfter, peak] of pairs) {
    it(`${name}: either way, ${markedAfter ? "joined as stored and marked" : "each side's raw counts read back exactly"}`, async (t) => {
      recordConsole(t);
      const [a, b] = make();
      const read = markedAfter ? stored : raws;
      const expected = { ...read(a), ...read(b) };
      for (const [dir, src, tgt] of [["A into B", a, b], ["B into A", b, a]] as const) {
        const out = await merge(src, tgt);
        assert.deepEqual(read(out), expected, `${dir}: raw counts lost: ${out.samples.map((s) => s.attendance).join(", ")} on baseline ${out.attendanceBaseline}`);
        assert.equal(out.attendanceUnaligned === true, markedAfter, `${dir}: marked ${out.attendanceUnaligned}`);
        if (peak != null) {
          // Figures over one frame: the raw frame here, so the peak is the
          // highest raw count, not a raw count beside a re-based one.
          assert.equal(out.peakAttendance, peak, `${dir}: peak taken across frames`);
          assert.equal(out.lastAttendance, peak, `${dir}: last taken across frames`);
        }
        await recalcAttendance(tgt.serviceKey);
        assert.deepEqual(read((await attendanceStore.get(tgt.serviceKey))!), expected, `${dir}: Recalculate lost raw counts`);
        await attendanceStore.delete(tgt.serviceKey);
      }
    });
  }

  it("two known frames still align, as before", async (t) => {
    recordConsole(t);
    const out = await merge(record("dir-a", 100, [100, 120, 150], 0), record("dir-b", 150, [150, 300, 550], 20));
    assert.equal(out.samples.at(-1)!.attendance, 450);
    assert.equal(out.attendanceBaseline, 100);
    assert.equal(out.attendanceUnaligned, undefined);
  });
});

describe("Recalculate on a record it cannot re-base", () => {
  it("leaves a legacy record's raw counts and null baseline as stored, and says so once", async (t) => {
    const wrote = recordConsole(t);
    await attendanceStore.upsert({ ...record("legacy-rc", 0, [500, 520, 540], 0), attendanceBaseline: null } as never);
    await recalcAttendance("legacy-rc");
    const after = (await attendanceStore.get("legacy-rc"))!;
    assert.deepEqual(after.samples.map((s) => s.attendance), [500, 520, 540]);
    assert.equal(after.attendanceBaseline, null);
    assert.equal(after.peakAttendance, 540);
    const lines = wrote.text("log");
    const said = lines.filter((l) => l.startsWith("[history]") && l.includes("legacy-rc") && l.includes("not re-based"));
    assert.equal(said.length, 1, lines.join("\n"));
  });

  it("leaves a record joined without aligning exactly as stored", async (t) => {
    recordConsole(t);
    await attendanceStore.upsert({ ...record("unal-rc", 100, [130, 140, 150], 0), attendanceUnaligned: true } as never);
    await recalcAttendance("unal-rc");
    const after = (await attendanceStore.get("unal-rc"))!;
    assert.deepEqual(after.samples.map((s) => s.attendance), [30, 40, 50]);
    assert.equal(after.attendanceBaseline, 100);
  });
});

// Window edit and rebuild re-derive the figures the same way Recalculate does,
// and say the same thing, once the record is saved and not before: a refused
// edit changes nothing, so it reports nothing re-derived.
describe("window edit and rebuild on a record they cannot re-base", () => {
  const legacy = (key: string) => ({ ...record(key, 0, [500, 520, 540], 0), attendanceBaseline: null }) as never;
  const notRebased = (lines: string[], key: string, action: string) =>
    lines.filter((l) => l.startsWith(`[history] ${key}: ${action} `) && l.includes("not re-based"));

  it("a window edit leaves a legacy record's raw counts and says so once", async (t) => {
    const wrote = recordConsole(t);
    await attendanceStore.upsert(legacy("legacy-we"));
    await editServiceWindow("legacy-we", { startedAt: new Date(T0 - 60_000).toISOString() });
    const after = (await attendanceStore.get("legacy-we"))!;
    assert.deepEqual(after.samples.map((s) => s.attendance), [500, 520, 540]);
    assert.equal(after.attendanceBaseline, null);
    const lines = wrote.text("log", "warn");
    assert.equal(notRebased(lines, "legacy-we", "window edit").length, 1, lines.join("\n"));
  });

  it("a refused window edit reports nothing re-derived", async (t) => {
    const wrote = recordConsole(t);
    // Three hours of readings, cut to the first ten minutes: the taper keeps
    // the early ones and the trim drops the rest, so samples remain to re-derive.
    const raws = Array.from({ length: 180 }, (_, i) => 500 + i);
    await attendanceStore.upsert({ ...record("legacy-wr", 0, raws, 0), attendanceBaseline: null } as never);
    await assert.rejects(() => editServiceWindow("legacy-wr", { endedAt: new Date(T0 + 10 * 60_000).toISOString() }), WindowTrimsDataError);
    const lines = wrote.text("log", "warn");
    assert.deepEqual(notRebased(lines, "legacy-wr", "window edit"), [], lines.join("\n"));
  });

  it("a rebuild leaves a record joined without aligning as stored and says so once", async (t) => {
    const wrote = recordConsole(t);
    await attendanceStore.upsert({ ...record("unal-rb", 100, [130, 140, 150], 0), attendanceUnaligned: true } as never);
    await rebuildServiceRecords("unal-rb");
    const after = (await attendanceStore.get("unal-rb"))!;
    assert.deepEqual(after.samples.map((s) => s.attendance), [30, 40, 50]);
    assert.equal(after.attendanceBaseline, 100);
    const lines = wrote.text("log", "warn");
    assert.equal(notRebased(lines, "unal-rb", "rebuild").length, 1, lines.join("\n"));
  });
});

// The [history] line about samples left as stored, and the [history-edit] line
// about a conversion to raw counts, are said once the record is saved: a save
// that fails changed nothing, so nothing is reported.
describe("what Recalculate, rebuild and merge say, and when", () => {
  const legacy = (key: string, startMin = 0) =>
    ({ ...record(key, 0, [500, 520, 540], startMin), attendanceBaseline: null }) as never;
  const said = (lines: string[], text: string) => lines.filter((l) => l.includes(text));
  const failSaves = (t: TestContext) =>
    t.mock.method(attendanceStore, "upsert", async () => {
      throw new Error("disk full");
    });

  it("a merge with a legacy record says it converted to raw counts and left the samples as stored", async (t) => {
    const wrote = recordConsole(t);
    await attendanceStore.upsert(legacy("say-src"));
    await attendanceStore.upsert(record("say-tgt", 540, [540, 560, 580], 10) as never);
    await mergeServiceRecords("say-src", "say-tgt");
    const lines = wrote.text("log", "warn");
    assert.equal(said(lines, "converted to raw counts").filter((l) => l.startsWith("[history-edit] merge say-src -> say-tgt")).length, 1, lines.join("\n"));
    assert.equal(said(lines, "[history] say-tgt: merge re-derived").length, 1, lines.join("\n"));
  });

  it("a merge whose save fails says neither", async (t) => {
    const wrote = recordConsole(t);
    await attendanceStore.upsert(legacy("sayf-src"));
    await attendanceStore.upsert(record("sayf-tgt", 540, [540, 560, 580], 10) as never);
    failSaves(t);
    await assert.rejects(() => mergeServiceRecords("sayf-src", "sayf-tgt"));
    const lines = wrote.text("log", "warn");
    assert.deepEqual(said(lines, "converted to raw counts"), [], lines.join("\n"));
    assert.deepEqual(said(lines, "re-derived"), [], lines.join("\n"));
  });

  it("a Recalculate whose save fails says nothing re-derived", async (t) => {
    const wrote = recordConsole(t);
    await attendanceStore.upsert(legacy("sayr"));
    failSaves(t);
    await assert.rejects(() => recalcAttendance("sayr"));
    const lines = wrote.text("log", "warn");
    assert.deepEqual(said(lines, "re-derived"), [], lines.join("\n"));
  });

  it("a rebuild whose attendance save fails says nothing re-derived", async (t) => {
    const wrote = recordConsole(t);
    await attendanceStore.upsert(legacy("sayb"));
    failSaves(t);
    await rebuildServiceRecords("sayb").catch(() => {});
    const lines = wrote.text("log", "warn");
    assert.deepEqual(said(lines, "re-derived"), [], lines.join("\n"));
  });
});
