// An archive from before a History merge, imported so that both recordings are the
// archive's again. The files the merge had moved into the target are then a second copy
// of what came back, and removeMergedFiles takes them out. It is the one step that
// deletes a raw file, so most of this is about when it must not.
//
// Real files, real stores, the marks file included. A stop between any two of its steps
// is in archive-merge-restart.test.ts.
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-replace-", { home: true });

const { DATE, MARKS, WRITES, at, ctx, dirOf, errno, filesIn: everyFile, marksOnDisk, merge, onFsCall, recorded, recordsOf, rowsIn } = await import("../fixtures/merge-pair.js");
const { buildArchive, importArchive, inspectArchive } = await import("./archive-bundle.js");
const { markOf, mergeMarks, setMark } = await import("./merge-marks.js");
const { holdLimits, sampleArchive } = await import("./sample-archive.js");
const { deleteServiceRecords } = await import("../history-edit.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { splHistoryStore } = await import("../spl-history-store.js");

const KEYS = ["a", "z", "b", "t", "t2"];
const MODES = ["skip", "merge", "replace"] as const;
const stores = [attendanceStore, splHistoryStore, serviceTimelineStore];
beforeEach(async () => {
  for (const m of await mergeMarks()) await setMark(m.source.serviceKey, () => undefined);
  for (const key of KEYS) {
    for (const store of stores) await store.delete(key);
    await fsp.rm(dirOf(key), { recursive: true, force: true });
  }
});

const folder = (key: string) => path.basename(dirOf(key));
const file = (key: string, name: string) => path.join(dirOf(key), name);
/** One raw file each, of three readings: one of its own, and one that every service has twice. */
const sound = (key: string, min: number) => ({ "spl.csv": `at,itemId,item,dbA\n${at(min)},${key},x,80\n${at(3)},,x,70\n${at(3)},,x,70\n` });
/** The raw files: the list of them a merge leaves (`manifest.json`) is read by nothing here. */
const filesIn = async (...keys: string[]) => Object.fromEntries(Object.entries(await everyFile(...keys)).filter(([name]) => name.endsWith(".csv")));
const merged = async (a: string, t: string) => assert.equal((await merge(a, t)).status, 200);
/** Delete the record and leave the raw files, as History's Delete does. */
const deleted = (key: string) => deleteServiceRecords(key);

for (const a of ["a", "z"]) {
  test(`replace: a service merged away here, ${a === "a" ? "before" : "after"} its target in the archive, comes back, and the files the merge moved go: each row once, each file as the archive has it`, async (t) => {
    const said = recordConsole(t);
    await recorded("t", 0, { title: "Morning" });
    await recorded(a, 20, { title: "Fragment" });
    const [zip, files, rows] = [await buildArchive(), await filesIn(a, "t"), [await rowsIn(a), await rowsIn("t")]];
    assert.deepEqual(rows.map((r) => r.length), [8, 8]);
    await merged(a, "t");
    assert.equal((await rowsIn("t")).length, 16);
    // Nothing has come back yet, for this archive or for one made since the merge.
    for (const file of [zip, await buildArchive()]) assert.equal((await inspectArchive(file)).extraCopies, 0);
    for (let run = 0; run < 2; run++) {
      said.lines.length = 0;
      const done = await importArchive(zip, { mode: "replace" });
      assert.deepEqual([done.added, done.replaced, done.leftOut, done.mergedFilesKept, done.rawFilesFailed], [run ? [] : [a], run ? [] : ["t"], [], [], []]);
      assert.deepEqual([await rowsIn(a), await rowsIn("t")], rows, `import ${run + 1}`);
      assert.deepEqual([await filesIn(a, "t"), await marksOnDisk()], [files, []]);
      const removedFiles = [["spl.101", 3], ["spl.102", 1], ["attendance.101", 1], ["events.101", 1], ["baptism.101", 2]]
        .filter(() => run === 0)
        .map(([name, rows]) => ({ file: `${folder("t")}/${name}.csv`, serviceKey: "t", label: "Morning", rows, heldBy: { serviceKey: a, label: "Fragment" } }));
      assert.deepEqual(done.mergedFilesRemoved, removedFiles);
      assert.deepEqual(said.matching("import: removed"), removedFiles.map((f) => `[archive] import: removed ${f.file} (${f.rows} rows), which a merge here had moved in: every row of it is in ${a}, which came back.`));
    }
    // Nothing is left of the merge: the same one can be made again.
    await merged(a, "t");
    assert.deepEqual(await rowsIn("t"), rows.flat().sort());
  });
}

for (const mode of MODES) {
  test(`${mode}: the target was deleted since, so both services are new here: each comes back with its rows once`, async (t) => {
    recordConsole(t);
    await recorded("t", 0);
    await recorded("a", 20);
    const [zip, files] = [await buildArchive(), await filesIn("a", "t")];
    await merged("a", "t");
    await deleted("t");
    const done = await importArchive(zip, { mode });
    assert.deepEqual([done.added.sort(), done.mergedFilesKept, done.leftOut], [["a", "t"], [], []]);
    assert.deepEqual([(await rowsIn("a")).length, (await rowsIn("t")).length], [8, 8]);
    assert.deepEqual([await filesIn("a", "t"), await marksOnDisk()], [files, []]);
  });
}

for (const [what, zipKeys] of [["all three in the archive", ["b", "t", "t2"]], ["the one in the middle not in the archive", ["b", "t2"]]] as const) {
  test(`replace, a chain of merges, ${what}: ${zipKeys.length === 3 ? "each row once, and no mark left" : "the first comes back, and what the second brought stays and is said"}`, async (t) => {
    recordConsole(t);
    await recorded("b", 40, { raw: sound("b", 40) });
    await recorded("t2", 0, { raw: sound("t2", 0) });
    const without = await buildArchive();
    await recorded("t", 20, { raw: sound("t", 20) });
    const zip = zipKeys.length === 3 ? await buildArchive() : without;
    await merged("b", "t");
    await merged("t", "t2");
    assert.equal((await rowsIn("t2")).length, 9);
    const done = await importArchive(zip, { mode: "replace" });
    const counts = await Promise.all(["b", "t", "t2"].map(async (key) => (await rowsIn(key)).length));
    if (zipKeys.length === 3) return assert.deepEqual([counts, done.mergedFilesKept, await marksOnDisk()], [[3, 3, 3], [], []]);
    // T's own three stay in T2: the archive has them nowhere.
    assert.deepEqual([counts, done.mergedFilesKept.length], [[3, 0, 6], 1]);
    assert.deepEqual([...(await marksOnDisk())].sort(), ["b into t: finished", "t into t2: finished"]);
  });
}

/** A merged into T, both exported before it, with `change` made since. `b` is a third one, exported or not. */
interface Case {
  what: string;
  /** The archive, when it is not of both. */
  zip?: () => Promise<Uint8Array>;
  change?: () => Promise<unknown>;
  mode?: (typeof MODES)[number];
  /** Fail this call, as `call.text` says it. */
  fails?: string;
  kept: [file: string, twice: number | null, why: string, reason: string][];
  /** No row of it is its source's, so the mark need not wait for it. */
  notIts?: true;
}
const UNKNOWN = "which recording it came from is not known, or not here as the archive has it";
const COULD_NOT = "it could not be compared or removed, so import the archive again: ";
const NOT_ENOUGH = "a has its rows, but not a copy for each such file";
const addTo = (key: string, name: string, text: string) => () => fsp.appendFile(file(key, name), text);
const CASES: Case[] = [
  {
    what: "its source is nowhere else, being neither here nor in the archive",
    zip: async () => {
      for (const store of stores) await store.delete("a");
      await fsp.rm(dirOf("a"), { recursive: true });
      const without = await buildArchive();
      await recorded("a", 20, { raw: sound("a", 20) });
      return without;
    },
    kept: [["spl.101.csv", 0, "nowhere-else", UNKNOWN]],
  },
  { what: "no mark says where it came from", change: () => setMark("a", () => undefined), kept: [["spl.101.csv", null, "unknown", UNKNOWN]] },
  {
    what: "its source is here, but not as the archive has it",
    change: async () => {
      await deleted("t");
      await recorded("a", 20, { title: "Again", raw: sound("a", 20) });
    },
    mode: "skip",
    kept: [["spl.101.csv", null, "unknown", UNKNOWN]],
  },
  { what: "it has one row that its source has not", change: addTo("t", "spl.101.csv", `${at(9)},a,x,99\n`), kept: [["spl.101.csv", 3, "own-rows", "not every row of it is in a; 3 may show twice"]] },
  { what: "it has one more copy of a row than its source", change: addTo("t", "spl.101.csv", `${at(20)},a,x,80\n`), kept: [["spl.101.csv", 3, "own-rows", "not every row of it is in a; 3 may show twice"]] },
  { what: "a row of it has a cell its source's has not", change: addTo("t", "spl.101.csv", `${at(20)},a,x,80,7\n`), kept: [["spl.101.csv", 3, "own-rows", "not every row of it is in a; 3 may show twice"]] },
  { what: "it ends in half a row", change: addTo("t", "spl.101.csv", `${at(20)},a`), kept: [["spl.101.csv", 3, "own-rows", "not every row of it is in a; 3 may show twice"]] },
  { what: "it has the same cells under other columns", change: async () => fsp.writeFile(file("t", "spl.101.csv"), (await fsp.readFile(file("t", "spl.101.csv"), "utf8")).replace("dbA", "dbC")), notIts: true, kept: [["spl.101.csv", 0, "other-rows", "no row of it is in a"]] },
  { what: "it holds a header alone", change: () => fsp.writeFile(file("t", "spl.101.csv"), "at,itemId,item,dbA\n"), notIts: true, kept: [["spl.101.csv", 0, "other-rows", "no row of it is in a"]] },
  {
    what: "two files of the target would lean on one copy",
    change: () => fsp.copyFile(file("t", "spl.101.csv"), file("t", "spl.102.csv")),
    kept: [["spl.101.csv", 3, "one-copy", NOT_ENOUGH], ["spl.102.csv", 3, "one-copy", NOT_ENOUGH]],
  },
  { what: "its source does not reach the disk", fails: "open a/spl.csv", kept: [["spl.101.csv", null, "failed", `${COULD_NOT}EIO: injected`]] },
  { what: "its source does not read", fails: "readFile a/spl.csv", kept: [["spl.101.csv", null, "failed", `${COULD_NOT}spl.csv in archive folder ${folder("a")} could not be read (EIO)`]] },
  { what: "it does not read", fails: "readFile t/spl.101.csv", kept: [["spl.101.csv", null, "failed", `${COULD_NOT}EIO: injected`]] },
  { what: "it cannot be removed", fails: "rm t/spl.101.csv", kept: [["spl.101.csv", 3, "failed", `${COULD_NOT}EIO: injected`]] },
];
for (const { what, zip: made, change, mode = "replace", fails, notIts, kept } of CASES) {
  test(`a merged-in file stays as it is, and is said, when ${what}`, async (t) => {
    const said = recordConsole(t);
    await recorded("t", 0, { raw: sound("t", 0), title: "Morning" });
    await recorded("a", 20, { raw: sound("a", 20) });
    const zip = await (made ?? buildArchive)();
    await merged("a", "t");
    await change?.();
    const [before, marks] = [await filesIn("t"), await marksOnDisk()];
    let failed = 0;
    const done = await onFsCall(["open", "readFile", "rm"], ["a", "t"], (call) => {
      if (call.text !== fails) return call.act();
      failed++;
      throw errno("EIO");
    }, () => importArchive(zip, { mode }));
    assert.equal(failed > 0, fails !== undefined);
    assert.deepEqual(done.mergedFilesKept, kept.map(([name, twice, why, reason]) => ({ file: `${folder("t")}/${name}`, serviceKey: "t", label: "Morning", twice, why, reason })));
    assert.deepEqual(await filesIn("t"), before);
    assert.deepEqual(await marksOnDisk(), notIts ? [] : marks, "the mark went while a file could still be its source's");
    assert.deepEqual(said.matching("import: kept"), kept.map(([name, , , reason]) => `[archive] import: kept ${folder("t")}/${name}, which a merge here had moved in and the archive does not have: ${reason}`));
    assert.deepEqual([said.matching("import: removed"), done.mergedFilesRemoved], [[], []]);
    // A file that must stay is not offered: that button would do nothing, every time.
    if (!fails) return assert.equal((await inspectArchive(zip)).extraCopies, 0);
    // What failed is settled by the same import again, which the page offers.
    assert.equal((await inspectArchive(zip)).extraCopies, 1);
    const next = await importArchive(zip, { mode });
    assert.deepEqual([next.mergedFilesKept, Object.keys(await filesIn("a", "t")), await marksOnDisk()], [[], ["a/spl.csv", "t/spl.csv"], []]);
    assert.equal((await inspectArchive(zip)).extraCopies, 0);
  });
}

/** A and T back as the archive has them, with T's merged-in file not removed yet: what an import cut short leaves. */
async function cutShort(): Promise<Uint8Array> {
  await recorded("t", 0, { raw: sound("t", 0), title: "Morning" });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await merged("a", "t");
  await importStopped(zip);
  return zip;
}
/** Replace, with T's merged-in file not to be removed. */
const importStopped = (zip: Uint8Array) =>
  onFsCall(["rm"], ["a", "t"], (call) => (call.text === "rm t/spl.101.csv" ? Promise.reject(errno("EIO")) : call.act()), () => importArchive(zip, { mode: "replace" }));

test("the look before an import finds the extra copies the import removes, and changes nothing: no file, no mark, no folder held", async (t) => {
  recordConsole(t);
  const zip = await cutShort();
  const held: string[] = [];
  const before = [await everyFile("a", "t"), await fsp.readFile(MARKS, "utf8")];
  const calls: string[] = [];
  const plan = await onFsCall([...WRITES, "readFile"], ["a", "t"], (call) => {
    calls.push(call.text);
    for (const key of ["a", "t"]) if (sampleArchive.isHeld(ctx(key))) held.push(key);
    return call.act();
  }, () => inspectArchive(zip));
  assert.equal(plan.extraCopies, 1);
  assert.ok(calls.includes("readFile t/spl.101.csv"), "it was not compared");
  assert.deepEqual([calls.filter((c) => !c.startsWith("readFile ")), held], [[], []]);
  assert.deepEqual([await everyFile("a", "t"), await fsp.readFile(MARKS, "utf8")], before);
  const done = await importArchive(zip, { mode: "skip" });
  assert.deepEqual([done.mergedFilesRemoved.length, (await inspectArchive(zip)).extraCopies], [1, 0]);
});

test("what the look found is not trusted by the import: a reading that came since keeps the file", async (t) => {
  recordConsole(t);
  const zip = await cutShort();
  assert.equal((await inspectArchive(zip)).extraCopies, 1);
  await addTo("t", "spl.101.csv", `${at(9)},a,x,99\n`)();
  const done = await importArchive(zip, { mode: "skip" });
  assert.deepEqual([done.mergedFilesRemoved, done.mergedFilesKept.map((k) => k.why), (await rowsIn("t")).length], [[], ["own-rows"], 7]);
});

test("the look lists and reads no folder of a recording no merge joins to another that is back", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  await recorded("b", 40, { raw: sound("b", 40) });
  const readsOf = async (zip: Uint8Array) => {
    const reads: string[] = [];
    await onFsCall(["readdir", "readFile"], ["a", "b", "t"], (call) => {
      if (/ [abt](\/.*csv)?$/.test(call.text)) reads.push(call.text);
      return call.act();
    }, () => inspectArchive(zip));
    return reads.sort();
  };
  const before = await buildArchive();
  assert.deepEqual(await readsOf(before), [], "no merge");
  await merged("a", "t");
  assert.deepEqual(await readsOf(await buildArchive()), [], "the merged-away one is not back");
  await importStopped(before);
  assert.deepEqual([...new Set(await readsOf(before))], ["readFile a/spl.csv", "readFile t/spl.101.csv", "readdir a", "readdir t"], "a and t alone");
});

