// Archives and History merges meeting. An import into a service this server recorded
// must not add rows it already holds, whatever a History merge did to them since; and a
// merged service, or one exported half-merged, arrives elsewhere with every row once.
//
// What an import does with a service this server merged AWAY is not here: it comes back.
import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { recordConsole } from "../fixtures/console-record.js";
import { splRecord } from "../fixtures/history-records.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dataDir = tempDataDir("probe-1364-");
const { buildArchive, importArchive } = await import("./archive-bundle.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { sampleArchive } = await import("./sample-archive.js");
const { parseRows } = await import("../csv.js");
const { readArchiveRows } = await import("./archive-rows.js");
const M = await import("../fixtures/merge-pair.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");

const record = (serviceKey: string, serviceDate: string, planTitle = "Plan") =>
  splRecord({ serviceKey, serviceDate, planTitle, startedAt: `${serviceDate}T09:00:00.000Z`, endedAt: `${serviceDate}T10:15:00.000Z`, items: [] });
async function writeRaw(dir: string, body: string) {
  const full = path.join(dataDir, "archive", dir);
  await fs.mkdir(full, { recursive: true });
  await fs.writeFile(path.join(full, "spl.csv"), body);
  return full;
}

test("re-importing this server's own archive three times adds no rows (a real duplicate stays two)", async () => {
  await splHistoryStore.upsert(record("st1:pA:t1", "2026-10-01"));
  const body = "at,itemId,item,db\r\n2026-10-01T09:00:00.000Z,i1,\"Song\",80\n2026-10-01T09:00:00.000Z,i1,Song,80\n2026-10-01T09:00:01.000Z,i1,\"A, b\",81.5\n";
  const dir = await writeRaw("2026-10-01_st1-pA-t1", body);
  const zip = await buildArchive();
  await splHistoryStore.upsert(record("st1:pA:t1", "2026-10-01", "Edited"));
  for (let i = 0; i < 3; i++) await importArchive(zip, { mode: "merge" });
  const rows = parseRows(await fs.readFile(path.join(dir, "spl.csv"), "utf8"));
  assert.equal(rows.length - 1, 3);
});

test("after a History merge, re-importing the archive from before it adds no rows", async () => {
  const T = "st1:pT:t1", S = "st1:pS:t1", d = "2026-10-02";
  await splHistoryStore.upsert(record(T, d));
  await splHistoryStore.upsert(record(S, d));
  // An older build glued a row onto a torn line: 6 cells under a 4-column header.
  const tBody = "at,itemId,item,db\n2026-10-02T09:00:00.000Z,i1,Song,80\n2026-10-02T09:00:01.000Z,i1,So2026-10-02T09:00:02.000Z,i1,Song,81\n2026-10-02T09:00:03.000Z,i1,Song,82\n";
  const tDir = await writeRaw(`${d}_st1-pT-t1`, tBody);
  await writeRaw(`${d}_st1-pS-t1`, "at,itemId,item,db\n2026-10-02T09:30:00.000Z,i2,Talk,70\n");
  const zip = await buildArchive();
  await sampleArchive.mergeInto({ serviceKey: S, serviceDate: d }, { serviceKey: T, serviceDate: d });
  await splHistoryStore.delete(S);
  await splHistoryStore.upsert(record(T, d, "Merged"));
  const before = (await readArchiveRows(tDir, "spl"))!.length;
  const res = await importArchive(zip, { mode: "merge" });
  assert.ok(res, "the import answered");
  const after = (await readArchiveRows(tDir, "spl"))!.length;
  assert.equal(after, before, "re-importing the archive from before the merge added rows to the merged service");
  assert.equal(after, 4);
});

/** This machine as one that never had these services. */
async function forget(...keys: string[]) {
  for (const key of keys) {
    for (const store of [attendanceStore, splHistoryStore, serviceTimelineStore]) await store.delete(key);
    await fs.rm(M.dirOf(key), { recursive: true, force: true });
  }
}

// Two servers recorded T, and one of them merged A into it. A merged-in file numbered as
// a recorder numbers its own would meet the other server's file of that name, with other
// columns, and the archive was refused whole.
test("a merged service imported where another server recorded it too, with a second file of its own: every row of both once", async (t) => {
  recordConsole(t);
  await M.recorded("2t", 0);
  await M.recorded("2a", 20);
  await fs.rm(path.join(M.dirOf("2t"), "spl.2.csv")); // this server's T never rolled
  assert.equal((await M.merge("2a", "2t")).status, 200);
  const merged = await M.rowsIn("2t");
  const zip = await buildArchive();
  await forget("2t");
  await M.recorded("2t", 60, { title: "The other server", raw: { "spl.csv": `at,itemId,item,dbA\n${M.at(61)},o,x,1\n`, "spl.2.csv": `at,dbQ\n${M.at(62)},2\n` } });
  const own = await M.rowsIn("2t");
  for (let run = 0; run < 2; run++) {
    const done = await importArchive(zip, { mode: "merge" });
    assert.deepEqual(done.rawFilesFailed, []);
    assert.deepEqual(await M.rowsIn("2t"), [...merged, ...own].sort(), `import ${run + 1}`);
  }
});

test("an export taken with a merge part-way, on a machine that has neither: both arrive, each row once, and they merge there", async (t) => {
  recordConsole(t);
  await M.recorded("ht", 0);
  await M.recorded("ha", 20);
  const want = await M.rowsIn("ha", "ht");
  const stop = await M.onFsCall(["rename"], ["ha", "ht"], async (call) => {
    if (call.text.startsWith("rename ha/attendance.csv")) throw M.errno("EIO");
    return call.act();
  }, () => M.merge("ha", "ht"));
  assert.equal(stop.status, 500, "setup: the merge was to stop");
  const zip = await buildArchive();
  await forget("ha", "ht");
  for (let run = 0; run < 2; run++) {
    const done = await importArchive(zip, { mode: "merge" });
    assert.deepEqual(done.leftOut, []);
    assert.deepEqual(await M.rowsIn("ha", "ht"), want, `import ${run + 1}`);
  }
  assert.equal((await M.merge("ha", "ht")).status, 200);
  assert.deepEqual(await M.rowsIn("ht"), want);
});
