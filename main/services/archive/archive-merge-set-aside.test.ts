// An archive from before a History merge, imported so that the service merged away is back
// and the one it went into is the archive's again. The files the merge had moved are then a
// second copy, and the import moves them out of the archive (import-merges.ts).
//
// Real files, real stores, the marks file included. A stop between any two of its steps is
// in archive-merge-restart.test.ts.
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-set-aside-", { home: true });

const { DATE, at, ctx, dirOf, errno, filesIn: everyFile, marksOnDisk, merge, onFsCall, recorded, recordsOf, rowsIn } = await import("../fixtures/merge-pair.js");
const { buildArchive, importArchive, inspectArchive } = await import("./archive-bundle.js");
const { setAsideDir } = await import("./archive-paths.js");
const { filesAlreadyIn } = await import("./archive-rows.js");
const { markOf, mergeMarks, setMark } = await import("./merge-marks.js");
const { deleteServiceRecords, rebuildServiceRecords } = await import("../history-edit.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { exitRowsFile } = await import("./archive-paths.js");
const { holdLimits, sampleArchive } = await import("./sample-archive.js");

const KEYS = ["a", "z", "b", "t", "t2"];
const MODES = ["skip", "merge", "replace"] as const;
const stores = [attendanceStore, splHistoryStore, serviceTimelineStore];
async function clear() {
  for (const m of await mergeMarks()) await setMark(m.source.serviceKey, () => undefined);
  for (const key of KEYS) {
    for (const store of stores) await store.delete(key);
    for (const dir of [dirOf(key), setAsideDir(key, DATE)]) await fsp.rm(dir, { recursive: true, force: true });
  }
}
beforeEach(clear);

const folder = (key: string) => path.basename(dirOf(key));
const file = (key: string, name: string) => path.join(dirOf(key), name);
/** One raw file, of three readings: one of its own, and one that every service has twice. */
const sound = (key: string, min: number) => ({ "spl.csv": `at,itemId,item,dbA\n${at(min)},${key},x,80\n${at(3)},,x,70\n${at(3)},,x,70\n` });
/** The raw files: the list of them a merge leaves (`manifest.json`) is read by nothing here. */
const filesIn = async (...keys: string[]) => Object.fromEntries(Object.entries(await everyFile(...keys)).filter(([name]) => name.endsWith(".csv")));
/** What was set aside from this service, by file name. */
async function asideOf(key: string): Promise<Record<string, string>> {
  const dir = setAsideDir(key, DATE);
  const names = await fsp.readdir(dir).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? [] : Promise.reject(err)));
  return Object.fromEntries(await Promise.all(names.sort().map(async (name) => [name, await fsp.readFile(path.join(dir, name), "utf8")] as const)));
}
const merged = async (a: string, t: string) => assert.equal((await merge(a, t)).status, 200);
const counts = async (...keys: string[]) => Promise.all(keys.map(async (key) => (await rowsIn(key)).length));
const replace = (zip: Uint8Array) => importArchive(zip, { mode: "replace" });
/** Replace, with this one call failing. */
const replaceFailing = (zip: Uint8Array, text: string, code = "EIO") =>
  onFsCall(["open", "readFile", "rename"], ["a", "t"], (call) => (call.text === text ? Promise.reject(errno(code)) : call.act()), () => replace(zip));

for (const a of ["a", "z"]) {
  test(`replace: a service merged away here, ${a === "a" ? "before" : "after"} its target in the archive, comes back, and the files the merge moved are set aside as they are`, async (t) => {
    const said = recordConsole(t);
    await recorded("t", 0, { title: "Morning" });
    await recorded(a, 20, { title: "Fragment" });
    const [zip, files] = [await buildArchive(), await filesIn(a, "t")];
    await merged(a, "t");
    const moved = Object.fromEntries(Object.entries(await filesIn("t")).filter(([name]) => name.includes(".10")).map(([name, text]) => [path.basename(name), text]));
    assert.deepEqual(Object.keys(moved), ["attendance.101.csv", "baptism.101.csv", "events.101.csv", "spl.101.csv", "spl.102.csv"]);

    said.lines.length = 0;
    const done = await replace(zip);
    assert.deepEqual([done.added, done.replaced, done.stoppedServices, done.mergedFilesLeft, done.rawFilesFailed], [[a], ["t"], [], [], []]);
    assert.deepEqual([await filesIn(a, "t"), await asideOf("t"), await marksOnDisk()], [files, moved, []]);
    const rows = [["spl.101.csv", 3], ["spl.102.csv", 1], ["attendance.101.csv", 1], ["events.101.csv", 1], ["baptism.101.csv", 2]] as const;
    assert.deepEqual(
      done.mergedFilesSetAside,
      rows.map(([name, n]) => ({ file: `${folder("t")}/${name}`, serviceKey: "t", label: "Morning", to: `archive-set-aside/${folder("t")}/${name}`, rows: n, heldBy: { serviceKey: a, label: "Fragment" } })),
    );
    assert.deepEqual(
      said.matching("aside"),
      rows.map(([name, n]) => `[archive] import: setting ${folder("t")}/${name} aside as archive-set-aside/${folder("t")}/${name}, which a merge had moved in: all ${n} rows of it are in ${a}, which is back.`),
    );
    const again = await replace(zip);
    assert.deepEqual([again.mergedFilesSetAside, again.added, again.replaced, await asideOf("t")], [[], [], [], moved]);
  });
}

test("a second file of a name takes a free one, whatever case the first is written in, and nothing already there changes", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await fsp.mkdir(setAsideDir("t", DATE), { recursive: true });
  await fsp.writeFile(path.join(setAsideDir("t", DATE), "SPL.101.CSV"), "there before");
  for (let round = 1; round <= 2; round++) {
    await merged("a", "t");
    await replace(zip);
    const aside = Object.values(await asideOf("t")).sort();
    assert.deepEqual(aside, [...Array<string>(round).fill(sound("a", 20)["spl.csv"]), "there before"].sort(), `round ${round}`);
  }
});