test("an extra copy whose readings cannot be compared now is not offered, and the log says so", async (t) => {
  const said = recordConsole(t);
  const zip = await cutShort();
  const plan = await onFsCall(["readFile"], ["a", "t"], (call) => (call.text === "readFile a/spl.csv" ? Promise.reject(errno("EIO")) : call.act()), () => inspectArchive(zip));
  assert.equal(plan.extraCopies, 0);
  assert.equal(said.matching("could not tell which spl files are extra copies").length, 1);
});

test("a file with rows of one recording that came back and none of another's is said to be from the first alone", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  await recorded("b", 40, { raw: { "spl.csv": `at,itemId,item,dbA\n${at(40)},b,x,80\n` } });
  const zip = await buildArchive();
  await merged("a", "t");
  await merged("b", "t");
  await addTo("t", "spl.101.csv", `${at(9)},a,x,99\n`)();
  const done = await importArchive(zip, { mode: "replace" });
  assert.deepEqual(done.mergedFilesKept.map((k) => [k.file, k.reason]), [[`${folder("t")}/spl.101.csv`, "not every row of it is in a; 3 may show twice"]]);
  assert.deepEqual(done.mergedFilesRemoved.map((k) => [k.file, k.heldBy.serviceKey]), [[`${folder("t")}/spl.102.csv`, "b"]]);
});

