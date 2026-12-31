// The marks file, history-merges.json (merge-marks.ts): a lock and a memory, and never
// what decides which file a merge moves. So a merge stopped part-way finishes with the file
// damaged in any way, a mark nobody can finish locks nothing for good, and while the file
// cannot be read nothing that a mark could forbid goes ahead.
//
// The file is read once a start, so a damaged one is met by a server started on it: each
// of those cases is three processes (fixtures/merge-child.ts).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { describe, test } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { mergeChild } from "../fixtures/merge-child-run.js";
import { scratchDir } from "../fixtures/scratch-dir.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-marks-", { home: true });

const { MARKS, dirOf, errno, filesIn, marksOnDisk, merge, onFsCall, recorded, recordsOf, rowsIn } = await import("../fixtures/merge-pair.js");
const { partWayServices, sayPartWayMerges } = await import("./merge-marks.js");
const { holdLimits } = await import("./sample-archive.js");
const { deleteServiceRecords, rebuildServiceBaptisms } = await import("../history-edit.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { splHistoryStore } = await import("../spl-history-store.js");

const STOP = "rename a/attendance.csv -> t/attendance.101.csv";
const NOT_READ = "history-merges.json could not be read, so History takes no merge, delete, rebuild or import until it can be and the server has been restarted (EIO)";

describe("a merge stopped part-way, and the marks file damaged before the next start", { concurrency: 4, timeout: 180_000 }, () => {
  const damage: { name: string; to: (file: string) => void; said: RegExp; aside: boolean }[] = [
    { name: "torn", to: (f) => fs.writeFileSync(f, fs.readFileSync(f, "utf8").slice(0, 60)), said: /^\[data-store\].*history-merges\.json/, aside: true },
    { name: "empty", to: (f) => fs.writeFileSync(f, ""), said: /^\[data-store\].*history-merges\.json/, aside: true },
    { name: "another shape", to: (f) => fs.writeFileSync(f, '{"a":"t"}'), said: /^\[data-store\].*history-merges\.json/, aside: true },
    { name: "a list of what is not a merge", to: (f) => fs.writeFileSync(f, '[7,{"source":"a","target":"t","state":"started"}]'), said: /^\[archive\].*not a merge/, aside: false },
    { name: "gone", to: (f) => fs.rmSync(f), said: /^\[archive\] merge a -> t: moved/, aside: false },
  ];
  for (const d of damage) {
    test(`${d.name}: Merge again moves what is left, and every row is there once`, async (t) => {
      const data = scratchDir(t);
      const seeded = (await mergeChild(data, ["record"]))!;
      const want = [...seeded.rows.a, ...seeded.rows.t].sort();
      const stop = (await mergeChild(data, ["merge", STOP, "fail"]))!;
      assert.deepEqual([stop.hit, stop.answer.status], [true, 500]);
      d.to(path.join(data, "history-merges.json"));
      const next = (await mergeChild(data, ["next"]))!;
      assert.equal(next.answer.status, 200, next.answer.message);
      assert.deepEqual(next.rows, { a: [], t: want });
      assert.deepEqual(next.marks.filter((m: string) => !m.startsWith("undefined")).at(-1), "a into t: finished");
      assert.ok(next.lines.some((l) => d.said.test(l)), next.lines.join("\n"));
      assert.equal(fs.readdirSync(data).filter((n) => n.startsWith("history-merges.json.corrupt-")).length, d.aside ? 1 : 0);
    });
  }

  test("not readable: everything a mark could forbid is refused until a restart, by name; an export goes ahead; then the merge finishes", async (t) => {
    const data = scratchDir(t);
    const seeded = (await mergeChild(data, ["record"]))!;
    const want = [...seeded.rows.a, ...seeded.rows.t].sort();
    await mergeChild(data, ["merge", STOP, "fail"]);
    const down = (await mergeChild(data, ["next", "unreadable"]))!;
    const all = Object.fromEntries(["merge", "merge again", "delete", "rebuild", "baptism rebuild", "import, keep mine", "import, merge", "import, replace"].map((k) => [k, `503 ${NOT_READ}`]));
    assert.deepEqual(down.refused, { ...all, findings: [`it may hold a merge that is part-way: ${NOT_READ}`], resumedAsStored: true });
    assert.deepEqual(down.after, all, "the file reads again, and no save to it is taken before a restart");
    assert.equal(down.unchanged, true, "a raw file or the marks file changed");
    assert.ok(down.lines.some((l) => l.includes("[data-store] history-merges.json could not be read (EIO)")), down.lines.join("\n"));
    const next = (await mergeChild(data, ["next"]))!;
    assert.equal(next.answer.status, 200, next.answer.message);
    assert.deepEqual(next.rows, { a: [], t: want });
  });
});

/** A merge of `a` into `t` stopped once its sound had moved; `raw` false: once everything had, at A's folder. */
async function stopped(a: string, t: string, raw = true): Promise<void> {
  await recorded(t, 0);
  await recorded(a, 20);
  const answer = await onFsCall(["rename", "rmdir"], [a, t], async (call) => {
    if (call.text === (raw ? `rename ${a}/attendance.csv -> ${t}/attendance.101.csv` : `rmdir ${a}`)) throw errno("EIO");
    return call.act();
  }, () => merge(a, t));
  assert.equal(answer.status, 500, "setup: the merge was to stop");
}
const drop = async (key: string) => {
  for (const store of [attendanceStore, splHistoryStore, serviceTimelineStore]) await store.delete(key);
};

for (const c of [
  { name: "A has no record, and files left", lost: "a", raw: true, after: undefined, says: "its mark is dropped, and attendance.csv, events.csv, baptism.csv stay in 2026-09-20_d0a" },
  { name: "T has no record", lost: "t", raw: true, after: undefined, says: "its mark is dropped, and attendance.csv, events.csv, baptism.csv stay in 2026-09-20_d1a" },
  { name: "A has no record, and every file had moved", lost: "a", raw: false, after: "finished", says: "every raw file had moved, so it is marked finished" },
].map((c, i) => ({ ...c, i }))) {
  test(`a merge nobody can finish (${c.name}) is settled when next asked, no recorded file is touched, and nothing stays locked`, async (t) => {
    const said = recordConsole(t);
    const [a, into] = [`d${c.i}a`, `d${c.i}t`];
    await stopped(a, into, c.raw);
    assert.deepEqual([...(await partWayServices())], [a, into], "setup: both were locked");
    await drop(c.lost === "a" ? a : into);
    const files = await filesIn(a, into);
    await sayPartWayMerges();
    assert.deepEqual([...(await partWayServices())], []);
    assert.deepEqual((await marksOnDisk()).filter((m) => m.startsWith(a)), c.after ? [`${a} into ${into}: ${c.after}`] : []);
    assert.deepEqual(await filesIn(a, into), files);
    assert.deepEqual(said.matching("cannot be finished"), [`[archive] the merge of ${a} into ${into} cannot be finished, as one of them has no record any more: ${c.says}`]);
    assert.deepEqual(said.matching("stopped part-way. Press"), [], "a merge nobody can finish was offered again");
  });
}

test("a record that cannot be read is not a record that is gone: the merge stays part-way", async (t) => {
  const said = recordConsole(t);
  await stopped("ua", "ut");
  await drop("ua");
  const failed = t.mock.method(splHistoryStore, "unreadable", () => errno("EIO"));
  assert.deepEqual([...(await partWayServices())], ["ua", "ut"]);
  assert.deepEqual(said.matching("stays part-way"), ["[archive] the merge of ua into ut stays part-way: EIO: injected"]);
  failed.mock.restore();
  assert.deepEqual([...(await partWayServices())], []);
});

// The sound recorder and the import preview ask outside the History edits' queue, so a
// merge can begin while one of them is still listing the folder of a dead merge.
test("a dead merge settled by a slow reader leaves the mark of a merge that began meanwhile", async (t) => {
  recordConsole(t);
  await stopped("qa", "qt");
  await drop("qt");
  await recorded("qu", 40);
  const want = await rowsIn("qa", "qu");
  let listed!: () => void, go!: () => void;
  const [listing, gate] = [new Promise<void>((resolve) => (listed = resolve)), new Promise<void>((resolve) => (go = resolve))];
  let reader: Promise<Set<string>> | undefined;
  let held = 0;
  const answer = await onFsCall(["readdir", "rename"], ["qa", "qu"], async (call) => {
    if (call.text === "readdir qa" && held++ === 0) {
      const names = await call.act();
      listed();
      await gate;
      return names;
    }
    if (call.text !== "rename qa/events.csv -> qu/events.101.csv") return call.act();
    // The merge has its mark on and one file moved. The reader ends now, and then the merge stops.
    go();
    await reader;
    throw errno("EIO");
  }, async () => {
    reader = partWayServices();
    await listing;
    return merge("qa", "qu");
  });
  assert.deepEqual([answer.status, answer.moved, held > 1], [500, ["attendance"], true], answer.message);
  assert.deepEqual((await marksOnDisk()).filter((m) => m.startsWith("qa")), ["qa into qu: started"]);
  await assert.rejects(deleteServiceRecords("qa"), /is part-way through being merged into/);
  assert.equal((await merge("qa", "qu")).status, 200);
  assert.deepEqual(await rowsIn("qu"), want);
});

test("a settled mark the disk will not save locks nothing, and is settled again", async (t) => {
  const said = recordConsole(t);
  await stopped("sa", "st");
  await drop("sa");
  await onFsCall(["rename"], [], async () => Promise.reject(errno("ENOSPC")), async () => {
    assert.deepEqual([...(await partWayServices())], []);
    await rebuildServiceBaptisms("st");
  });
  assert.equal(said.matching("[archive] that could not be saved to history-merges.json: ENOSPC").length, 2, said.text().join("\n"));
  assert.deepEqual((await marksOnDisk()).filter((m) => m.startsWith("sa")), ["sa into st: started"]);
  await partWayServices();
  assert.deepEqual((await marksOnDisk()).filter((m) => m.startsWith("sa")), []);
});

// The mark's save can land and still answer with an error. The store then has no mark, and
// one left on disk alone would lock both recordings from the next start on.
test("a mark that landed though its save failed is taken off the disk too: the merge moved nothing", async (t) => {
  recordConsole(t);
  await recorded("wt", 0);
  await recorded("wa", 20);
  const files = await filesIn("wa", "wt");
  let saves = 0;
  const answer = await onFsCall(["rename"], [], async (call) => {
    await call.act();
    if (++saves === 1) throw errno("EIO");
  }, () => merge("wa", "wt"));
  assert.deepEqual([answer.status, saves], [500, 2]);
  assert.deepEqual((await marksOnDisk()).filter((m) => m.startsWith("wa")), []);
  assert.deepEqual(await filesIn("wa", "wt"), files);
});

test("a finished merge whose mark could not be saved as finished is done, and the next merge into T goes ahead", async (t) => {
  const said = recordConsole(t);
  await recorded("ft", 0);
  await recorded("fa", 20);
  await recorded("fb", 40);
  const want = await rowsIn("fa", "fb", "ft");
  let saves = 0;
  const first = await onFsCall(["rename"], [], async (call) => (++saves === 2 ? Promise.reject(errno("ENOSPC")) : call.act()), () => merge("fa", "ft"));
  assert.deepEqual([first.status, saves], [200, 2]);
  assert.equal(said.matching("[archive] merge fa -> ft: done, but its mark could not be saved as finished: ENOSPC").length, 1);
  assert.equal((await merge("fb", "ft")).status, 200);
  assert.deepEqual(await rowsIn("ft"), want);
  assert.deepEqual((await marksOnDisk()).slice(-2), ["fa into ft: finished", "fb into ft: finished"]);
});

// A recording merged away and brought back by an import keeps its finished mark until a
// merge of it goes further than its first check.
for (const c of [
  { name: "stops at the 8 s limit while it still reads", names: ["readdir"] as const, at: (a: string) => `readdir ${a}`, status: 503 },
  { name: "cannot move its first file", names: ["rename"] as const, at: (a: string, into: string) => `rename ${a}/spl.csv -> ${into}/spl.103.csv`, status: 500 },
].map((c, i) => ({ ...c, i }))) {
  test(`a merge of a recording that came back, which ${c.name}, leaves the finished mark it had`, async (t) => {
    recordConsole(t);
    const [a, into] = [`r${c.i}a`, `r${c.i}t`];
    await recorded(into, 0);
    await recorded(a, 20);
    assert.equal((await merge(a, into)).status, 200);
    await recorded(a, 40);
    const [marks, files] = [await fsp.readFile(MARKS, "utf8"), await filesIn(a, into)];
    const saved = holdLimits.mergeStartMs;
    if (c.status === 503) holdLimits.mergeStartMs = 200;
    t.after(() => void (holdLimits.mergeStartMs = saved));
    let fired = 0;
    const answer = await onFsCall([...c.names], [a, into], async (call) => {
      if (call.text !== c.at(a, into) || fired++) return call.act();
      if (c.status === 500) throw errno("EACCES");
      await new Promise((resolve) => setTimeout(resolve, 500));
      return call.act();
    }, async () => {
      const out = await merge(a, into);
      await new Promise((resolve) => setTimeout(resolve, 600)); // the stopped merge's own read comes back, and must find nothing to undo
      return out;
    });
    assert.deepEqual([answer.status, fired > 0], [c.status, true], answer.message);
    assert.deepEqual(JSON.parse(await fsp.readFile(MARKS, "utf8")), JSON.parse(marks));
    assert.deepEqual(await filesIn(a, into), files);
    assert.deepEqual([...(await partWayServices())], []);
  });
}

// The sound recorder asks when it takes a recording up again, whatever has its turn. In a
// merge A's records go before its mark is finished, so for a moment nobody could finish it.
test("asked in the middle of a merge, after A's last record went, it only does what the merge was about to", async (t) => {
  recordConsole(t);
  await recorded("lt", 0);
  await recorded("la", 20);
  const want = await rowsIn("la", "lt");
  const real = serviceTimelineStore.delete.bind(serviceTimelineStore);
  let asked = 0;
  t.mock.method(serviceTimelineStore, "delete", async (key: string) => {
    const out = await real(key);
    asked++;
    assert.deepEqual([...(await partWayServices())], []);
    return out;
  });
  assert.equal((await merge("la", "lt")).status, 200);
  assert.equal(asked, 1, "the hook never fired");
  assert.deepEqual([await rowsIn("lt"), await recordsOf("la"), (await marksOnDisk()).at(-1)], [want, [], "la into lt: finished"]);
  await deleteServiceRecords("lt");
  assert.deepEqual([await recordsOf("lt"), await filesIn("la")], [[], {}]);
});

// The last try's reason is shown to anyone on the LAN and kept in the file.
test("the reason kept with a mark holds no path of this server and no credential", async (t) => {
  recordConsole(t);
  await recorded("pt", 0);
  await recorded("pa", 20);
  const secret = "hunter2";
  const m = t.mock.method(attendanceStore, "upsert", async () => {
    throw new Error(`could not write ${path.join(dirOf("pt"), "attendance.csv")} for https://user:${secret}@host.example/x?token=${secret}`);
  });
  const answer = await merge("pa", "pt");
  m.mock.restore();
  assert.equal(answer.status, 500);
  const { stopped: kept } = (JSON.parse(await fsp.readFile(MARKS, "utf8")) as { source: { serviceKey: string }; stopped?: string }[]).at(-1)!;
  assert.match(kept ?? "", /^could not write /);
  assert.doesNotMatch(kept!, new RegExp(`${secret}|${path.sep}archive${path.sep}|${process.env.STAGE_UTILITY_DATA}`));
});
