// A History merge stopped part-way, and what everything else does before it is
// finished: both recordings are locked to all but that same merge, a refusal changes no
// byte, and what may go on (an export, an edit of the record) goes on.

import assert from "node:assert/strict";
import { test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { strFromU8, unzipSync } from "fflate";

import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-between-", { home: true });

const { dirOf, errno, filesIn, marksOnDisk, merge, onFsCall, recorded, recordsOf, rowsIn } = await import("../fixtures/merge-pair.js");
const { exportArchive, importArchive, inspectArchive } = await import("./archive-bundle.js");
const { exitRowsFile } = await import("./archive-paths.js");
const { sampleArchive } = await import("./sample-archive.js");
const history = await import("../history-edit.js");
const { parseRows } = await import("../csv.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");

/** Merge, stopped with everything but A's counts moved or still to move: its sound is in T, the rest in A. */
async function stopped(a: string, t: string): Promise<void> {
  const answer = await onFsCall(["rename"], [a, t], async (call) => {
    if (call.text.startsWith(`rename ${a}/attendance.csv`)) throw errno("EACCES");
    return call.act();
  }, () => merge(a, t));
  assert.equal(answer.status, 500, "setup: the merge was to stop");
  assert.equal((await marksOnDisk()).at(-1), `${a} into ${t}: started`);
}
const answerOf = (work: Promise<unknown>) => work.then(() => "done", (err: Error & { status?: number }) => `${err.status} ${err.message}`);

test("every other change to either recording is refused in words, and changes no file", async (t) => {
  const said = recordConsole(t);
  await recorded("T", 0, { title: "Morning" });
  await recorded("A", 20, { title: "Fragment" });
  await recorded("B", 40, { title: "Evening" });
  await stopped("A", "T");
  const [files, records] = [await filesIn("A", "T", "B"), JSON.stringify(await Promise.all(["A", "T", "B"].map((k) => serviceTimelineStore.get(k))))];
  const refused =
    '409 "Fragment" is part-way through being merged into "Morning". Press Merge again on "Fragment", choosing "Morning", to finish that first. Nothing was changed. ' +
    "The last try stopped: attendance.csv in archive folder 2026-09-20_A could not be moved (EACCES).";
  const asked: [string, () => Promise<unknown>][] = [
    ["a merge of B into T", () => history.mergeServiceRecords("B", "T")],
    ["a merge of A into B", () => history.mergeServiceRecords("A", "B")],
    ["a merge of T into B", () => history.mergeServiceRecords("T", "B")],
    ["a merge of T into A", () => history.mergeServiceRecords("T", "A")],
    ["a delete of A", () => history.deleteServiceRecords("A")],
    ["a delete of T", () => history.deleteServiceRecords("T")],
    ["a rebuild of A", () => history.rebuildServiceRecords("A")],
    ["a rebuild of T", () => history.rebuildServiceRecords("T")],
    ["a baptism rebuild of A", () => history.rebuildServiceBaptisms("A")],
    ["a baptism rebuild of T", () => history.rebuildServiceBaptisms("T")],
  ];
  for (const [what, ask] of asked) {
    said.lines.length = 0;
    assert.equal(await answerOf(ask()), refused, what);
    assert.deepEqual(await filesIn("A", "T", "B"), files, what);
    assert.equal(said.matching(/^\[history\] .* was refused: "Fragment" is part-way/).length, 1, `${what}: ${said.text().join("\n")}`);
  }
  assert.equal(JSON.stringify(await Promise.all(["A", "T", "B"].map((k) => serviceTimelineStore.get(k)))), records);
  // Nothing is locked but those two.
  assert.equal(await answerOf(history.rebuildServiceBaptisms("B")), "done");
  assert.equal((await merge("A", "T")).status, 200);
  assert.equal((await merge("B", "T")).status, 200);
});

// The rows a stop kept are matched with their own service's folder. Those a start wrote for
// A, still in the file as another service's could not be written, were written to A again by
// the start after A's sound had moved, and moved again by the retry.
test("a row kept by a stop, written by the next start and moved by a merge that stopped, is not written again by the start after", async (t) => {
  recordConsole(t);
  await recorded("pt", 0);
  await recorded("pa", 20);
  await fsp.writeFile(dirOf("pbad"), ""); // a file where a service's folder would be: its rows cannot be written
  const kept = (serviceKey: string, item: string) => JSON.stringify({ serviceKey, serviceDate: "2026-09-20", base: "spl", headers: ["at", "itemId", "item", "dbA"], row: ["2026-09-20T14:22:00.000Z", "i", item, "77"], folderExisted: true }) + "\n";
  await fsp.writeFile(exitRowsFile(), kept("pa", "kept") + kept("pbad", "waits"));
  const before = await rowsIn("pa", "pt");
  const first = await sampleArchive.recoverExitRows();
  assert.deepEqual([first.recovered, first.failed], [1, 1]);
  const want = await rowsIn("pa", "pt");
  assert.equal(want.length, before.length + 1);
  await stopped("pa", "pt");
  const next = await sampleArchive.recoverExitRows();
  assert.deepEqual([next.recovered, next.failed], [0, 1]);
  assert.equal((await merge("pa", "pt")).status, 200);
  assert.deepEqual(await rowsIn("pt"), want);
  assert.equal(await fsp.readFile(exitRowsFile(), "utf8"), kept("pbad", "waits"));
});

test("an import leaves both out in every mode and takes the rest; an export holds each row once and says so", async (t) => {
  const said = recordConsole(t);
  await recorded("it", 0);
  await recorded("ia", 20);
  await recorded("ib", 40);
  const zip = (await exportArchive()).zip;
  const want = await rowsIn("ia", "it");
  await stopped("ia", "it");
  const files = await filesIn("ia", "it");
  const review = await inspectArchive(zip);
  assert.deepEqual(review.openServices.map((l) => [l.serviceKey, l.reason]), [["ia", "merging"], ["it", "merging"]]);
  for (const mode of ["skip", "merge", "replace"] as const) {
    said.lines.length = 0;
    const done = await importArchive(zip, { mode });
    assert.deepEqual(done.leftOut.map((l) => [l.serviceKey, l.reason]), [["ia", "merging"], ["it", "merging"]], mode);
    assert.deepEqual(await filesIn("ia", "it"), files, mode);
    assert.ok(said.matching("it is in a merge that has not finished; finish it in History, then import again.").length > 0, said.text().join("\n"));
  }
  assert.equal((await recordsOf("ib")).length, 3);

  const half = await exportArchive();
  assert.deepEqual(half.findings, ["it was taken with the merge of ia into it part-way: each row is in it once, under one of the two"]);
  const packed = Object.entries(unzipSync(half.zip)).filter(([name]) => name.startsWith(`archive/${path.basename(dirOf("ia"))}/`) || name.startsWith(`archive/${path.basename(dirOf("it"))}/`));
  const rows = packed.filter(([name]) => name.endsWith(".csv")).reduce((n, [, bytes]) => n + parseRows(strFromU8(bytes)).length - 1, 0);
  assert.equal(rows, want.length);
  assert.equal((await merge("ia", "it")).status, 200);
  assert.deepEqual(await rowsIn("it"), want);
  assert.deepEqual((await exportArchive()).findings, []);
});

test("an edit of the record is allowed, and the merge still finishes with every row", async (t) => {
  recordConsole(t);
  await recorded("et", 0);
  await recorded("ea", 20);
  const want = await rowsIn("ea", "et");
  await stopped("ea", "et");
  const files = await filesIn("ea", "et");
  await history.recalcAttendance("et");
  await history.editServiceWindow("ea", { endedAt: "2026-09-20T14:29:00.000Z" });
  assert.equal((await serviceTimelineStore.get("ea"))?.endedAt, "2026-09-20T14:29:00.000Z");
  assert.deepEqual(await filesIn("ea", "et"), files);
  assert.equal((await merge("ea", "et")).status, 200);
  assert.deepEqual(await rowsIn("et"), want);
});

// v1.32.0 after a rollback, or a person with a text editor, may change either folder.
test("a file of A edited and grown, and one of T added at the next number, before the retry: every row once and nothing replaced", async (t) => {
  recordConsole(t);
  await recorded("gt", 0);
  await recorded("ga", 20);
  await stopped("ga", "gt");
  await fsp.appendFile(path.join(dirOf("ga"), "attendance.csv"), "2026-09-20T14:25:00.000Z,9,9\n");
  await fsp.writeFile(path.join(dirOf("gt"), "attendance.101.csv"), "at,attendance\n2026-09-20T14:26:00.000Z,10\n");
  const want = await rowsIn("ga", "gt");
  assert.equal((await merge("ga", "gt")).status, 200);
  assert.deepEqual(await rowsIn("gt"), want);
  assert.equal((await filesIn("gt"))["gt/attendance.101.csv"], "at,attendance\n2026-09-20T14:26:00.000Z,10\n");
  assert.ok((await filesIn("gt"))["gt/attendance.102.csv"]);
});

// A rename replaces what is there without a word. The folder is listed before the names
// are chosen, and SPL.101.CSV is spl.101.csv to a disk that ignores case, but not to the listing.
test("a name that is taken in any spelling the disk accepts is passed over, never replaced", async (t) => {
  recordConsole(t);
  await recorded("ct", 0);
  await recorded("ca", 20);
  const upper = path.join(dirOf("ct"), "SPL.101.CSV");
  await fsp.writeFile(upper, "kept by hand\n");
  const sameFile = await fsp.lstat(path.join(dirOf("ct"), "spl.101.csv")).then(() => true, () => false);
  // On a disk that tells the two apart, the plain name is taken by a folder the listing passes over.
  if (!sameFile) await fsp.symlink("nowhere", path.join(dirOf("ct"), "spl.101.csv"));
  const want = await rowsIn("ca");
  assert.equal((await merge("ca", "ct")).status, 200);
  assert.equal(await fsp.readFile(upper, "utf8"), "kept by hand\n");
  const names = Object.keys(await filesIn("ct").catch(() => ({}))).join() || (await fsp.readdir(dirOf("ct"))).join();
  assert.match(names, /spl\.102\.csv.*spl\.103\.csv/);
  assert.ok(want.length > 0);
});

test("a target with no file number left is refused by name, before anything changes", async (t) => {
  recordConsole(t);
  await recorded("nt", 0, { title: "Full" });
  await recorded("na", 20, { title: "Late" });
  await fsp.writeFile(path.join(dirOf("nt"), "spl.999.csv"), "at,dbA\n2026-09-20T15:00:00.000Z,1\n");
  const files = await filesIn("na", "nt");
  assert.deepEqual(await merge("na", "nt"), {
    status: 409,
    message: '"Full" has no file number left for spl.2.csv of "Late": a recording holds 1000 files of a kind at most. Nothing was changed.',
  });
  assert.deepEqual(await filesIn("na", "nt"), files);
  assert.deepEqual((await marksOnDisk()).filter((m) => m.startsWith("na")), []);
});

// The two folders on two disks: no rename can ever work.
test("folders on two disks: nothing is moved, and nothing stays locked", async (t) => {
  recordConsole(t);
  await recorded("xt", 0);
  await recorded("xa", 20);
  const files = await filesIn("xa", "xt");
  const answer = await onFsCall(["rename"], ["xa", "xt"], async (call) => {
    if (call.text.includes(" -> xt/spl.")) throw errno("EXDEV");
    return call.act();
  }, () => merge("xa", "xt"));
  assert.deepEqual(answer, { status: 500, message: "spl.csv in archive folder 2026-09-20_xa could not be moved (EXDEV)." });
  assert.deepEqual(await filesIn("xa", "xt"), files);
  assert.deepEqual((await marksOnDisk()).filter((m) => m.startsWith("xa")), []);
  assert.equal(await answerOf(history.rebuildServiceBaptisms("xt")), "done");
});

// A file no source of the merge names is not the merge's to delete: the folder stays with it.
test("a file the merge does not know keeps A's folder, is named, and is never deleted", async (t) => {
  const said = recordConsole(t);
  await recorded("kt", 0);
  await recorded("ka", 20);
  await fsp.writeFile(path.join(dirOf("ka"), "notes.txt"), "kept by hand\n");
  await fsp.writeFile(path.join(dirOf("ka"), ".manifest.json.12.3.tmp"), "{");
  const want = await rowsIn("ka", "kt");
  assert.equal((await merge("ka", "kt")).status, 200);
  assert.deepEqual(await filesIn("ka"), { "ka/notes.txt": "kept by hand\n" });
  assert.deepEqual(await rowsIn("kt"), want);
  assert.deepEqual(said.matching("left its folder in place"), ["[archive] merge 2026-09-20_ka -> 2026-09-20_kt: left its folder in place, as it holds notes.txt"]);
  assert.deepEqual((await marksOnDisk()).at(-1), "ka into kt: finished");
});

// The recorder rebuilds a sound record from its raw rows when it takes a recording up
// again. Part-way through a merge those rows are in two folders: T's holds A's too.
test("a recording that resumes part-way keeps the sound record it has", async (t) => {
  const said = recordConsole(t);
  await recorded("rt", 0);
  await recorded("ra", 20);
  await stopped("ra", "rt");
  const { splRecorder } = await import("../spl-recorder.js");
  const resume = (splRecorder as unknown as { resumeRecord(r: unknown): Promise<unknown> }).resumeRecord.bind(splRecorder);
  for (const key of ["ra", "rt"]) assert.deepEqual(await resume(await splHistoryStore.get(key)), await splHistoryStore.get(key));
  assert.equal(said.matching("a merge of it is part-way, so the stored record is resumed without a rebuild").length, 2);
  assert.equal((await merge("ra", "rt")).status, 200);
  assert.notDeepEqual(await resume(await splHistoryStore.get("rt")), await splHistoryStore.get("rt"), "setup: a rebuild gives what is stored, so nothing above shows it was left out");
});