test("two recordings a merge led through each hold a file with the source's rows, and it has one copy: both files stay, and both marks", async (t) => {
  recordConsole(t);
  await recorded("t2", 0, { raw: sound("t2", 0) });
  await recorded("t", 20, { raw: sound("t", 20) });
  await recorded("a", 40, { raw: sound("a", 40) });
  const zip = await buildArchive();
  await merged("a", "t");
  await merged("t", "t2");
  await fsp.mkdir(dirOf("t"), { recursive: true });
  const [mine] = Object.entries(await filesIn("t2")).filter(([, text]) => text.includes(",a,x,80"));
  await fsp.writeFile(file("t", "spl.101.csv"), mine[1]);
  const done = await importArchive(zip, { mode: "replace" });
  assert.deepEqual(done.mergedFilesKept.map((k) => [k.serviceKey, k.twice, k.reason]).sort(), [["t", 3, NOT_ENOUGH], ["t2", 3, NOT_ENOUGH]]);
  assert.deepEqual([(await rowsIn("a")).length, (await rowsIn("t")).length, (await rowsIn("t2")).length], [3, 6, 6]);
  assert.deepEqual((await marksOnDisk()).length, 2);
  assert.equal((await inspectArchive(zip)).extraCopies, 0);
});

// B went into A, and A into T. A's copy of B's rows is itself a file this step may take,
// so nothing may be removed on the strength of it.
test("rows its source has only in a file that may be removed too are not counted on", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await merged("a", "t");
  await setMark("b", () => markOf(ctx("b"), ctx("a"), "finished"));
  const extra = sound("b", 40)["spl.csv"];
  await fsp.mkdir(dirOf("a"), { recursive: true });
  await fsp.writeFile(file("a", "spl.101.csv"), extra);
  await fsp.writeFile(file("t", "spl.102.csv"), extra);
  const done = await importArchive(zip, { mode: "replace" });
  assert.deepEqual(done.mergedFilesKept.map((k) => k.file).sort(), [`${folder("a")}/spl.101.csv`, `${folder("t")}/spl.102.csv`]);
  assert.deepEqual([(await filesIn("a"))["a/spl.101.csv"], (await filesIn("t"))["t/spl.102.csv"]], [extra, extra]);
});

