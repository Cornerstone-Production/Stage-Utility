// An archive can carry a service that holds sound-level readings and nothing
// else. History lists a service by its timeline or its attendance record (an
// SPL record only adds a peak to a row that exists), so the import keeps the
// readings and says that the service will not appear there.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { captureConsole } from "../fixtures/capture-console.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-spl-only-");

const { buildArchive, importArchive } = await import("./archive-bundle.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");

const DATE = "2026-11-01";
const at = (hm: string) => `${DATE}T${hm}:00.000Z`;
const stores = [serviceTimelineStore, attendanceStore, splHistoryStore];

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
    endedAt: at("10:00"),
  };
}

const spl = (key: string) => ({ ...base(key), meterId: null, metricKey: null, items: [] });
const timeline = (key: string) => ({ ...base(key), items: [] });
const attendance = (key: string) => ({
  ...base(key),
  serviceStartedAt: at("09:00"),
  samples: [{ t: at("09:05"), attendance: 10, occupancy: 9 }],
  attendanceBaseline: 0,
  totalAttendance: 10,
  peakAttendance: 10,
  peakOccupancy: 9,
  minOccupancy: 9,
  lastAttendance: 10,
  lastOccupancy: 9,
});

/** An archive of these services, with this box holding none of them afterwards. */
async function archiveOf(services: { key: string; also?: ("timeline" | "attendance")[] }[]): Promise<Uint8Array> {
  for (const { key, also = [] } of services) {
    await splHistoryStore.upsert(spl(key) as never);
    if (also.includes("timeline")) await serviceTimelineStore.upsert(timeline(key) as never);
    if (also.includes("attendance")) await attendanceStore.upsert(attendance(key) as never);
  }
  const zip = await buildArchive();
  for (const { key } of services) for (const store of stores) await store.delete(key);
  return zip;
}

test("an archive of sound-level-only services reports each one", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const res = await importArchive(await archiveOf([{ key: "st1:p1:a" }, { key: "st1:p1:b" }]));
  assert.deepEqual([...res.added].sort(), ["st1:p1:a", "st1:p1:b"]);
  assert.deepEqual([...res.splOnlyServices].sort(), ["st1:p1:a", "st1:p1:b"]);
  assert.ok(lines.some((l) => l.startsWith("[archive] import: 2 service(s) hold sound-level readings only")), lines.join("\n"));
  // The readings themselves are kept.
  assert.ok(await splHistoryStore.get("st1:p1:a"));
});

test("an archive whose services all have a timeline or attendance reports nothing", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const res = await importArchive(
    await archiveOf([
      { key: "st1:p1:c", also: ["timeline"] },
      { key: "st1:p1:d", also: ["attendance"] },
    ]),
  );
  assert.equal(res.added.length, 2);
  assert.deepEqual(res.splOnlyServices, []);
  assert.ok(!lines.some((l) => l.includes("sound-level readings only")), lines.join("\n"));
});

test("a mixed archive reports only the sound-level-only services", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const res = await importArchive(
    await archiveOf([{ key: "st1:p1:e" }, { key: "st1:p1:f", also: ["timeline"] }, { key: "st1:p1:g" }]),
  );
  assert.deepEqual([...res.splOnlyServices].sort(), ["st1:p1:e", "st1:p1:g"]);
});

test("a service this box already lists in History is not reported after a merge", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:h";
  const zip = await archiveOf([{ key }]);
  // This box holds a timeline of it, the archive only readings.
  await serviceTimelineStore.upsert(timeline(key) as never);
  t.after(async () => { for (const store of stores) await store.delete(key); });
  const res = await importArchive(zip, { mode: "merge" });
  assert.deepEqual(res.merged, [key]);
  assert.deepEqual(res.splOnlyServices, []);
});