/** A merged into T, both exported before it, with `change` made since. `twice` is what the reply says of each file left. */
interface Case {
  what: string;
  zip?: () => Promise<Uint8Array>;
  change?: () => Promise<unknown>;
  twice: number[];
}
const addTo = (key: string, name: string, text: string) => () => fsp.appendFile(file(key, name), text);
const CASES: Case[] = [
  {
    what: "its service is not in the archive",
    zip: async () => {
      for (const store of stores) await store.delete("a");
      const without = await buildArchive();
      await recorded("a", 20, { raw: sound("a", 20) });
      return without;
    },
    twice: [0],
  },
  { what: "it has a row its service has not", change: addTo("t", "spl.101.csv", `${at(9)},a,x,99\n`), twice: [3] },
  { what: "it has one more copy of a row than its service", change: addTo("t", "spl.101.csv", `${at(20)},a,x,80\n`), twice: [3] },
  { what: "no row of it is in the service that is back", change: () => fsp.writeFile(file("t", "spl.101.csv"), `at,itemId,item,dbA\n${at(9)},a,x,99\n`), twice: [0] },
  { what: "it holds a header alone", change: () => fsp.writeFile(file("t", "spl.101.csv"), "at,itemId,item,dbA\n"), twice: [0] },
  { what: "another file leans on the same copy of its rows", change: () => fsp.copyFile(file("t", "spl.101.csv"), file("t", "spl.102.csv")), twice: [3, 3] },
];
for (const { what, zip: made, change, twice } of CASES) {
  test(`a merged-in file stays as it is, and is said, when ${what}; the mark stays with it, and the target is finished`, async (t) => {
    const said = recordConsole(t);
    await recorded("t", 0, { raw: sound("t", 0), title: "Morning" });
    await recorded("a", 20, { raw: sound("a", 20) });
    const zip = await (made ?? buildArchive)();
    await merged("a", "t");
    await change?.();
    const before = await filesIn("t");
    const done = await replace(zip);
    const names = twice.map((_, i) => `${folder("t")}/spl.${101 + i}.csv`);
    assert.deepEqual(done.mergedFilesLeft, names.map((name, i) => ({ file: name, serviceKey: "t", label: "Morning", twice: twice[i] })));
    assert.deepEqual([done.mergedFilesSetAside, done.replaced, done.stoppedServices], [[], ["t"], []]);
    assert.deepEqual([await filesIn("t"), await asideOf("t"), await marksOnDisk()], [before, {}, ["a into t: finished"]]);
    assert.deepEqual(
      said.matching("import: left "),
      names.map((name, i) => `[archive] import: left ${name} where it is, which a merge had moved in: no service it is known to be from is back with a copy of each row in it. ${twice[i]} of its rows are in one that is, and may show twice.`),
    );
  });
}

test("a file no mark says the source of is left, and said: a merge from before the marks, or another server's", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await merged("a", "t");
  await setMark("a", () => undefined);
  const done = await replace(zip);
  assert.deepEqual([done.mergedFilesLeft.map((f) => [f.file, f.twice]), await asideOf("t")], [[[`${folder("t")}/spl.101.csv`, 0]], {}]);
});

// Two went into T, and one is not in the archive: its file may be the other's for all the import can tell.
test("a file left that has no row of the service that is back keeps that one's mark too", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await recorded("b", 40, { raw: { "spl.csv": `at,itemId,item,dbA\n${at(40)},b,x,80\n` } });
  await merged("a", "t");
  await merged("b", "t");
  const done = await replace(zip);
  assert.deepEqual([done.mergedFilesSetAside.map((f) => f.file), done.mergedFilesLeft.map((f) => [f.file, f.twice])], [[`${folder("t")}/spl.101.csv`], [[`${folder("t")}/spl.102.csv`, 0]]]);
  assert.deepEqual([await counts("a", "t"), await marksOnDisk()], [[3, 4], ["a into t: finished", "b into t: finished"]]);
});

test("a chain of merges: two services each hold the first one's rows, and it has one copy: one file is set aside, the other left and said", async (t) => {
  recordConsole(t);
  await recorded("t2", 0, { raw: sound("t2", 0) });
  await recorded("t", 20, { raw: sound("t", 20) });
  await recorded("a", 40, { raw: sound("a", 40) });
  const zip = await buildArchive();
  await merged("a", "t");
  await merged("t", "t2");
  await fsp.mkdir(dirOf("t"), { recursive: true });
  await fsp.writeFile(file("t", "spl.101.csv"), sound("a", 40)["spl.csv"]);
  const done = await replace(zip);
  assert.deepEqual(done.mergedFilesSetAside.map((f) => [f.serviceKey, f.heldBy.serviceKey]), [["t", "a"], ["t2", "t"]]);
  assert.deepEqual(done.mergedFilesLeft.map((f) => [f.serviceKey, f.twice]), [["t2", 3]]);
  assert.deepEqual([await counts("a", "t", "t2"), Object.keys(await asideOf("t")), Object.keys(await asideOf("t2")).length], [[3, 3, 6], ["spl.101.csv"], 1]);
  assert.equal((await marksOnDisk()).length, 2);
});

// B went into A, and A into T. A's copy of B's rows is a merged-in file itself.
test("rows the service that is back has only in a file merged into it are not counted on", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await merged("a", "t");
  const extra = sound("b", 40)["spl.csv"];
  await fsp.mkdir(dirOf("a"), { recursive: true });
  await fsp.writeFile(file("a", "spl.101.csv"), extra);
  await fsp.writeFile(file("t", "spl.102.csv"), extra);
  const done = await replace(zip);
  assert.deepEqual(done.mergedFilesLeft.map((f) => f.file).sort(), [`${folder("a")}/spl.101.csv`, `${folder("t")}/spl.102.csv`]);
});

test("two that each went into the other once: nothing is taken for done before both are written", async (t) => {
  recordConsole(t);
  await recorded("a", 20, { raw: sound("a", 20) });
  await recorded("t", 0, { raw: sound("t", 0) });
  const zip = await buildArchive();
  // T is asked first, and what A has now is about to be replaced.
  await recorded("a", 20, { title: "Edited", raw: { "spl.csv": sound("b", 40)["spl.csv"] } });
  await recorded("t", 0, { title: "Edited", raw: { ...sound("t", 0), "spl.101.csv": sound("b", 40)["spl.csv"] } });
  await fsp.writeFile(file("a", "spl.101.csv"), sound("t", 0)["spl.csv"]);
  await setMark("a", () => markOf(ctx("a"), ctx("t"), "finished"));
  await setMark("t", () => markOf(ctx("t"), ctx("a"), "finished"));
  const done = await replace(zip);
  assert.deepEqual([done.mergedFilesSetAside, done.mergedFilesLeft.length, done.stoppedServices], [[], 2, []]);
});