test("a reading taken for either recording while the files are compared and removed waits, and is written once", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await merged("a", "t");
  const during: string[] = [];
  const done = await onFsCall(["rm"], ["a", "t"], async (call) => {
    if (call.text === "rm t/spl.101.csv") {
      for (const key of ["a", "t"]) sampleArchive.recordSpl({ serviceKey: key, serviceDate: DATE }, "late", "x", { dbA: 55 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      during.push("asked", ...Object.values(await filesIn("a", "t")).filter((text) => text.includes("late")));
    }
    return call.act();
  }, () => importArchive(zip, { mode: "replace" }));
  assert.deepEqual(during, ["asked"], "a reading was written into a folder being compared");
  assert.deepEqual(done.mergedFilesKept, []);
  await sampleArchive.flush();
  for (const key of ["a", "t"]) {
    const rows = await rowsIn(key);
    assert.deepEqual([rows.length, rows.filter((r) => r.includes("late")).length], [4, 1]);
  }
});

// B went into T as well, and is not in the archive: its file stays, and so does its mark.
test("a file that has none of a source's rows does not keep that one's mark", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await recorded("b", 40, { raw: { "spl.csv": `at,itemId,item,dbA\n${at(40)},b,x,80\n` } });
  await merged("a", "t");
  await merged("b", "t");
  const done = await importArchive(zip, { mode: "replace" });
  assert.deepEqual(done.mergedFilesKept.map((k) => [k.file, k.twice]), [[`${folder("t")}/spl.102.csv`, 0]]);
  assert.deepEqual([(await rowsIn("a")).length, (await rowsIn("t")).length, await marksOnDisk()], [3, 4, ["b into t: finished"]]);
});

