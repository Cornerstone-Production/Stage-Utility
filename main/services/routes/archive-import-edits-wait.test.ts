// A History change sent while an archive import runs waits its turn and applies
// to what the import left; a second import is refused at once. Driven through the
// real routes, with the import held at a file write by wrapping fs. What refuses
// a change that waits is in history-turns.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { attendanceRecord, splRecord, older, timelineItem, timelineRecord } from "../fixtures/history-records.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { recordConsole } from "../fixtures/console-record.js";

tempDataDir("archive-import-edits-wait-", { home: true });

const { historyRoutes } = await import("./history-routes.js");
const { archiveRoutes } = await import("./archive-routes.js");
const { callRoute } = await import("./route-harness.js");
const { IMPORT_RUNNING } = await import("../history-edit.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { baptismStore } = await import("../baptism-store.js");
const { sampleArchive } = await import("../archive/sample-archive.js");
const { serviceDirPath } = await import("../archive/archive-paths.js");
const { buildArchive } = await import("../archive/archive-bundle.js");

const DATE = "2026-11-01";
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const timedOut = Symbol("timed out");

function spl(serviceKey: string, planTitle: string) {
  return older(splRecord({
    serviceKey, serviceTypeId: "st1", serviceTypeName: "Sunday", planId: "p1", planTitle, seriesTitle: null,
    serviceDate: DATE, serviceTimeId: "t1", serviceTimeStartsAt: null, meterId: null, metricKey: null,
    startedAt: `${DATE}T09:00:00.000Z`, endedAt: `${DATE}T10:00:00.000Z`, items: [],
  })) as never;
}
function att(serviceKey: string, startMin: number) {
  const t = (m: number) => new Date(Date.parse(`${DATE}T14:00:00.000Z`) + m * 60_000).toISOString();
  return older(attendanceRecord({
    serviceKey, serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "Sunday", seriesTitle: null,
    serviceDate: DATE, serviceTimeId: serviceKey, serviceTimeStartsAt: t(0), startedAt: t(startMin), serviceStartedAt: t(startMin),
    endedAt: t(startMin + 2), samples: [0, 1].map((i) => ({ t: t(startMin + i), attendance: 10 * i, occupancy: 10 * i })),
    attendanceBaseline: 0, totalAttendance: 10, peakAttendance: 10, peakOccupancy: 10, minOccupancy: 0, lastAttendance: 10, lastOccupancy: 10,
  })) as never;
}

test("History changes sent while an import runs wait for it and apply in order to what it left; a second import is refused", { timeout: 20_000 }, async (t) => {
  recordConsole(t);
  const K = "st1:pI:t1";
  const at = (min: number) => `${DATE}T09:${String(min).padStart(2, "0")}:00.000Z`;
  const timeline = (planTitle: string) =>
    timelineRecord({
      serviceKey: K, serviceDate: DATE, planTitle, startedAt: at(0), endedAt: at(50),
      items: [timelineItem({ itemId: "i1", sequence: 0, startedAt: at(0), endedAt: at(10) })],
    });
  await serviceTimelineStore.upsert(timeline("Archived"));
  await splHistoryStore.upsert(spl(K, "Plan"));
  sampleArchive.recordSpl({ serviceKey: K, serviceDate: DATE }, "i1", "Song", { dbA: 70 });
  await sampleArchive.flush();
  const zip = await buildArchive();
  await splHistoryStore.upsert(spl(K, "Plan (edited)"));
  await serviceTimelineStore.upsert(timeline("Here"));
  const A = "st1:pI:a", T = "st1:pI:b";
  await attendanceStore.upsert(att(T, 0));
  await attendanceStore.upsert(att(A, 10));

  // Hold the import at its write into K's folder.
  const dir = serviceDirPath(K, DATE);
  const realRename = fsp.rename;
  let arrive!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  let go!: () => void;
  const going = new Promise<void>((resolve) => (go = resolve));
  let fired = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!fired && String(to).startsWith(dir + path.sep)) {
      fired = true;
      arrive();
      await going;
    }
    return (realRename as any)(from, to);
  };
  syncBuiltinESMExports();
  t.after(() => {
    go();
    (fsp as any).rename = realRename;
    syncBuiltinESMExports();
  });
  const importing = callRoute(archiveRoutes, "/api/archive/import", { method: "POST", raw: zip, headers: { "x-archive-mode": "replace" } });
  assert.equal(await Promise.race([arrived.then(() => null), importing.then(() => "the import never reached the folder")]), null);

  const answered: string[] = [];
  const change = (name: string, url: string, body: object) =>
    callRoute(historyRoutes, url, { method: "POST", body })
      .then((res) => res.status ?? 200, (err: { code?: string }) => err.code)
      .then((answer) => (answered.push(name), answer));
  // Run beside the import it would plan from the sessions before the import's
  // landed and apply after, by id. It reads them only in its turn.
  const read = t.mock.method(baptismStore, "listSessions");
  const readBefore = read.mock.callCount();
  const changes = [
    change("first", "/api/history/item-times", { serviceKey: K, itemId: "i1", sequence: 0, startedAt: at(1), endedAt: null }),
    change("second", "/api/history/item-times", { serviceKey: K, itemId: "i1", sequence: 0, startedAt: at(2), endedAt: null }),
    change("merge", "/api/history/merge", { sourceKey: A, targetKey: T }),
    change("baptism rebuild", "/api/baptism/rebuild", { serviceKey: K }),
  ];

  const second = await Promise.race([
    callRoute(archiveRoutes, "/api/archive/import", { method: "POST", raw: zip, headers: { "x-archive-mode": "merge" } }),
    wait(1_000).then(() => timedOut),
  ]);
  assert.notEqual(second, timedOut, "a second import waited behind the first");
  assert.equal((second as { status: number }).status, 409);
  assert.deepEqual((second as { json: unknown }).json, { error: IMPORT_RUNNING });

  await wait(50);
  assert.deepEqual(answered, [], "a change was answered while the import ran");
  assert.equal(read.mock.callCount(), readBefore, "the baptism rebuild planned while the import ran");

  go();
  const done = await importing;
  assert.equal(done.status, 200, done.body);
  const replies = await Promise.all(changes);
  assert.deepEqual(answered, ["first", "second", "merge", "baptism rebuild"]);
  // There are no raw baptism rows: the rebuild ran and said so.
  assert.deepEqual(replies, [200, 200, 200, "no-raw-rows"]);
  const left = await serviceTimelineStore.get(K);
  assert.equal(left?.planTitle, "Archived", "the changes wrote over what the import left");
  assert.deepEqual(left?.itemTimeEdits?.map((e) => e.startedAt), [at(2)]);
  assert.equal(await attendanceStore.get(A), null);
});

// The flag is cleared in a `finally`. Cleared after the import's return
// instead, every import that ends normally still clears it, and one that throws
// (a refused or corrupt archive) left every History edit and import refused
// until the server restarted.
test("an import that is refused leaves History edits and imports accepted", async (t) => {
  recordConsole(t);
  const refused = await callRoute(archiveRoutes, "/api/archive/import", {
    method: "POST",
    raw: new TextEncoder().encode("this is not a zip"),
    headers: { "x-archive-mode": "merge" },
  });
  assert.ok((refused.status ?? 0) >= 400, `a corrupt archive was not refused: ${refused.status} ${refused.body}`);

  const A = "st1:pR:a", T = "st1:pR:b";
  await attendanceStore.upsert(att(T, 0));
  await attendanceStore.upsert(att(A, 10));
  const merge = await callRoute(historyRoutes, "/api/history/merge", { method: "POST", body: { sourceKey: A, targetKey: T } });
  assert.equal(merge.status, 200, merge.body);
  const again = await callRoute(archiveRoutes, "/api/archive/import", { method: "POST", raw: await buildArchive(), headers: { "x-archive-mode": "merge" } });
  assert.equal(again.status, 200, again.body);
});