for (const [what, text, code] of [
  ["the service that is back does not read", "readFile a/spl.csv", "EIO"],
  ["it does not read", "readFile t/spl.101.csv", "EIO"],
  ["it is on another disk than the data folder", `rename t/spl.101.csv -> archive-set-aside/${folder("t")}/spl.101.csv`, "EXDEV"],
  ["the folder it went to does not reach the disk", `open archive-set-aside/${folder("t")}`, "EIO"],
  ["the mark cannot be saved", "rename .history-merges.json.tmp -> history-merges.json", "ENOSPC"],
] as const) {
  test(`${what}: the target is not finished and nothing is said to be left, its records stay as they were, and the same import again ends it`, async (t) => {
    const said = recordConsole(t);
    await recorded("t", 0, { raw: sound("t", 0) });
    await recorded("a", 20, { raw: sound("a", 20) });
    const [zip, files] = [await buildArchive(), await filesIn("a", "t")];
    await merged("a", "t");
    // The first is A's file after the import wrote it: before that A has none.
    const done = await replaceFailing(zip, text, code);
    assert.deepEqual([done.added, done.replaced, done.stoppedServices, done.mergedFilesLeft], [["a"], [], ["t"], []]);
    assert.deepEqual([(await serviceTimelineStore.get("t"))?.items.map((i) => i.itemId), await marksOnDisk()], [["t0", "a0"], ["a into t: finished"]]);
    assert.equal(said.matching(`t is not finished, so its records are as they were; import the archive again: `).length, 1, said.text().join("\n"));
    const next = await replace(zip);
    assert.deepEqual([next.replaced, next.stoppedServices, await filesIn("a", "t"), await marksOnDisk(), Object.values(await asideOf("t"))], [["t"], [], files, [], [sound("a", 20)["spl.csv"]]]);
  });
}

test("a file left before another fails to move is not said: the import that ends it says it", async (t) => {
  recordConsole(t);
  await recorded("t", 0);
  await recorded("a", 20);
  const zip = await buildArchive();
  await merged("a", "t");
  await addTo("t", "spl.101.csv", `${at(9)},a,x,99\n`)();
  const done = await replaceFailing(zip, `rename t/attendance.101.csv -> archive-set-aside/${folder("t")}/attendance.101.csv`);
  assert.deepEqual([done.stoppedServices, done.mergedFilesLeft], [["t"], []]);
  const next = await replace(zip);
  assert.deepEqual([next.stoppedServices, next.mergedFilesLeft.map((f) => f.file)], [[], [`${folder("t")}/spl.101.csv`]]);
});

// B went into A, and A into T. A is not back until B's file is out of it, and nor is T.
test("a service that is not finished holds back the one it went into, and the same import again ends both", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  await recorded("b", 40, { raw: sound("b", 40) });
  const [zip, files] = [await buildArchive(), await filesIn("a", "b", "t")];
  await merged("b", "a");
  const from = await fsp.readFile(file("a", "spl.101.csv"), "utf8");
  await merged("a", "t");
  await fsp.mkdir(dirOf("a"), { recursive: true });
  await fsp.writeFile(file("a", "spl.101.csv"), from);
  const done = await replaceFailing(zip, `rename a/spl.101.csv -> archive-set-aside/${folder("a")}/spl.101.csv`);
  assert.deepEqual([done.added, done.replaced, done.stoppedServices], [["b"], [], ["a", "t"]]);
  const next = await replace(zip);
  assert.deepEqual([next.stoppedServices, next.added, next.replaced, (await filesIn("a"))["a/spl.csv"]], [[], ["a"], ["t"], files["a/spl.csv"]]);
});

// As a delete in History that got through the records and not the files leaves it.
test("a service whose records went while the import ran is not back, whatever its files hold: the file stays", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await merged("a", "t");
  let went = 0;
  const done = await onFsCall(["rename"], ["a", "t"], async (call) => {
    if (call.text.endsWith("-> t/spl.csv") && went++ === 0) for (const store of stores) await store.delete("a");
    return call.act();
  }, () => replace(zip));
  assert.equal(went, 1);
  assert.deepEqual([done.mergedFilesSetAside, done.mergedFilesLeft.length, await asideOf("t"), await marksOnDisk()], [[], 1, {}, ["a into t: finished"]]);
});

for (const second of MODES) {
  test(`a second file of the service that is back could not be written: its target waits, and after ${second} first, a Replace ends with each row once`, async (t) => {
    recordConsole(t);
    await recorded("t", 0);
    await recorded("a", 20);
    const [zip, files] = [await buildArchive(), await filesIn("a", "t")];
    await merged("a", "t");
    const done = await onFsCall(["rename"], ["a", "t"], (call) => (call.text.endsWith("-> a/spl.2.csv") ? Promise.reject(errno("ENOSPC")) : call.act()), () => replace(zip));
    assert.deepEqual([done.rawFilesFailed.map((f) => f.file), done.replaced, done.stoppedServices, done.mergedFilesSetAside], [[`${folder("a")}/spl.2.csv`], [], ["t"], []]);
    assert.deepEqual([(await inspectArchive(zip)).identicalMissingFiles, await marksOnDisk()], [1, ["a into t: finished"]]);
    assert.deepEqual((await importArchive(zip, { mode: second })).filled, ["a"]);
    await replace(zip);
    assert.deepEqual([await filesIn("a", "t"), Object.keys(await asideOf("t")).length, await marksOnDisk()], [files, 5, []]);
  });
}

test("the service merged away has been recorded again and is in a merge of its own that is part-way: the target waits for it", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const [zip, files] = [await buildArchive(), await filesIn("a", "t")];
  await merged("a", "t");
  await recorded("a", 60, { raw: sound("a", 60) });
  await recorded("b", 40, { raw: sound("b", 40) });
  await setMark("b", () => markOf(ctx("b"), ctx("a"), "started"));
  const done = await replace(zip);
  assert.deepEqual([done.leftOut.map((l) => `${l.serviceKey} ${l.reason}`), done.stoppedServices, await counts("t")], [["a merging"], ["t"], [6]]);
  await setMark("b", () => undefined);
  await replace(zip);
  assert.deepEqual([await filesIn("a", "t"), await marksOnDisk()], [files, []]);
});

/** T alone, then A beside it, then A merged into T: an archive of each moment. */
async function threeArchives() {
  await recorded("t", 0, { raw: sound("t", 0), title: "Morning" });
  const alone = await buildArchive();
  await recorded("a", 20, { raw: sound("a", 20) });
  const [apart, files] = [await buildArchive(), await filesIn("a", "t")];
  await merged("a", "t");
  return { alone, apart, files, whole: await buildArchive() };
}
/** Whether an import has undone A's merge (merge-marks.ts), or null with no mark. */
const undone = async () => ((m) => (m ? m.undone !== undefined : null))((await mergeMarks()).find((m) => m.source.serviceKey === "a"));