test("the target's folder does not list, or its file is slow to read: nothing goes, and the same import settles it", async (t) => {
  const said = recordConsole(t);
  const saved = holdLimits.importServiceMs;
  t.after(() => void (holdLimits.importServiceMs = saved));
  for (const slow of [false, true]) {
    said.lines.length = 0;
    await recorded("t", 0, { raw: sound("t", 0) });
    await recorded("a", 20, { raw: sound("a", 20) });
    const zip = await buildArchive();
    await merged("a", "t");
    const [before, marks] = [(await filesIn("t"))["t/spl.101.csv"], await marksOnDisk()];
    let written = 0;
    if (slow) holdLimits.importServiceMs = 400;
    const done = await onFsCall(["rename", "readdir", "readFile"], ["a", "t"], async (call) => {
      if (/^rename .* \w+\/spl\.csv$/.test(call.text.replace("-> ", ""))) written++;
      if (written === 2 && !slow && call.text === "readdir t") throw errno("EIO");
      if (slow && call.text === "readFile t/spl.101.csv") await new Promise((resolve) => setTimeout(resolve, 900));
      // Read after the stop, with a row its source has not: another doubt, about a file said already.
      return slow && call.text === "readFile t/spl.101.csv" ? `${String(await call.act())}${at(9)},a,x,99\n` : call.act();
    }, () => importArchive(zip, { mode: "replace" }));
    await new Promise((resolve) => setTimeout(resolve, slow ? 700 : 0)); // what the stop left behind has ended
    assert.equal(said.matching("import: kept").length, slow ? 1 : 0);
    assert.deepEqual(
      done.mergedFilesKept.map((k) => [k.file, k.twice, k.why, k.reason]),
      slow
        ? [[`${folder("t")}/spl.101.csv`, null, "failed", `${COULD_NOT}the disk was too slow to answer`]]
        : [[folder("t"), null, "failed", `its folder could not be listed, so import the archive again: The archive folder ${folder("t")} could not be read (EIO)`]],
    );
    assert.equal(said.matching("could not look for files a merge here had moved into t").length, slow ? 0 : 1);
    assert.deepEqual([(await filesIn("t"))["t/spl.101.csv"], await marksOnDisk()], [before, marks]);
    holdLimits.importServiceMs = saved;
    await importArchive(zip, { mode: "replace" });
    assert.deepEqual([Object.keys(await filesIn("a", "t")), await marksOnDisk()], [["a/spl.csv", "t/spl.csv"], []]);
  }
});

