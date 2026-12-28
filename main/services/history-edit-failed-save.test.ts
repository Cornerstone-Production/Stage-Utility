// A history edit whose save fails leaves the record exactly as it was.
//
// The stores cache every record, and upsert updates the cache only once the
// write lands. The edits fetched the cached record and changed it in place
// before saving it, so a write the disk refused (a full card, a read-only
// mount) answered 500 while every later read served the edit as saved, and the
// next restart undid it. Each test here makes the real write fail, by taking
// write permission off the store's directory, and reads the record back.
//
// Every expectation compares against a structuredClone taken BEFORE the record
// was saved: upsert caches the object it is handed, so the seeded object is the
// cached one and would follow any edit made to it.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";

import type { ServiceAttendance, ServiceSplHistory, ServiceTimeline } from "../types/stage.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { attendanceRecord, splItem, splRecord, timelineItem, timelineRecord } from "./fixtures/history-records.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const dataDir = tempDataDir("stage-history-failed-save-", { home: true });

const { attendanceStore } = await import("./attendance-store.js");
const { splHistoryStore } = await import("./spl-history-store.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");
const {
  deleteServiceRecords,
  editServiceWindow,
  mergeServiceRecords,
  rebuildServiceRecords,
  recalcAttendance,
  setItemCounted,
  setItemTimes,
} = await import("./history-edit.js");
const { reconcileOpenRecords } = await import("./reconcile-records.js");

const skip = process.getuid?.() === 0 && "mode bits do not stop root";

const T = Date.parse("2026-10-04T14:00:00.000Z");
const iso = (minutes: number) => new Date(T + minutes * 60_000).toISOString();

/** What names the service `key`: its own key, which is also its service time. */
const named = (key: string) => ({ serviceKey: key, serviceTimeId: key, serviceTimeStartsAt: iso(0) });

function timeline(key: string, open = false): ServiceTimeline {
  return timelineRecord({
    ...named(key),
    startedAt: iso(0),
    endedAt: open ? null : iso(90),
    items: [
      timelineItem({ itemId: "a", title: "Welcome", sequence: 1, plannedLengthSec: 300, startedAt: iso(0), endedAt: iso(5), actualDurationSec: 300 }),
      timelineItem({ itemId: "b", title: "Sermon", sequence: 2, plannedLengthSec: 1800, startedAt: iso(5), endedAt: iso(40), actualDurationSec: 2100 }),
    ],
  });
}

function attendance(key: string, open = false): ServiceAttendance {
  const raws = [100, 160, 220, 240];
  return attendanceRecord({
    ...named(key),
    startedAt: iso(0),
    serviceStartedAt: iso(0),
    endedAt: open ? null : iso(raws.length),
    samples: raws.map((raw, i) => ({ t: iso(i), attendance: raw - 100, occupancy: raw })),
    attendanceBaseline: 100,
    totalAttendance: 240,
    // Stale on purpose, so a recalculation has something to change.
    peakAttendance: 1,
    peakOccupancy: 1,
    minOccupancy: 1,
    lastAttendance: 1,
    lastOccupancy: 1,
  });
}

function spl(key: string, open = false): ServiceSplHistory {
  return splRecord({
    ...named(key),
    startedAt: iso(0),
    endedAt: open ? null : iso(90),
    meterId: "m1",
    metricKey: "SPL A Slow",
    items: [
      splItem({
        itemId: "a", title: "Welcome", itemType: "item", sequence: 1,
        metrics: { "SPL A Slow": { max: 90, avg: null, leq: 87, count: 10 } },
        maxSpl: 90, leqSpl: 87, sampleCount: 10, startedAt: iso(0), endedAt: open ? null : iso(5),
      }),
    ],
  });
}

/** The three stores, typed loosely enough to loop over. */
interface AnyStore {
  get(key: string): Promise<unknown>;
  upsert(record: never): Promise<void>;
}
const STORES: Record<"timeline" | "attendance" | "spl", AnyStore> = {
  timeline: serviceTimelineStore,
  attendance: attendanceStore,
  spl: splHistoryStore,
};
const MAKE: Record<keyof typeof STORES, (key: string, open?: boolean) => { serviceKey: string }> = {
  timeline,
  attendance,
  spl,
};

/** Save `record` and answer a copy of it as it was saved. */
async function seed(store: AnyStore, record: { serviceKey: string }): Promise<unknown> {
  const before = structuredClone(record);
  await store.upsert(record as never);
  return before;
}

/** Every write to this store's directory fails until the test ends. */
async function refuseWrites(t: TestContext, dirName: string): Promise<void> {
  const dir = path.join(dataDir, dirName);
  await fs.mkdir(dir, { recursive: true });
  await fs.chmod(dir, 0o500);
  t.after(() => fs.chmod(dir, 0o700));
}