for (const mode of MODES) {
  test(`${mode}: its target was set back by an archive without it, so the service merged away is ordinary, and its file leaves the target in its own turn`, async (t) => {
    recordConsole(t);
    const { alone, apart, files } = await threeArchives();
    const first = await replace(alone);
    assert.deepEqual([first.replaced, first.mergedFilesLeft.map((f) => f.twice), await undone()], [["t"], [0], true]);
    const plan = await inspectArchive(apart);
    assert.deepEqual([plan.newServices.map((s) => s.serviceKey), plan.openServices], [["a"], []]);
    const done = await importArchive(apart, { mode });
    assert.deepEqual([done.added, done.skipped, done.leftOut, done.stoppedServices, done.mergedFilesLeft], [["a"], ["t"], [], [], []]);
    assert.deepEqual(done.mergedFilesSetAside.map((f) => [f.file, f.label, f.heldBy.serviceKey]), [[`${folder("t")}/spl.101.csv`, "Morning", "a"]]);
    assert.deepEqual([await filesIn("a", "t"), await asideOf("t"), await marksOnDisk()], [files, { "spl.101.csv": sound("a", 20)["spl.csv"] }, []]);
  });

  test(`${mode}: a file with a row of its own stayed in the target, and the service that came back was deleted: it comes back again`, async (t) => {
    recordConsole(t);
    await recorded("t", 0, { raw: sound("t", 0) });
    await recorded("a", 20, { raw: sound("a", 20) });
    const [zip, rows] = [await buildArchive(), await rowsIn("a")];
    await addTo("a", "spl.csv", `${at(29)},a,x,99\n`)();
    await merged("a", "t");
    await replace(zip);
    await deleteServiceRecords("a");
    const [before, done] = [await filesIn("t"), await importArchive(zip, { mode })];
    assert.deepEqual([done.added, done.leftOut, done.mergedFilesLeft.map((f) => [f.file, f.twice])], [["a"], [], [[`${folder("t")}/spl.101.csv`, 3]]]);
    assert.deepEqual([await rowsIn("a"), await filesIn("t"), await undone()], [rows, before, true]);
  });

  // Live for a minute with no item reached, where nobody is counted: its merge adds raw rows and no more.
  test(`${mode}: a merge that changed nothing in its target's records stands, though they are the archive's`, async (t) => {
    recordConsole(t);
    await recorded("t", 0, { raw: sound("t", 0) });
    await recorded("a", 2, { raw: sound("a", 2) });
    const [timeline, spl] = [(await serviceTimelineStore.get("a"))!, (await splHistoryStore.get("a"))!];
    await serviceTimelineStore.upsert({ ...timeline, items: [], endedAt: at(3) });
    await splHistoryStore.upsert({ ...spl, items: [], endedAt: at(3) });
    await attendanceStore.delete("a");
    const zip = await buildArchive();
    await merged("a", "t");
    assert.deepEqual((await inspectArchive(zip)).identicalServices.map((s) => s.serviceKey), ["t"], "setup: the merge changed the target's records");
    const before = await filesIn("t");
    assert.equal(before["t/spl.101.csv"], sound("a", 2)["spl.csv"]);
    for (let run = 0; run < 2; run++) {
      const done = await importArchive(zip, { mode });
      assert.deepEqual([done.added, done.leftOut.map((l) => `${l.serviceKey} ${l.reason}`), await filesIn("a", "t"), await undone()], [[], ["a merged"], before, false]);
    }
  });
}

test("the target was set to an archive taken after the merge: the merge stands, also when an older one had undone it, and one taken once undone does not bring it back", async (t) => {
  recordConsole(t);
  const { alone, apart, whole } = await threeArchives();
  const edit = async () => serviceTimelineStore.upsert({ ...(await serviceTimelineStore.get("t"))!, planTitle: "Edited" });
  const keepMine = async () => (await importArchive(apart, { mode: "skip" })).leftOut.map((l) => l.serviceKey);
  await edit();
  await replace(whole);
  assert.deepEqual([await undone(), await keepMine()], [false, ["a"]]);
  await replace(alone);
  assert.equal(await undone(), true);
  await replace(whole);
  assert.deepEqual([await undone(), await keepMine()], [false, ["a"]]);
  await replace(alone);
  const after = await buildArchive();
  await edit();
  await replace(after);
  assert.deepEqual([await undone(), await keepMine(), await recordsOf("a")], [true, [], ["attendance", "sound", "timeline"]]);
});

test("two merged into one, and the archive was taken between the merges: the first still stands, the second does not", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: { "spl.csv": `at,itemId,item,dbA\n${at(20)},a,x,80\n${at(21)},a,x,80\n${at(22)},a,x,80\n` } });
  await recorded("b", 40, { raw: sound("b", 40) });
  const all = await buildArchive();
  await merged("a", "t");
  await deleteServiceRecords("b");
  const between = await buildArchive();
  await recorded("b", 40, { raw: sound("b", 40) });
  await merged("b", "t");
  await replace(between);
  const done = await importArchive(all, { mode: "skip" });
  // B is back, and the file of A's, whose merge stands, is not said to be left.
  assert.deepEqual([done.added, done.leftOut.map((l) => l.serviceKey), done.mergedFilesSetAside.map((f) => f.file), done.mergedFilesLeft], [["b"], ["a"], [`${folder("t")}/spl.102.csv`], []]);
  assert.deepEqual([await counts("a", "b", "t"), await marksOnDisk()], [[0, 3, 6], ["a into t: finished", "b into t: finished"]]);
});

test("a chain of merges undone by an archive without the first: that one's file leaves the last, where the merges had taken it", async (t) => {
  recordConsole(t);
  await recorded("t2", 0, { raw: sound("t2", 0) });
  await recorded("t", 20, { raw: sound("t", 20) });
  const without = await buildArchive();
  await recorded("a", 40, { raw: sound("a", 40) });
  const [zip, files] = [await buildArchive(), await filesIn("a", "t", "t2")];
  await merged("a", "t");
  await merged("t", "t2");
  await replace(without);
  assert.deepEqual(await counts("a", "t", "t2"), [0, 3, 6]);
  const done = await importArchive(zip, { mode: "skip" });
  assert.deepEqual([done.added, done.mergedFilesSetAside.map((f) => f.serviceKey), await filesIn("a", "t", "t2"), await marksOnDisk()], [["a"], ["t2"], files, ["t into t2: finished"]]);
});

test("a chain of merges, the first undone and the second not: the first's service is in neither, so it comes back, and its file leaves the last", async (t) => {
  recordConsole(t);
  const { alone, apart, files } = await threeArchives();
  await replace(alone);
  await recorded("t2", 40, { raw: sound("t2", 40) });
  await merged("t", "t2");
  assert.deepEqual((await mergeMarks()).map((m) => [m.source.serviceKey, m.undone !== undefined]), [["a", true], ["t", false]]);
  const done = await importArchive(apart, { mode: "skip" });
  assert.deepEqual([done.added, done.leftOut.map((l) => l.serviceKey), done.mergedFilesSetAside.map((f) => [f.serviceKey, f.heldBy.serviceKey])], [["a"], ["t"], [["t2", "a"]]]);
  assert.deepEqual([await filesIn("a"), await counts("t2"), await marksOnDisk()], [{ "a/spl.csv": files["a/spl.csv"] }, [6], ["a into t: finished", "t into t2: finished"]]);
});