test("the target is left out, being in another merge that is part-way: its files are not looked at", async (t) => {
  const said = recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await merged("a", "t");
  await recorded("b", 40, { raw: sound("b", 40) });
  await setMark("b", () => markOf(ctx("b"), ctx("t"), "started"));
  const before = [await filesIn("a", "b", "t"), await marksOnDisk()];
  const done = await importArchive(zip, { mode: "replace" });
  assert.deepEqual([done.leftOut.map((l) => `${l.serviceKey} ${l.reason}`).sort(), done.mergedFilesKept], [["a merged", "t merging"], []]);
  assert.deepEqual([await filesIn("a", "b", "t"), await marksOnDisk(), said.matching("import: kept")], [...before, []]);
});

test("a merged-in file the archive has too stays, though its source is here with every row of it", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  await merged("a", "t");
  await recorded("a", 20, { raw: sound("a", 20) });
  const [zip, files] = [await buildArchive(), await filesIn("a", "t")];
  const done = await importArchive(zip, { mode: "replace" });
  assert.deepEqual([done.mergedFilesKept, await filesIn("a", "t")], [[], files]);
});

test("each of two went into the other once: a file is not removed on the strength of its own service's rows", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await setMark("a", () => markOf(ctx("a"), ctx("t"), "finished"));
  await setMark("t", () => markOf(ctx("t"), ctx("a"), "finished"));
  await fsp.writeFile(file("a", "spl.101.csv"), sound("a", 20)["spl.csv"]);
  const done = await importArchive(zip, { mode: "replace" });
  assert.deepEqual(done.mergedFilesKept.map((k) => k.file), [`${folder("a")}/spl.101.csv`]);
  assert.equal((await rowsIn("a")).length, 6);
});

