// Archives and History merges meeting. An import into a service this server recorded
// must not add rows it already holds, whatever a History merge did to them since; a
// merged service, or one exported half-merged, arrives elsewhere with every row once; and
// a service this server merged away is left out, and said.
import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { beforeEach, test } from "node:test";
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

// Each test starts with no service: rows are looked for in every one of the date, and
// services that begin at one minute have some rows alike.
beforeEach(async () => forget(...new Set((await Promise.all([attendanceStore, splHistoryStore, serviceTimelineStore].map((store) => store.list()))).flat().map((r) => r.serviceKey))));

const MODES = ["skip", "merge", "replace"] as const;
const file = (key: string, name: string) => path.join(M.dirOf(key), name);
const notWritten = (key: string, name: string, holder: string) => `[archive] import: did not write 2026-09-20_${key}/${name}: every row of it is in ${holder} here already.`;

for (const mode of MODES) {
  test(`${mode}: a service merged on another server, and exported half-merged, where this one still has the two apart: every row once`, async (t) => {
    const said = recordConsole(t);
    const [a, into] = [`w-${mode}-a`, `w-${mode}-t`];
    await M.recorded(into, 0);
    await M.recorded(a, 20);
    const want = await M.rowsIn(a, into);
    // Its sound moved, the rest not: the archive has A without it, and T with it.
    const stop = await M.onFsCall(["rename"], [a, into], async (call) => (call.text.startsWith(`rename ${a}/attendance.csv`) ? Promise.reject(M.errno("EIO")) : call.act()), () => M.merge(a, into));
    assert.equal(stop.status, 500, "setup: the merge was to stop");
    const half = await buildArchive();
    assert.equal((await M.merge(a, into)).status, 200);
    const whole = await buildArchive();
    for (const [what, zip] of [["half", half], ["whole", whole]] as const) {
      await forget(a, into);
      await setMark(a, () => undefined);
      await M.recorded(into, 0, { title: "Here" });
      await M.recorded(a, 20, { title: "Here too" });
      for (let run = 0; run < 2; run++) {
        said.lines.length = 0;
        const done = await importArchive(zip, { mode });
        assert.deepEqual([done.rawFilesFailed, done.leftOut.filter((l) => l.serviceKey === a)], [[], []]);
        assert.deepEqual(await M.rowsIn(a, into), want, `${what}, import ${run + 1}`);
        // Under Keep mine neither service is written, so there is nothing to say.
        const lines = said.matching("did not write").filter((l) => l.includes("/spl."));
        if (run === 0 && what === "whole") assert.deepEqual(lines, mode === "skip" ? [] : [notWritten(into, "spl.101.csv", a), notWritten(into, "spl.102.csv", a)]);
      }
    }
  });
}

test("a second file whose rows this machine has in its first is not brought back, whatever the choice, and is not said to be missing", async (t) => {
  const said = recordConsole(t);
  await M.recorded("ft", 0, { raw: { "spl.csv": `at,itemId,item,dbA\n${M.at(0)},i,x,80\n`, "spl.2.csv": `at,itemId,item,dbA,dbC\n${M.at(1)},i,x,81,60\n` } });
  const zip = await buildArchive();
  // As a merge by v1.31.1 and older left it: one file, its columns widened.
  const folded = `at,itemId,item,dbA,dbC\n${M.at(0)},i,x,80,\n${M.at(1)},i,x,81,60\n`;
  await fs.writeFile(file("ft", "spl.csv"), folded);
  await fs.rm(file("ft", "spl.2.csv"));
  for (const mode of MODES) {
    said.lines.length = 0;
    const before = (await inspectArchive(zip)).identicalMissingFiles;
    const done = await importArchive(zip, { mode });
    assert.deepEqual([before, done.filled.includes("ft"), await M.filesIn("ft")], [0, false, { "ft/spl.csv": folded }], mode);
  }
  // Replaced, its first file is the archive's, without the second's rows: both are written.
  await serviceTimelineStore.upsert({ ...(await serviceTimelineStore.get("ft"))!, planTitle: "Edited" });
  await importArchive(zip, { mode: "replace" });
  assert.deepEqual(await M.rowsIn("ft"), [`spl {"at":"${M.at(0)}","dbA":"80","item":"x","itemId":"i"}`, `spl {"at":"${M.at(1)}","dbA":"81","dbC":"60","item":"x","itemId":"i"}`]);
  assert.deepEqual(Object.keys(await M.filesIn("ft")), ["ft/spl.2.csv", "ft/spl.csv"]);
});

