// A record exported while its service was still recording arrives open. The
// boot reconcile closes open records only at startup, so an import used to
// leave one open, and History read it as live until the server next restarted.
// The import closes it by the same rule, at its last witness, unless a
// recorder on this box is writing that service.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { captureConsole } from "../fixtures/capture-console.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-open-records-");

const { buildArchive, importArchive } = await import("./archive-bundle.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { serviceTimelineRecorder } = await import("../service-timeline-recorder.js");

const DATE = "2026-11-01";
const at = (hm: string) => `${DATE}T${hm}:00.000Z`;

function base(key: string) {
  return {
    serviceKey: key,
    serviceTypeId: "st1",
    planId: "p1",
    planTitle: "Plan",
    seriesTitle: null,
    serviceDate: DATE,
    serviceTimeId: key.split(":")[2]!,
    serviceTimeStartsAt: null,
    startedAt: at("09:00"),
    endedAt: null,
  };
}

function timeline(key: string) {
  return {
    ...base(key),
    items: [
      { itemId: "i1", title: "Welcome", sequence: 0, plannedLengthSec: 600, startedAt: at("09:00"), endedAt: at("09:10"), actualDurationSec: 600 },
      { itemId: "i2", title: "Message", sequence: 1, plannedLengthSec: 1800, startedAt: at("09:10"), endedAt: null, actualDurationSec: null },
    ],
  };
}

function attendance(key: string) {
  return {
    ...base(key),
    serviceStartedAt: at("09:00"),
    samples: [
      { t: at("09:05"), attendance: 10, occupancy: 9 },
      { t: at("09:42"), attendance: 30, occupancy: 28 },
    ],
    attendanceBaseline: 0,
    totalAttendance: 30,
    peakAttendance: 30,
    peakOccupancy: 28,
    minOccupancy: 9,
    lastAttendance: 30,
    lastOccupancy: 28,
  };
}

function spl(key: string) {
  return { ...base(key), meterId: null, metricKey: null, items: [{ itemId: "i2", title: "Message", sequence: 1, startedAt: at("09:10"), endedAt: null }] };
}

/** An archive taken while `key` was still recording, with this box not holding it. */
async function archiveOfOpen(key: string): Promise<Uint8Array> {
  await serviceTimelineStore.upsert(timeline(key) as never);
  await attendanceStore.upsert(attendance(key) as never);
  await splHistoryStore.upsert(spl(key) as never);
  const zip = await buildArchive();
  for (const store of [serviceTimelineStore, attendanceStore, splHistoryStore]) await store.delete(key);
  return zip;
}

test("an imported open record is closed at its last witness, not left live", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:open";
  const res = await importArchive(await archiveOfOpen(key));

  assert.deepEqual(res.added, [key]);
  // 09:42 is the last in-service people count: later than any stamp the
  // records hold, and long before "now".
  for (const store of [serviceTimelineStore, attendanceStore, splHistoryStore]) {
    assert.equal((await store.get(key))!.endedAt, at("09:42"));
  }
  assert.deepEqual(res.openRecordsClosed, [key]);
  assert.equal(res.openCloseFailed, null);
  const message = (await serviceTimelineStore.get(key))!.items[1]!;
  assert.equal(message.endedAt, at("09:42"));
  assert.equal(message.actualDurationSec, 32 * 60);
  // Attendance's own last sample is that count, so it ends at its own stamp.
  for (const [store, why] of [["attendance", "the latest stamp it holds"], ["spl", "the last in-service people count"], ["timeline", "the last in-service people count"]]) {
    const said = `[history] import: closed the open ${store} record of ${key} at ${at("09:42")}, ${why}`;
    assert.ok(lines.includes(said), lines.join("\n"));
  }
});

// A recorder here writing that service has its import left out whole
// (archive-import-open.test.ts), so the close never sees it.
test("an open record a recorder here is writing, with no tick lately, is left out rather than closed", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:live";
  const zip = await archiveOfOpen(key);
  // The timeline recorder with that service's record open, and no tick for
  // longer than the gap that ends "live": it still saves that record when it
  // closes, so a close here would be written over.
  const rec = serviceTimelineRecorder as unknown as { current: unknown; currentKey: string | null; lastLiveAt: number };
  rec.current = timeline(key);
  rec.currentKey = key;
  rec.lastLiveAt = 0;
  t.after(() => {
    rec.current = null;
    rec.currentKey = null;
  });

  const res = await importArchive(zip);
  assert.deepEqual(res.added, []);
  assert.deepEqual(res.leftOut.map((s) => `${s.serviceKey} ${s.reason}`), [`${key} recording`]);
  assert.deepEqual(res.openRecordsClosed, []);
  for (const store of [serviceTimelineStore, attendanceStore, splHistoryStore]) {
    assert.equal(await store.get(key), null);
  }
});

test("a close whose save fails is returned, and the others still close", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:disk";
  const zip = await archiveOfOpen(key);
  // The import writes the record open; only the close's save is refused.
  const upsert = splHistoryStore.upsert.bind(splHistoryStore);
  t.mock.method(splHistoryStore, "upsert", async (r: { endedAt: string | null }) => {
    if (r.endedAt != null) throw new Error("no space left on device");
    return upsert(r as never);
  });

  const res = await importArchive(zip);
  assert.equal((await serviceTimelineStore.get(key))!.endedAt, at("09:42"), "the timeline after it still closed");
  assert.equal((await attendanceStore.get(key))!.endedAt, at("09:42"));
  assert.equal((await splHistoryStore.get(key))!.endedAt, null);
  assert.deepEqual(res.openRecordsClosed, [key]);
  assert.match(res.openCloseFailed ?? "", /could not save 1 closed record\(s\): no space left on device/);
  assert.ok(
    lines.includes(`[history] import: could not close the open spl record of ${key}, so the next start closes it: no space left on device`),
    lines.join("\n"),
  );
});