test("the target was deleted and is not in the archive: the file the merge had moved leaves its folder all the same", async (t) => {
  recordConsole(t);
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await recorded("t", 0, { raw: sound("t", 0) });
  await merged("a", "t");
  await deleteServiceRecords("t");
  const done = await importArchive(zip, { mode: "skip" });
  assert.deepEqual([done.added, done.mergedFilesSetAside.map((f) => [f.file, f.label, f.heldBy.serviceKey])], [["a"], [[`${folder("t")}/spl.101.csv`, null, "a"]]]);
  assert.deepEqual([await filesIn("a", "t"), await marksOnDisk()], [{ "a/spl.csv": sound("a", 20)["spl.csv"], "t/spl.csv": sound("t", 0)["spl.csv"] }, []]);
});

test("its own raw file fails, or its target is in a merge that is part-way: the service that comes back is not finished, and the same import again ends it", async (t) => {
  recordConsole(t);
  const { alone, apart, files } = await threeArchives();
  await replace(alone);
  const keepMine = () => importArchive(apart, { mode: "skip" });
  const unfinished = async (done: Awaited<ReturnType<typeof keepMine>>) =>
    assert.deepEqual([done.added, done.stoppedServices, done.mergedFilesSetAside, await recordsOf("a"), Object.keys(await filesIn("t"))], [[], ["a"], [], [], ["t/spl.101.csv", "t/spl.csv"]]);
  await unfinished(await onFsCall(["rename"], ["a", "t"], (call) => (call.text.endsWith("-> a/spl.csv") ? Promise.reject(errno("ENOSPC")) : call.act()), keepMine));
  await recorded("b", 40, { raw: sound("b", 40) });
  await setMark("b", () => markOf(ctx("b"), ctx("t"), "started"));
  await unfinished(await keepMine());
  await setMark("b", () => undefined);
  assert.deepEqual([(await keepMine()).added, await filesIn("a", "t")], [["a"], files]);
});

test("rows a stop kept for a service whose merge was undone are not its target's: they are kept in a file of their own", async (t) => {
  recordConsole(t);
  const { alone } = await threeArchives();
  await replace(alone);
  const before = await rowsIn("t");
  const kept = JSON.stringify({ serviceKey: "a", serviceDate: DATE, base: "spl", headers: ["at", "itemId", "item", "dbA"], row: [at(28), "a", "x", "98"], folderExisted: true }) + "\n";
  await fsp.writeFile(exitRowsFile(), kept);
  await sampleArchive.recoverExitRows();
  assert.deepEqual([await rowsIn("t"), await filesIn("a")], [before, {}]);
  const dir = path.dirname(exitRowsFile());
  const aside = (await fsp.readdir(dir)).filter((name) => name.startsWith("archive-exit-rows.no-folder-"));
  assert.deepEqual(await Promise.all(aside.map((name) => fsp.readFile(path.join(dir, name), "utf8"))), [kept]);
});

test("a file's move that has begun is waited for past the deadline, and is said", async (t) => {
  recordConsole(t);
  const { apart, files } = await threeArchives();
  const saved = holdLimits.importServiceMs;
  t.after(() => void (holdLimits.importServiceMs = saved));
  holdLimits.importServiceMs = 500;
  let landed = false;
  const done = await onFsCall(["rename"], ["a", "t"], async (call) => {
    if (!call.text.startsWith("rename t/spl.101.csv")) return call.act();
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await call.act();
    landed = true;
  }, () => replace(apart));
  assert.deepEqual([landed, done.stoppedServices, done.mergedFilesSetAside.length], [true, ["t"], 1]);
  holdLimits.importServiceMs = saved;
  await replace(apart);
  assert.deepEqual([await filesIn("a", "t"), await marksOnDisk()], [files, []]);
});

test("a file set aside is read by nothing: no reader, Rebuild, export, later merge or import counts it", async (t) => {
  recordConsole(t);
  await recorded("t", 0);
  await recorded("a", 20);
  const [zip, rows] = [await buildArchive(), await rowsIn("t")];
  await merged("a", "t");
  await replace(zip);
  const aside = await asideOf("t");
  assert.equal(Object.keys(aside).length, 5);
  assert.deepEqual(await rowsIn("t"), rows);
  assert.deepEqual(await filesAlreadyIn(dirOf("a"), dirOf("t"), "spl"), []);
  await rebuildServiceRecords("t");
  assert.deepEqual((await serviceTimelineStore.get("t"))?.items.map((i) => i.itemId), ["t0"]);
  const after = await buildArchive();
  assert.equal(Buffer.from(after).includes("set-aside"), false);
  // The same merge can be made again, from the first number; and T can go on into another.
  await merged("a", "t");
  assert.ok("t/spl.101.csv" in (await filesIn("t")) && "t/spl.102.csv" in (await filesIn("t")) && !("t/spl.103.csv" in (await filesIn("t"))));
  await recorded("t2", 40);
  await merged("t", "t2");
  assert.deepEqual([await counts("t2"), await everyFile("t"), await asideOf("t")], [[24], {}, aside]);
  await deleteServiceRecords("t2");
  assert.deepEqual([await recordsOf("t2"), await asideOf("t"), await asideOf("t2")], [[], aside, {}]);
});

