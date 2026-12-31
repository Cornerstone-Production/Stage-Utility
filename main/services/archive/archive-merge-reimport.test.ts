// Archives and History merges meeting. An import into a service this server recorded
// must not add rows it already holds, whatever a History merge did to them since; a
// merged service, or one exported half-merged, arrives elsewhere with every row once; and
// a service this server merged away is left out, and said.
import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { recordConsole } from "../fixtures/console-record.js";
import { splRecord } from "../fixtures/history-records.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dataDir = tempDataDir("probe-1364-");
const { buildArchive, importArchive, inspectArchive } = await import("./archive-bundle.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { sampleArchive } = await import("./sample-archive.js");
const { parseRows } = await import("../csv.js");
const { readArchiveRows } = await import("./archive-rows.js");
const M = await import("../fixtures/merge-pair.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { baptismStore } = await import("../baptism-store.js");
const { baptismSession } = await import("../fixtures/history-records.js");
const { deleteServiceRecords } = await import("../history-edit.js");
const { setMark, markOf } = await import("./merge-marks.js");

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

/** Import in this mode: what the import and the look before it say was left out, and the log's lines for it. */
async function leftOutBy(zip: Uint8Array, mode: "skip" | "merge" | "replace", said: ReturnType<typeof recordConsole>) {
  const shown = (l: { serviceKey: string; reason: string; into?: unknown; notHere?: unknown }) => ({ key: l.serviceKey, reason: l.reason, into: l.into, notHere: l.notHere });
  const plan = (await inspectArchive(zip)).openServices.filter((o) => o.inEveryMode || (o.reason === "merged" ? mode !== "replace" : mode !== "skip"));
  said.lines.length = 0;
  const done = await importArchive(zip, { mode });
  const byKey = (x: { key: string }, y: { key: string }) => (x.key < y.key ? -1 : 1);
  const leftOut = done.leftOut.map(shown).sort(byKey);
  assert.deepEqual(plan.map(shown).sort(byKey), leftOut, "what the panel says before the import is not what it did");
  return { done, leftOut, lines: said.matching("[archive] import: left out") };
}

for (const mode of ["skip", "merge"] as const) {
  test(`${mode}: a service merged away here is left out, its target is not added to, and the archive's readings that are not here are counted`, async (t) => {
    const said = recordConsole(t);
    const [a, into] = [`${mode}-a`, `${mode}-t`];
    await M.recorded(into, 0, { title: "Morning" });
    await M.recorded(a, 20, { title: "Fragment" });
    const sound = path.join(M.dirOf(a), "spl.csv");
    const own = await fs.readFile(sound, "utf8");
    // The archive's copy holds three readings that are gone from here before the merge.
    await fs.appendFile(sound, [31, 32, 33].map((min) => `${M.at(min)},i,x,9\n`).join(""));
    const zip = await buildArchive();
    await fs.writeFile(sound, own);
    assert.equal((await M.merge(a, into)).status, 200);
    const [rows, marks] = [await M.rowsIn(into), await M.marksOnDisk()];
    for (let run = 0; run < 2; run++) {
      const { done, leftOut, lines } = await leftOutBy(zip, mode, said);
      assert.deepEqual(leftOut, [{ key: a, reason: "merged", into: { serviceKey: into, label: "Morning" }, notHere: 3 }]);
      assert.deepEqual(lines, [`[archive] import: left out ${a} (2026-09-20): it was merged into ${into} on this machine. The archive holds 3 reading(s) of it that are not here.`]);
      assert.deepEqual([done.added, done.rawFilesFailed], [[], []]);
      assert.deepEqual([await M.recordsOf(a), await M.filesIn(a), await M.rowsIn(into), await M.marksOnDisk()], [[], {}, rows, marks], `import ${run + 1}`);
    }
  });
}

test("replace, with the target not in the archive or already as it says: the service merged away stays out", async (t) => {
  const said = recordConsole(t);
  await M.recorded("oa", 20);
  const alone = await buildArchive();
  await M.recorded("ot", 0);
  assert.equal((await M.merge("oa", "ot")).status, 200);
  const files = await M.filesIn("ot");
  assert.deepEqual((await leftOutBy(alone, "replace", said)).leftOut, [{ key: "oa", reason: "merged", into: { serviceKey: "ot", label: "Sunday" }, notHere: 0 }]);
  assert.deepEqual([await M.filesIn("ot", "oa"), await M.recordsOf("oa")], [files, []]);
});

test("a chain of merges is followed to the recording there now, and a service recorded again under its key is ordinary", async (t) => {
  const said = recordConsole(t);
  await M.recorded("ct2", 0, { title: "Kept" });
  await M.recorded("ct", 20);
  await M.recorded("ca", 40);
  const zip = await buildArchive();
  assert.equal((await M.merge("ca", "ct")).status, 200);
  assert.equal((await M.merge("ct", "ct2")).status, 200);
  const rows = await M.rowsIn("ct2");
  const into = { serviceKey: "ct2", label: "Kept" };
  assert.deepEqual((await leftOutBy(zip, "merge", said)).leftOut, [{ key: "ca", reason: "merged", into, notHere: 0 }, { key: "ct", reason: "merged", into, notHere: 0 }]);
  assert.deepEqual([await M.rowsIn("ct2"), await M.filesIn("ct", "ca")], [rows, {}]);

  await M.recorded("ca", 90);
  const again = await M.filesIn("ca");
  const { done, leftOut } = await leftOutBy(zip, "skip", said);
  assert.deepEqual([leftOut.map((l) => l.key), done.skipped.includes("ca")], [["ct"], true]);
  assert.deepEqual(await M.filesIn("ca"), again);
});

test("a mark that leads to no record, or round in a loop, leaves nothing out", async (t) => {
  const said = recordConsole(t);
  await M.recorded("nt", 0);
  await M.recorded("na", 20);
  await M.recorded("nl", 40);
  const zip = await buildArchive();
  assert.equal((await M.merge("na", "nt")).status, 200);
  await deleteServiceRecords("nt");
  await forget("nl");
  await setMark("nl", () => markOf(M.ctx("nl2"), M.ctx("nl"), "finished"));
  await setMark("nl", () => markOf(M.ctx("nl"), M.ctx("nl2"), "finished"));
  const { done, leftOut } = await leftOutBy(zip, "skip", said);
  assert.deepEqual(leftOut, []);
  assert.deepEqual(["na", "nl", "nt"].filter((k) => done.added.includes(k)), ["na", "nl", "nt"]);
});

test("how many readings are not here is not guessed: the target is part-way through a merge of its own, or does not read", async (t) => {
  const said = recordConsole(t);
  await M.recorded("ut2", 0);
  await M.recorded("ut", 20);
  await M.recorded("ua", 40);
  const zip = await buildArchive();
  assert.equal((await M.merge("ua", "ut")).status, 200);
  const unread = async () => {
    const { leftOut, lines } = await leftOutBy(zip, "skip", said);
    assert.deepEqual(leftOut.find((l) => l.key === "ua"), { key: "ua", reason: "merged", into: { serviceKey: "ut", label: "Sunday" }, notHere: null });
    assert.ok(lines.includes("[archive] import: left out ua (2026-09-20): it was merged into ut on this machine. Whether the archive holds readings of it that are not here is not known."), lines.join("\n"));
  };
  await M.onFsCall(["readFile"], ["ut"], async () => Promise.reject(M.errno("EIO")), unread);
  assert.equal(said.matching("[archive] import: could not compare the archive's ua with ut: spl.csv in archive folder 2026-09-20_ut").length, 1, said.text().join("\n"));
  const stop = await M.onFsCall(["rename"], ["ut", "ut2"], async (call) => (call.text.startsWith("rename ut/attendance.csv") ? Promise.reject(M.errno("EIO")) : call.act()), () => M.merge("ut", "ut2"));
  assert.equal(stop.status, 500, "setup: the merge was to stop");
  await unread();
});

test("a merged-away service's baptism sessions are left out with it, and counted", async (t) => {
  const said = recordConsole(t);
  await M.recorded("bt", 0);
  await M.recorded("ba", 20);
  await baptismStore.addSessions([baptismSession({ id: "b-moved", serviceKey: "ba" }), baptismSession({ id: "b-gone", serviceKey: "ba" })]);
  const zip = await buildArchive();
  await baptismStore.deleteSession("b-gone");
  assert.equal((await M.merge("ba", "bt")).status, 200);
  const { done } = await leftOutBy(zip, "merge", said);
  assert.deepEqual([done.leftOut.find((l) => l.serviceKey === "ba")?.newBaptismSessions, done.baptismSessionsAdded], [1, 0]);
  assert.deepEqual((await baptismStore.listSessions()).map((s) => [s.id, s.serviceKey]), [["b-moved", "bt"]]);
});