// The only copy of the rows here is in a file the same import replaces, later on.
test("replace: a numbered file is written when the file here that holds its rows is replaced by the same import", async (t) => {
  recordConsole(t);
  await M.recorded("pt", 0);
  await M.recorded("pz", 20);
  assert.equal((await M.merge("pz", "pt")).status, 200);
  // Recorded again under its key since, as other rows.
  await M.recorded("pz", 90, { raw: { "spl.csv": `at,itemId,item,dbA\n${M.at(91)},later,x,1\n` } });
  const [zip, want] = [await buildArchive(), await M.rowsIn("pz", "pt")];
  await forget("pz", "pt");
  await setMark("pz", () => undefined);
  await M.recorded("pt", 0, { title: "Here" });
  await M.recorded("pz", 20, { title: "Here too", raw: { "spl.csv": `at,itemId,item,dbA\n${M.at(20)},pz0,x,80\n${M.at(3)},,x,70\n${M.at(3)},,x,70\n` } });
  await importArchive(zip, { mode: "replace" });
  assert.deepEqual(await M.rowsIn("pz", "pt"), want);
});

test("a numbered file with anything of its own is written: a row, a second copy of one, or a header alone", async (t) => {
  const said = recordConsole(t);
  const [head, row, twin] = ["at,itemId,item,dbA\n", `${M.at(1)},i,x,1\n`, `${M.at(2)},i,x,2\n`];
  await M.recorded("st", 0, { raw: { "spl.csv": `${head}${M.at(0)},i,x,0\n`, "spl.101.csv": head + row + twin, "spl.102.csv": head + row + row, "spl.103.csv": head, "spl.104.csv": head + row } });
  const want = (await M.filesIn("st"));
  const zip = await buildArchive();
  for (const n of [101, 102, 103, 104]) await fs.rm(file("st", `spl.${n}.csv`));
  await M.recorded("sa", 20, { raw: { "spl.csv": head + row } });
  await importArchive(zip, { mode: "skip" });
  delete want["st/spl.104.csv"];
  assert.deepEqual(await M.filesIn("st"), want);
  assert.deepEqual(said.matching("did not write"), [notWritten("st", "spl.104.csv", "sa")]);
});

// Only a merge makes a file by another name: a service's first files, and a new service's, are its own.
test("a first file, and any file of a new service, is written though another service here has its rows", async (t) => {
  const said = recordConsole(t);
  const [head, row] = ["at,itemId,item,dbA\n", `${M.at(1)},i,x,1\n`];
  await M.recorded("qt", 0, { raw: { "spl.csv": head + row } });
  await M.recorded("qn", 0, { raw: { "spl.2.csv": head + row } });
  const [zip, want] = [await buildArchive(), await M.filesIn("qt", "qn")];
  await fs.rm(file("qt", "spl.csv"));
  await forget("qn");
  await M.recorded("qa", 0, { raw: { "spl.csv": head + row } });
  await importArchive(zip, { mode: "skip" });
  assert.deepEqual([await M.filesIn("qt", "qn"), said.matching("did not write")], [want, []]);
});

test("a numbered file that cannot be compared, as another recording's does not read, is not written and is said, and the next import settles it", async (t) => {
  recordConsole(t);
  const text = `at,itemId,item,dbA\n${M.at(1)},i,x,1\n`;
  await M.recorded("yt", 0, { raw: { "spl.101.csv": text } });
  const zip = await buildArchive();
  await fs.rm(file("yt", "spl.101.csv"));
  await M.recorded("ya", 20, { raw: { "spl.csv": text } });
  const done = await M.onFsCall(["readFile"], ["ya"], async () => Promise.reject(M.errno("EIO")), () => importArchive(zip, { mode: "skip" }));
  assert.deepEqual(done.rawFilesFailed.map((f) => [f.file, f.reason]), [["2026-09-20_yt/spl.101.csv", "spl.csv in archive folder 2026-09-20_ya could not be read (EIO)"]]);
  assert.deepEqual(Object.keys(await M.filesIn("yt")), []);
  const next = await importArchive(zip, { mode: "skip" });
  assert.deepEqual([next.rawFilesFailed, Object.keys(await M.filesIn("yt", "ya"))], [[], ["ya/spl.csv"]]);
});