// A delete in History keeps the raw files. An archive from before it brings the recording
// back, and what was recorded after that archive is in the files here alone.
const SPL = "at,itemId,item,dbA\n";
const leftover = async (text: string, name = "spl.csv") => {
  await deleteServiceRecords("a");
  await fsp.writeFile(file("a", name), text);
};
/** What a file here holds, against the archive's, which is sound("a", 20), how many rows of it that one lacks, and how many there are after a Merge, if it takes the archive. */
const LEFTOVERS: { what: string; text: string; lacking: number; rows: number; joined?: number }[] = [
  { what: "rows recorded since", text: `${sound("a", 20)["spl.csv"]}${at(28)},a,x,98\n${at(29)},a,x,99\n`, lacking: 2, rows: 5, joined: 5 },
  { what: "one more copy of a row", text: `${sound("a", 20)["spl.csv"]}${at(3)},,x,70\n`, lacking: 1, rows: 4, joined: 4 },
  { what: "a last line cut short", text: `${sound("a", 20)["spl.csv"]}${at(28)},a,x`, lacking: 1, rows: 4, joined: 3 },
  { what: "a quote left open, with rows after it", text: `${sound("a", 20)["spl.csv"]}${at(28)},a,"x\n${at(28)},a,x,98\n${at(29)},a,x,99\n`, lacking: 1, rows: 4, joined: 3 },
  { what: "another reading in the same rows", text: `at,itemId,item,dbC\n${at(20)},a,x,80\n${at(3)},,x,70\n`, lacking: 2, rows: 2 },
  { what: "the same rows", text: sound("a", 20)["spl.csv"], lacking: 0, rows: 3, joined: 3 },
  { what: "the same rows in another order, with a column more that is empty", text: `at,itemId,item,dbA,dbC\n${at(3)},,x,70,\n${at(20)},a,x,80,\n${at(3)},,x,70,\n`, lacking: 0, rows: 3 },
  { what: "fewer rows", text: `${SPL}${at(3)},,x,70\n`, lacking: 0, rows: 1, joined: 3 },
  { what: "a header alone", text: SPL, lacking: 0, rows: 0, joined: 3 },
];
for (const mode of MODES) {
  for (const { what, text, lacking, rows, joined } of LEFTOVERS) {
    if (mode === "merge" && joined === undefined) continue; // the archive is refused: its columns are others
    test(`${mode}, a deleted service comes back and its file here holds ${what}`, async (t) => {
      const said = recordConsole(t);
      await recorded("a", 20, { raw: sound("a", 20), title: "Morning" });
      const zip = await buildArchive();
      await leftover(text);
      const done = await importArchive(zip, { mode });
      assert.deepEqual([done.added, done.rawFilesFailed, done.mergedFilesSetAside, done.stoppedServices], [["a"], [], [], []]);
      const aside = mode !== "merge" && lacking > 0;
      const [from, to] = [`${folder("a")}/spl.csv`, `archive-set-aside/${folder("a")}/only-copy.spl.csv`];
      assert.deepEqual(done.leftoversSetAside, aside ? [{ file: from, serviceKey: "a", label: "Morning", to, rows, lacking }] : []);
      assert.deepEqual(await asideOf("a"), aside ? { "only-copy.spl.csv": text } : {});
      assert.deepEqual(
        said.matching("aside"),
        aside ? [`[archive] import: setting ${from} aside as ${to}, left here by a service with no record: ${lacking} of its ${rows} rows are not in the archive's file, and no other recording is known to have them.`] : [],
      );
      if (mode === "merge") assert.deepEqual(await counts("a"), [joined]);
      else assert.deepEqual(await filesIn("a"), { "a/spl.csv": sound("a", 20)["spl.csv"] });
      // Deleted and imported again, what is here is the archive's.
      await deleteServiceRecords("a");
      const [aside1, again] = [await asideOf("a"), await importArchive(zip, { mode })];
      assert.deepEqual([again.added, again.leftoversSetAside, await asideOf("a")], [["a"], [], aside1]);
    });
  }
}

test("a deleted service's files of every kind: each is compared with the archive's of its name, one merged in too, and one the archive has none of stays", async (t) => {
  recordConsole(t);
  await recorded("a", 20);
  await fsp.writeFile(file("a", "spl.101.csv"), sound("b", 40)["spl.csv"]);
  const [zip, theirs] = [await buildArchive(), await filesIn("a")];
  const names = Object.keys(theirs).map((name) => path.basename(name));
  assert.deepEqual(names, ["attendance.csv", "baptism.csv", "events.csv", "spl.101.csv", "spl.2.csv", "spl.csv"]);
  for (const name of names) await addTo("a", name, `${at(29)},9\n`)();
  const mine = await filesIn("a");
  await leftover(sound("a", 50)["spl.csv"], "spl.3.csv");
  const done = await importArchive(zip, { mode: "skip" });
  assert.deepEqual([done.leftoversSetAside.map((f) => [path.basename(f.file), f.lacking]).sort(), done.mergedFilesLeft], [names.map((name) => [name, 1]), []]);
  assert.deepEqual(await asideOf("a"), Object.fromEntries(names.map((name) => [`only-copy.${name}`, mine[`a/${name}`]])));
  assert.deepEqual(await filesIn("a"), { ...theirs, "a/spl.3.csv": sound("a", 50)["spl.csv"] });
});

test("a deleted service with rows recorded since, twice: the second file takes a free name, and Replace over a service that is here sets nothing aside", async (t) => {
  recordConsole(t);
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  const texts = [28, 29].map((min) => `${sound("a", 20)["spl.csv"]}${at(min)},a,x,98\n`);
  for (const text of texts) {
    await leftover(text);
    await importArchive(zip, { mode: "replace" });
  }
  assert.deepEqual(await asideOf("a"), { "only-copy.spl-2.csv": texts[1], "only-copy.spl.csv": texts[0] });
  await addTo("a", "spl.csv", `${at(27)},a,x,97\n`)();
  await serviceTimelineStore.upsert({ ...(await serviceTimelineStore.get("a"))!, planTitle: "Edited" });
  const done = await replace(zip);
  assert.deepEqual([done.replaced, done.leftoversSetAside, Object.keys(await asideOf("a")).length], [["a"], [], 2]);
});

for (const [what, text, code] of [
  ["does not read", "readFile a/spl.csv", "EACCES"],
  ["cannot be moved", `rename a/spl.csv -> archive-set-aside/${folder("a")}/only-copy.spl.csv`, "EXDEV"],
] as const) {
  test(`a deleted service's file that ${what} is not written over, and is said`, async (t) => {
    recordConsole(t);
    await recorded("a", 20, { raw: sound("a", 20) });
    const zip = await buildArchive();
    const mine = `${sound("a", 20)["spl.csv"]}${at(28)},a,x,98\n`;
    await leftover(mine);
    const done = await replaceFailing(zip, text, code);
    assert.deepEqual([done.added, done.rawFilesFailed.map((f) => [f.file, f.keptHere]), done.leftoversSetAside], [["a"], [[`${folder("a")}/spl.csv`, true]], []]);
    assert.deepEqual([await filesIn("a"), await asideOf("a")], [{ "a/spl.csv": mine }, {}]);
    // Once it is out of the way, the same import brings the archive's in.
    await fsp.rm(file("a", "spl.csv"));
    assert.deepEqual([(await replace(zip)).filled, await filesIn("a")], [["a"], { "a/spl.csv": sound("a", 20)["spl.csv"] }]);
  });
}