for (const mode of MODES) {
  test(`${mode}: a mark left by an import that stopped does not keep its service out once that is deleted in History`, async (t) => {
    recordConsole(t);
    await recorded("t", 0);
    await recorded("a", 20);
    const [zip, rows] = [await buildArchive(), [await rowsIn("a"), await rowsIn("t")]];
    await merged("a", "t");
    await onFsCall(["rename"], ["a", "t"], (call) => (call.text.includes("history-merges") ? Promise.reject(errno("ENOSPC")) : call.act()), () => importArchive(zip, { mode: "replace" }));
    await deleted("a");
    assert.deepEqual([await marksOnDisk(), await recordsOf("a")], [["a into t: finished"], []]);
    const plan = await inspectArchive(zip);
    assert.deepEqual([plan.newServices.map((s) => s.serviceKey), plan.openServices], [["a"], []]);
    const done = await importArchive(zip, { mode });
    assert.deepEqual([done.added, done.leftOut, await marksOnDisk()], [["a"], [], []]);
    assert.deepEqual([await rowsIn("a"), await rowsIn("t")], rows);
  });
}

test("a service merged away with no raw file is left out: its target's records are not the archive's", async (t) => {
  recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: {} });
  const zip = await buildArchive();
  await merged("a", "t");
  const done = await importArchive(zip, { mode: "skip" });
  assert.deepEqual([done.added, done.leftOut.map((l) => `${l.serviceKey} ${l.reason}`)], [[], ["a merged"]]);
});

// T is the archive's again, but still holds A's rows; and in the second, T2 does, further on.
for (const [what, holder] of [["the target", "t"], ["the one that went into", "t2"]] as const) {
  test(`a service deleted in History stays out while ${what} still holds its merged-in file`, async (t) => {
    recordConsole(t);
    await recorded("t", 0, { raw: sound("t", 0) });
    await recorded("t2", 40, { raw: sound("t2", 40) });
    await recorded("a", 20, { raw: sound("a", 20) });
    const zip = await buildArchive();
    await merged("a", "t");
    if (holder === "t2") await merged("t", "t2");
    await onFsCall(["rm"], ["a", "t", "t2"], (call) => (/^rm t2?\/spl/.test(call.text) ? Promise.reject(errno("EIO")) : call.act()), () => importArchive(zip, { mode: "replace" }));
    await deleted("a");
    const before = await filesIn("a", "t", "t2");
    const done = await importArchive(zip, { mode: "skip" });
    assert.deepEqual([done.added, done.leftOut.map((l) => `${l.serviceKey} ${l.reason}`)], [[], ["a merged"]]);
    assert.ok(Object.values(before).some((text) => text.includes(",a,x,80")));
  });
}

test("a mark that could not be saved is said, and the next import of the archive drops it", async (t) => {
  const said = recordConsole(t);
  await recorded("t", 0, { raw: sound("t", 0) });
  await recorded("a", 20, { raw: sound("a", 20) });
  const zip = await buildArchive();
  await merged("a", "t");
  await onFsCall(["rename"], ["a", "t"], (call) => {
    if (call.text.includes("history-merges")) throw errno("ENOSPC");
    return call.act();
  }, () => importArchive(zip, { mode: "replace" }));
  assert.equal(said.matching(/a came back, but the mark of its merge could not be dropped/).length, 1);
  assert.equal((await inspectArchive(zip)).extraCopies, 0, "offered with no file to remove");
  assert.deepEqual([(await rowsIn("a")).length, (await rowsIn("t")).length, await marksOnDisk()], [3, 3, ["a into t: finished"]]);
  await importArchive(zip, { mode: "replace" });
  assert.deepEqual([(await rowsIn("a")).length, (await rowsIn("t")).length, await marksOnDisk()], [3, 3, []]);
  assert.deepEqual([await recordsOf("a"), await recordsOf("t")], [["attendance", "sound", "timeline"], ["attendance", "sound", "timeline"]]);
});