describe("a history edit whose save fails", { skip }, () => {
  it("setItemCounted leaves the timeline as it was", async (t) => {
    const before = await seed(serviceTimelineStore, timeline("fs-counted"));
    await refuseWrites(t, "service-timeline");
    await assert.rejects(setItemCounted("fs-counted", "a", false), /EACCES/);
    assert.deepEqual(await serviceTimelineStore.get("fs-counted"), before);
  });

  it("setItemTimes leaves the timeline as it was", async (t) => {
    const before = await seed(serviceTimelineStore, timeline("fs-times"));
    await refuseWrites(t, "service-timeline");
    await assert.rejects(setItemTimes("fs-times", "b", 2, { startedAt: iso(6) }), /EACCES/);
    assert.deepEqual(await serviceTimelineStore.get("fs-times"), before);
  });

  it("recalcAttendance leaves the attendance as it was", async (t) => {
    const before = await seed(attendanceStore, attendance("fs-recalc"));
    await refuseWrites(t, "attendance-history");
    await assert.rejects(recalcAttendance("fs-recalc"), /EACCES/);
    assert.deepEqual(await attendanceStore.get("fs-recalc"), before);
  });

  it("editServiceWindow leaves every record as it was", async (t) => {
    const tl = await seed(serviceTimelineStore, timeline("fs-window"));
    const att = await seed(attendanceStore, attendance("fs-window"));
    await refuseWrites(t, "service-timeline");
    await assert.rejects(editServiceWindow("fs-window", { startedAt: iso(-10) }), /EACCES/);
    assert.deepEqual(await serviceTimelineStore.get("fs-window"), tl);
    assert.deepEqual(await attendanceStore.get("fs-window"), att);
  });

  it("rebuildServiceRecords leaves the attendance as it was", async (t) => {
    const before = await seed(attendanceStore, attendance("fs-rebuild"));
    await refuseWrites(t, "attendance-history");
    const warned = captureConsole(t, "warn");
    await assert.rejects(rebuildServiceRecords("fs-rebuild"), { name: "RebuildFailedError" });
    assert.match(warned.join("\n"), /could not write the attendance record: .*EACCES/);
    assert.deepEqual(await attendanceStore.get("fs-rebuild"), before);
  });

  // The merge unions the source's items into the target's and renumbers them,
  // so the source is checked as well as the target.
  for (const [leg, dirName] of [
    ["timeline", "service-timeline"],
    ["attendance", "attendance-history"],
    ["spl", "spl-history"],
  ] as const) {
    it(`mergeServiceRecords leaves both ${leg} records as they were`, async (t) => {
      const src = `fs-merge-${leg}-src`;
      const tgt = `fs-merge-${leg}-tgt`;
      const store = STORES[leg];
      const srcBefore = await seed(store, MAKE[leg](src));
      const tgtBefore = await seed(store, MAKE[leg](tgt));
      await refuseWrites(t, dirName);
      await assert.rejects(mergeServiceRecords(src, tgt), (err: Error) => {
        assert.match(err.message, new RegExp(`stopped at the ${leg} record, which may be part-written: nothing had merged yet`));
        assert.match(err.message, /not allowed to use its data folder/, "the reply's own sentence for EACCES");
        assert.match(String(err.cause), /EACCES/);
        return true;
      });
      assert.deepEqual(await store.get(tgt), tgtBefore, "target");
      assert.deepEqual(await store.get(src), srcBefore, "source");
    });
  }

  // reconcileOpenRecords closes records a previous run left open, at boot.
  // Each leg fails on its own; a later test's run closes what an earlier one
  // could not, as the next boot would.
  for (const [leg, dirName] of [
    ["attendance", "attendance-history"],
    ["spl", "spl-history"],
    ["timeline", "service-timeline"],
  ] as const) {
    it(`reconcileOpenRecords leaves an open ${leg} record open`, async (t) => {
      const key = `fs-open-${leg}`;
      const store = STORES[leg];
      const before = await seed(store, MAKE[leg](key, true));
      await refuseWrites(t, dirName);
      await assert.rejects(reconcileOpenRecords(), /EACCES/);
      assert.deepEqual(await store.get(key), before);
    });
  }
});

describe("a history edit whose save lands", () => {
  // Each edit reads its own copy, so two arriving together (two checkboxes
  // clicked in quick succession) must not both read the record before either
  // has saved: the second would save over the first.
  it("does not lose another edit made at the same time", async () => {
    await seed(serviceTimelineStore, timeline("fs-both"));
    await Promise.all([setItemCounted("fs-both", "a", false), setItemCounted("fs-both", "b", false)]);
    const after = await serviceTimelineStore.get("fs-both");
    assert.deepEqual(after?.items.map((i) => i.counted), [false, false]);
  });

  it("does not lose an edit made while a merge into the same record runs", async () => {
    await seed(serviceTimelineStore, timeline("fs-merge-q-tgt"));
    const src = timeline("fs-merge-q-src");
    src.items = [{ ...src.items[1]!, itemId: "c", title: "Close", sequence: 1, startedAt: iso(40), endedAt: iso(45) }];
    await seed(serviceTimelineStore, src);
    await Promise.all([setItemCounted("fs-merge-q-tgt", "a", false), mergeServiceRecords("fs-merge-q-src", "fs-merge-q-tgt")]);
    const after = await serviceTimelineStore.get("fs-merge-q-tgt");
    assert.deepEqual(after?.items.map((i) => [i.itemId, i.counted ?? null]), [["a", false], ["b", null], ["c", null]]);
  });

  it("deletes a record for good while an edit to it is saving", async () => {
    await seed(serviceTimelineStore, timeline("fs-del"));
    const [, del] = await Promise.all([setItemCounted("fs-del", "a", false), deleteServiceRecords("fs-del")]);
    assert.equal(del.deleted, true);
    serviceTimelineStore.invalidate(); // from disk: the edit's save must not have written it back
    assert.equal(await serviceTimelineStore.get("fs-del"), null);
  });

  it("reads back edited", async () => {
    await seed(serviceTimelineStore, timeline("fs-ok"));
    await setItemCounted("fs-ok", "a", false);
    const after = await serviceTimelineStore.get("fs-ok");
    assert.equal(after?.items[0]?.counted, false);
    assert.equal(after?.items[0]?.countedByOperator, true);
    // And from disk, not only from the cache.
    serviceTimelineStore.invalidate();
    assert.equal((await serviceTimelineStore.get("fs-ok"))?.items[0]?.counted, false);
  });
});