test("a deleted service's file was moved and the archive's could not be written: it is said to be missing, and the same import brings it in", async (t) => {
  recordConsole(t);
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  const mine = `${sound("a", 20)["spl.csv"]}${at(28)},a,x,98\n`;
  await leftover(mine);
  const done = await onFsCall(["rename"], ["a"], (call) => (call.text.endsWith("-> a/spl.csv") ? Promise.reject(errno("ENOSPC")) : call.act()), () => replace(zip));
  assert.deepEqual([done.rawFilesFailed.map((f) => [f.file, f.keptHere]), done.leftoversSetAside.length, await filesIn("a")], [[[`${folder("a")}/spl.csv`, undefined]], 1, {}]);
  const next = await replace(zip);
  assert.deepEqual([next.filled, next.leftoversSetAside, await filesIn("a"), await asideOf("a")], [["a"], [], { "a/spl.csv": sound("a", 20)["spl.csv"] }, { "only-copy.spl.csv": mine }]);
});

// A's file is set aside with a row more, and T's merged-in file has that row too: only A's own file speaks for it.
test("both kinds in one import: rows set aside from a deleted service are not counted as in it", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const [zip, files] = [await buildArchive(), await filesIn("a", "t")];
  await merged("a", "t");
  const more = `${sound("a", 20)["spl.csv"]}${at(29)},a,x,99\n`;
  await fsp.mkdir(dirOf("a"), { recursive: true });
  await fsp.writeFile(file("a", "spl.csv"), more);
  const [same, longer] = [await fsp.readFile(file("t", "spl.101.csv"), "utf8"), file("t", "spl.102.csv")];
  await fsp.writeFile(longer, `${SPL}${at(29)},a,x,99\n`);
  const done = await replace(zip);
  assert.deepEqual(done.leftoversSetAside.map((f) => [f.file, f.lacking]), [[`${folder("a")}/spl.csv`, 1]]);
  assert.deepEqual([done.mergedFilesSetAside.map((f) => f.file), done.mergedFilesLeft.map((f) => [f.file, f.twice])], [[`${folder("t")}/spl.101.csv`], [[`${folder("t")}/spl.102.csv`, 0]]]);
  assert.deepEqual([await asideOf("a"), await asideOf("t")], [{ "only-copy.spl.csv": more }, { "spl.101.csv": same }]);
  assert.deepEqual(await filesIn("a", "t"), { ...files, "t/spl.102.csv": `${SPL}${at(29)},a,x,99\n` });
});

// The steps docs/data-archive.md gives, "Files set aside".
test("a deleted service's file put back in place of the archive's, then Rebuild: its readings are in the record, each once", async (t) => {
  recordConsole(t);
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  const mine = `${sound("a", 20)["spl.csv"]}${at(24)},a0,x,98\n`;
  await leftover(mine);
  await importArchive(zip, { mode: "skip" });
  await fsp.rename(path.join(setAsideDir("a", DATE), "only-copy.spl.csv"), file("a", "spl.csv"));
  await rebuildServiceRecords("a");
  assert.deepEqual([await filesIn("a"), await asideOf("a")], [{ "a/spl.csv": mine }, {}]);
  assert.equal((await splHistoryStore.get("a"))?.items.find((i) => i.itemId === "a0")?.metrics.dbA?.max, 98);
  // When the archive's file has rows it lacks: deleted, and imported again with Merge, which adds those alone.
  await fsp.writeFile(file("a", "spl.csv"), `${SPL}${at(3)},,x,70\n${at(24)},a0,x,98\n`);
  await deleteServiceRecords("a");
  await importArchive(zip, { mode: "merge" });
  assert.deepEqual((await rowsIn("a")).length, 4);
});

// Each round: random merges of four services, some deleted, imports in any mode, some cut
// off at a random call. No row may be gone from everywhere, and one Replace ends it all.
//
// Not merged: a service that is back while a stopped Replace has not finished its target. The
// new merge takes the place of its mark, so the file still in the old target has no known source.
test("random merges, deletes and stopped imports of one archive: no row is lost, and a Replace leaves every service as the archive has it", { timeout: 115_000 }, async (t) => {
  recordConsole(t);
  let state = 20_260_920;
  const random = (n: number) => (state = (state * 48_271) % 2_147_483_647) % n;
  const keys = ["a", "b", "t", "z"];
  const own = (row: string) => !row.includes(`"at":"${at(3)}"`);
  let [seen, stops] = [0, 0];
  for (let round = 0; round < 15; round++) {
    await clear();
    for (const [i, key] of keys.entries()) await recorded(key, 20 * i);
    const byService = () => Promise.all(keys.map((key) => rowsIn(key)));
    const [zip, rows] = [await buildArchive(), await byService()];
    const did: string[] = [];
    for (let step = 0; step < 7; step++) {
      const [x, y] = [keys[random(4)]!, keys[random(4)]!];
      const act = random(10);
      const halfBack = async () => (await recordsOf(x)).length > 0 && (await mergeMarks()).some((m) => m.source.serviceKey === x);
      if (act < 5 && x !== y && !(await halfBack())) did.push(`merge ${x} ${y} ${(await merge(x, y)).status}`);
      else if (act === 5) did.push(`delete ${x} ${(await deleteServiceRecords(x)).deleted}`);
      else {
        const mode = MODES[random(3)]!;
        let left = random(3) === 0 ? 1_000 : random(60);
        await onFsCall(["mkdir", "open", "rename"], keys, (call) => (left-- > 0 ? call.act() : Promise.reject(errno("EIO"))), () => importArchive(zip, { mode })).catch(() => undefined);
        if (left < 0) stops++;
        did.push(`import ${mode} ${left < 0 ? "stopped" : ""}`);
      }
      const here = new Set(await rowsIn(...keys));
      for (const row of rows.flat().filter(own)) assert.ok(here.has(row), `round ${round}: ${row} is in no folder after ${did.join(", ")}`);
    }
    await replace(zip);
    assert.deepEqual([await byService(), await marksOnDisk()], [rows, []], `round ${round}: ${did.join(", ")}`);
    for (const key of keys) seen += Object.keys(await asideOf(key)).length;
  }
  assert.ok(seen > 40 && stops > 8, `it set ${seen} files aside over ${stops} stops`);
});