// Two servers merged into one service in another order, so A's rows have another number on each.
for (const columns of ["the same columns", "other columns"]) {
  test(`merge: a file here under its name holds another recording's rows, of ${columns}, and its own rows are here under the next number: every row once`, async (t) => {
    const said = recordConsole(t);
    const sound = (key: string, min: number, col = "dbA") => ({ "spl.csv": `at,itemId,${col}\n${[0, 1, 2, 3].map((i) => `${M.at(min + i)},${key},8${i}\n`).join("")}` });
    await M.recorded("rt", 0, { raw: sound("rt", 0) });
    await M.recorded("ra", 20, { raw: sound("ra", 20) });
    assert.equal((await M.merge("ra", "rt")).status, 200);
    const zip = await buildArchive();
    await forget("rt");
    await M.recorded("rt", 0, { raw: sound("rt", 0) });
    await M.recorded("rb", 40, { raw: sound("rb", 40, columns === "other columns" ? "dbC" : "dbA") });
    await M.recorded("ra", 20, { raw: sound("ra", 20) });
    const want = await M.rowsIn("rt", "ra", "rb");
    assert.equal(want.length, 12);
    assert.equal((await M.merge("rb", "rt")).status, 200);
    assert.equal((await M.merge("ra", "rt")).status, 200);
    await importArchive(zip, { mode: "merge" });
    assert.deepEqual(await M.rowsIn("rt"), want);
    // Its rows are in the service already, as after any earlier import: nothing to say.
    assert.deepEqual(said.matching("did not write"), []);
  });
}

test("merge: a numbered file partly here is merged into the one of its name, and gains only what it lacks", async (t) => {
  recordConsole(t);
  const [head, rows] = ["at,itemId,item,dbA\n", [1, 2, 3].map((min) => `${M.at(min)},i,x,${min}\n`)];
  await M.recorded("vt", 0, { title: "There", raw: { "spl.101.csv": head + rows.join("") } });
  const [zip, want] = [await buildArchive(), await M.rowsIn("vt")];
  await M.recorded("vt", 0, { title: "Here", raw: { "spl.101.csv": head + rows[1] } });
  await importArchive(zip, { mode: "merge" });
  assert.deepEqual(await M.rowsIn("vt"), want);
});

test("replace: a numbered file here takes the archive's text, though this machine has those rows under another number", async (t) => {
  recordConsole(t);
  const text = (min: number) => `at,itemId,item,dbA\n${M.at(min)},i,x,${min}\n`;
  await M.recorded("ut", 0, { title: "There", raw: { "spl.101.csv": text(1) } });
  const zip = await buildArchive();
  await M.recorded("ut", 0, { title: "Here", raw: { "spl.101.csv": text(2), "spl.102.csv": text(1) } });
  await importArchive(zip, { mode: "replace" });
  assert.equal((await M.filesIn("ut"))["ut/spl.101.csv"], text(1));
});

// Its rows are then in the target alone, in the file the merge moved there, which is its own.
test("a second file of the service that comes back fails to be written: it is said to be missing, and any later import brings it in", async (t) => {
  recordConsole(t);
  for (const mode of MODES) {
    await forget("ma", "mt");
    await setMark("ma", () => undefined);
    await M.recorded("mt", 0);
    await M.recorded("ma", 20);
    const [zip, want] = [await buildArchive(), await M.rowsIn("ma")];
    assert.equal((await M.merge("ma", "mt")).status, 200);
    const first = await M.onFsCall(["rename"], ["ma", "mt"], (call) => (call.text.endsWith("-> ma/spl.2.csv") ? Promise.reject(M.errno("ENOSPC")) : call.act()), () => importArchive(zip, { mode: "replace" }));
    assert.deepEqual(first.rawFilesFailed.map((f) => f.file), ["2026-09-20_ma/spl.2.csv"]);
    assert.equal((await inspectArchive(zip)).identicalMissingFiles, 1);
    const next = await importArchive(zip, { mode });
    assert.deepEqual([next.filled, await M.rowsIn("ma")], [["ma"], want], mode);
  }
});