// Each round: several archives of different moments, rows added after they were taken,
// deletes and merges, and imports in any mode, a third of them stopped and then run again.
// `holds` follows whose recordings each service's records have, which the page's "it was
// merged into" is about. No service is left out for that untruly, none comes back beside a
// record that has it, and no row goes but one in a file the import writes over.
//
// Not done: merging away a service some other still holds from before (the newer mark takes
// the place of the older), and Merge with an archive that has one its target was undone of.
// SEED and ROUNDS make a longer run of it.
test("random archives in turn: a service is left out as merged exactly while a record here holds it, and no row is lost", { timeout: 900_000 }, async (t) => {
  recordConsole(t);
  let state = Number(process.env.SEED ?? 31_122_026);
  // The high part: the low bits of this kind of generator follow each other.
  const random = (n: number) => Math.floor(((state = (state * 48_271) % 2_147_483_647) / 2_147_483_647) * n);
  const keys = ["a", "b", "t"];
  const rowsOfFile = (text: string) => text.split("\n").slice(1).filter(Boolean);
  const said = { leftOut: 0, back: 0, stops: 0, undone: 0 };
  for (let round = 0; round < Number(process.env.ROUNDS ?? 30); round++) {
    await clear();
    const holds = new Map<string, Set<string>>();
    const archives: { zip: Uint8Array; holds: Map<string, Set<string>>; files: Record<string, string> }[] = [];
    const did: string[] = [];
    let rowsMade = 0;
    const record = async (key: string) => {
      await recorded(key, 20 * keys.indexOf(key), { raw: sound(key, 20 * keys.indexOf(key)), title: `Service ${key} ${rowsMade++}` });
      holds.set(key, new Set([key]));
    };
    const take = async () => void archives.push({ zip: await buildArchive(), holds: new Map([...holds].map(([k, v]) => [k, new Set(v)])), files: await filesIn(...holds.keys()) });
    for (const key of random(2) ? keys : [...keys].reverse()) {
      await record(key);
      await take();
    }
    for (let step = 0; step < 12; step++) {
      const [x, y] = [keys[random(3)]!, keys[random(3)]!];
      const act = random(12);
      const where = () => `round ${round}: ${did.join(", ")}`;
      if (act < 3) {
        if (x === y || !holds.has(x) || !holds.has(y) || [...holds].some(([k, v]) => k !== x && v.has(x))) continue;
        const { status } = await merge(x, y);
        did.push(`merge ${x} ${y} ${status}`);
        if (status !== 200) continue;
        for (const key of holds.get(x)!) holds.get(y)!.add(key);
        holds.delete(x);
      } else if (act === 3 && holds.size > 1) {
        did.push(`delete ${x} ${(await deleteServiceRecords(x)).deleted}`);
        holds.delete(x);
      } else if (act === 4 && holds.has(x)) {
        did.push(`add a row to ${x}`);
        const has = "spl.csv" in Object.fromEntries(Object.keys(await filesIn(x)).map((f) => [path.basename(f), 1]));
        await fsp.mkdir(dirOf(x), { recursive: true });
        await fsp.appendFile(file(x, "spl.csv"), `${has ? "" : "at,itemId,item,dbA\n"}${at(50)},${x},x,${rowsMade++}\n`);
      } else if (act === 5) {
        did.push("export");
        await take();
      } else {
        const n = random(archives.length);
        const [from, mode] = [archives[n]!, [...MODES, "replace" as const][random(4)]!];
        const undoneHere = (await mergeMarks()).filter((m) => m.undone);
        if (mode === "merge" && undoneHere.some((m) => from.holds.get(m.target.serviceKey)?.has(m.source.serviceKey))) continue;
        const [had, before] = [new Set(holds.keys()), await filesIn(...keys)];
        let left = random(3) ? 1_000 : random(15);
        await onFsCall(["mkdir", "open", "rename"], keys, (call) => (left-- > 0 ? call.act() : Promise.reject(errno("EIO"))), () => importArchive(from.zip, { mode })).catch(() => undefined);
        did.push(`import ${n} ${mode}${left < 0 ? " stopped" : ""}`);
        if (left < 0) said.stops++;
        const done = await importArchive(from.zip, { mode });
        assert.deepEqual([done.stoppedServices, done.rawFilesFailed], [[], []], where());
        const out = new Set(done.leftOut.map((l) => l.serviceKey));
        for (const [key, theirs] of from.holds) {
          if (out.has(key)) continue;
          if (!had.has(key) || mode === "replace") holds.set(key, new Set(theirs));
          else if (mode === "merge") for (const k of theirs) holds.get(key)!.add(k);
          if (!had.has(key)) said.back++;
        }
        for (const l of done.leftOut) {
          assert.ok(l.reason === "merged" && holds.get(l.into.serviceKey)?.has(l.serviceKey), `${where()}: ${l.serviceKey} is not in ${l.reason === "merged" ? l.into.serviceKey : l.reason}`);
          said.leftOut++;
        }
        for (const key of from.holds.keys()) if (!had.has(key) && !out.has(key)) assert.deepEqual([...holds].filter(([k, v]) => k !== key && v.has(key)).map(([k]) => k), [], `${where()}: ${key} is back beside it`);
        said.undone += (await mergeMarks()).filter((m) => m.undone).length;
        const here = new Set(Object.values(await filesIn(...keys)).flatMap(rowsOfFile));
        for (const [name, text] of Object.entries(before)) {
          const [key] = name.split("/") as [string];
          if (name in from.files && (mode === "replace" || !had.has(key))) continue;
          for (const row of rowsOfFile(text)) assert.ok(here.has(row), `${where()}: ${row} of ${name} is gone`);
        }
      }
      assert.deepEqual((await Promise.all(keys.map(async (k) => ((await recordsOf(k)).length ? k : "")))).filter(Boolean), keys.filter((k) => holds.has(k)), where());
    }
  }
  assert.ok(said.leftOut > 5 && said.back > 10 && said.stops > 5 && said.undone > 5, JSON.stringify(said));
  if (process.env.SEED) await fsp.writeFile(process.env.OUT ?? "/dev/null", JSON.stringify(said));
});

// The last file of the service: taken for written, it left the records written and nothing
// said, and the next import found the service the archive's already.
for (const mode of ["skip", "replace"] as const) {
  test(`${mode}: a leftover still being compared at the deadline is said, and the next import brings the archive's file in`, async (t) => {
    recordConsole(t);
    const mine = sound("a", 20)["spl.csv"] + `${at(25)},a,x,99\n`;
    await recorded("a", 20, { raw: sound("a", 20) });
    const zip = await buildArchive();
    await deleteServiceRecords("a");
    await fsp.writeFile(file("a", "spl.csv"), mine);
    const saved = holdLimits.importServiceMs;
    t.after(() => void (holdLimits.importServiceMs = saved));
    holdLimits.importServiceMs = 50;
    let waited = 0;
    const first = await onFsCall(["readFile"], ["a"], async (call) => {
      waited++;
      await new Promise((resolve) => setTimeout(resolve, 200));
      return call.act();
    }, () => importArchive(zip, { mode }));
    assert.deepEqual([waited, first.added, first.stoppedServices, await recordsOf("a")], [1, [], ["a"], []]);
    holdLimits.importServiceMs = saved;
    const next = await importArchive(zip, { mode });
    assert.deepEqual([next.added, await filesIn("a"), await asideOf("a")], [["a"], { "a/spl.csv": sound("a", 20)["spl.csv"] }, { "only-copy.spl.csv": mine }]);
  });
}
