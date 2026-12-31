// An import of an archive from before a History merge, stopped anywhere and then run
// again: every raw row ends in the one recording the archive has it in.
//
// A stop is one file call failing, before it acts or after, with the import going on; or
// that call, every one after it and every record save failing, which leaves on disk what
// a kill at that call leaves. Real files, real stores, the marks file included.
//
// EVERY_STOP=1 runs every case with every kind of stop, at the reads too (about half an hour):
// for a change to the order of an import's steps. Without it the calls that write are enough.
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { test, type TestContext } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-restart-", { home: true });

const { DATE, WRITES, at, dirOf, errno, marksOnDisk, merge, onFsCall, recorded, recordsOf, rowsIn } = await import("../fixtures/merge-pair.js");
const { exportArchive, importArchive } = await import("./archive-bundle.js");
const { setAsideDir } = await import("./archive-paths.js");
const { mergeMarks, setMark } = await import("./merge-marks.js");
const { holdLimits } = await import("./sample-archive.js");
const { deleteServiceRecords } = await import("../history-edit.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { splHistoryStore } = await import("../spl-history-store.js");

type Mode = "skip" | "merge" | "replace";
const stores = [attendanceStore, splHistoryStore, serviceTimelineStore];
const ALL = ["a", "z", "t", "t2"];
const EVERY = process.env.EVERY_STOP !== undefined;
const CALLS = EVERY ? ([...WRITES, "readFile", "readdir", "lstat"] as const) : WRITES;

/** Six rows: one of its own in each of three files, and in the first two that every service has too, one of them twice. */
const raw = (key: string, min: number) => ({
  "spl.csv": `at,itemId,item,dbA\n${at(min)},${key},x,80\n${at(3)},,x,70\n${at(3)},,x,70\n`,
  "spl.2.csv": `at,itemId,item,dbA,dbC\n${at(min + 1)},${key},x,81,60\n`,
  "attendance.csv": `at,attendance\n${at(min)},${min}\n${at(2)},2\n`,
});

async function clear() {
  for (const m of await mergeMarks()) await setMark(m.source.serviceKey, () => undefined);
  for (const key of ALL) {
    for (const store of stores) await store.delete(key);
    for (const dir of [dirOf(key), setAsideDir(key, DATE)]) await fsp.rm(dir, { recursive: true, force: true });
  }
}

/** The services an archive was made of, before the first was merged into the second, that into the third. */
async function merged(keys: string[], gone = false): Promise<{ zip: Uint8Array; rows: string[][] }> {
  await clear();
  for (const [i, key] of keys.entries()) await recorded(key, (keys.length - 1 - i) * 20, { raw: raw(key, (keys.length - 1 - i) * 20), title: `Service ${key}` });
  const { zip } = await exportArchive();
  const rows = await rowsOf(keys);
  for (const [i, key] of keys.slice(0, -1).entries()) assert.equal((await merge(key, keys[i + 1]!)).status, 200);
  if (gone) await deleteServiceRecords(keys.at(-1)!);
  return { zip, rows };
}
const rowsOf = (keys: string[]) => Promise.all(keys.map((key) => rowsIn(key)));
const recordsOfAll = (keys: string[]) => Promise.all(keys.map((key) => recordsOf(key)));

/** What an import of these does once the last file is set aside. */
const LAST_STEPS = (keys: string[]) => {
  const target = keys.at(-1)!;
  const mark = ["open .history-merges", "rename .history-merges"];
  return [`open archive-set-aside/${DATE}_${target}`, "open archive-set-aside", `open ${target}`, ...keys.slice(1).flatMap(() => mark), ...stores.map(() => `save ${target}`)];
};

interface Stop {
  /** The number of the call that fails; a record save counts. */
  n: number;
  /** It is made, and then fails. */
  land?: boolean;
  /** So does everything after it. */
  dead?: boolean;
}
/** One import. Returns the calls it made. */
async function run(t: TestContext, zip: Uint8Array, mode: Mode, keys: string[], stop?: Stop): Promise<string[]> {
  const calls: string[] = [];
  const step = async (text: string, act: () => Promise<unknown>) => {
    const here = calls.push(text) - 1;
    if (!stop || here < stop.n || (here > stop.n && !stop.dead)) return act();
    if (here === stop.n && stop.land) await act().then((r) => (r as { close?: () => Promise<void> } | undefined)?.close?.());
    throw errno("EIO");
  };
  const mocks = stores.map((store) => {
    const real = store.upsert.bind(store) as (r: unknown) => Promise<void>;
    return t.mock.method(store, "upsert", ((r: { serviceKey: string }) => step(`save ${r.serviceKey}`, () => real(r))) as never);
  });
  try {
    await onFsCall([...CALLS], keys, (call) => step(call.text, call.act), () => importArchive(zip, { mode })).catch((err: unknown) => {
      if (!stop) throw err;
    });
  } finally {
    for (const m of mocks) m.mock.restore();
  }
  return calls;
}
const killsOf = (calls: string[]): Stop[] => calls.map((_, n) => ({ n, dead: true }));
const failuresOf = (calls: string[]): Stop[] => calls.flatMap((_, n) => [{ n }, { n, land: true }]);

for (const { what, keys, mode, gone = false, short } of [
  { what: "a target that is here, after its source in the archive", keys: ["a", "t"], mode: "replace", short: "kills and failures" },
  { what: "a target that is here, before its source in the archive", keys: ["z", "t"], mode: "replace" },
  { what: "a chain of two merges", keys: ["a", "t", "t2"], mode: "replace", short: "kills" },
  { what: "a target deleted since", keys: ["a", "t"], mode: "skip", gone: true, short: "kills" },
  { what: "a target deleted since", keys: ["a", "t"], mode: "merge", gone: true, short: "kills" },
  { what: "a target deleted since", keys: ["a", "t"], mode: "replace", gone: true },
  { what: "a chain of two merges, its end deleted since", keys: ["a", "t", "t2"], mode: "skip", gone: true },
] as { what: string; keys: string[]; mode: Mode; gone?: boolean; /** What the short run does of it. */ short?: "kills" | "kills and failures" }[]) {
  if (!short && !EVERY) continue;
  test(`${mode}, ${what}: stopped at any file call or record save, the same import again leaves each row in its own recording`, { timeout: 900_000 }, async (t) => {
    const said = recordConsole(t);
    const first = await merged(keys, gone);
    assert.deepEqual(first.rows.map((r) => r.length), keys.map(() => 6));
    const calls = await run(t, first.zip, mode, keys);
    assert.deepEqual([await rowsOf(keys), await marksOnDisk()], [first.rows, []], "never stopped");
    // The files leave, the folders are on disk, the marks go, and the target's records are last.
    const steps = calls.filter((c) => !/^(readFile|readdir|lstat) /.test(c)).map((c) => c.replace(/\.json.*/, ""));
    const moves = steps.filter((c) => c.startsWith("rename ") && c.includes("archive-set-aside"));
    assert.equal(moves.length, keys.length === 2 ? 3 : 6);
    assert.deepEqual(steps.slice(steps.lastIndexOf(moves.at(-1)!) + 1), LAST_STEPS(keys));
    // Before the first leaves, the folder of the one that is back is on disk.
    const untilThen = steps.slice(0, steps.indexOf(moves[0]!));
    assert.ok(untilThen.lastIndexOf("open archive") > untilThen.lastIndexOf(`save ${keys[0]}`), untilThen.join("\n"));

    for (const stop of [...killsOf(calls), ...(EVERY || short !== "kills" ? failuresOf(calls) : [])]) {
      const { zip, rows } = await merged(keys, gone);
      said.lines.length = 0;
      await run(t, zip, mode, keys, stop);
      await importArchive(zip, { mode });
      assert.deepEqual([await rowsOf(keys), await marksOnDisk()], [rows, []], `${calls[stop.n]} ${JSON.stringify(stop)}`);
      // Under Keep mine a service left with some of its records is one that differs, and stays as it is.
      if (mode !== "skip") assert.deepEqual((await recordsOfAll(keys)).map((r) => r.length), keys.map(() => 3));
    }
  });
}

// Keep mine and Merge do not set the target back, so what the stopped Replace had not done
// waits for the next Replace: until then rows can be in both, and none is in neither.
for (const other of ["skip", "merge"] as const) {
  test(`replace, stopped at any file call or record save, then ${other}: no row is gone, and the next Replace ends it`, { timeout: 900_000 }, async (t) => {
    recordConsole(t);
    const keys = ["a", "t"];
    const calls = await run(t, (await merged(keys)).zip, "replace", keys);
    for (const stop of killsOf(calls)) {
      const { zip, rows } = await merged(keys);
      const where = `${calls[stop.n]} ${JSON.stringify(stop)}`;
      await run(t, zip, "replace", keys, stop);
      await importArchive(zip, { mode: other });
      const here = (await rowsOf(keys)).flat();
      for (const row of rows.flat()) assert.ok(here.filter((x) => x === row).length >= rows.flat().filter((x) => x === row).length, `${where}: ${row} is gone`);
      await importArchive(zip, { mode: "replace" });
      assert.deepEqual([await rowsOf(keys), await marksOnDisk()], [rows, []], where);
    }
  });
}

/** One merged away whose target an import has set back since, and what the archive that brings it back has. */
const UNDONE = {
  "its target set back by an archive without it": async () => {
    await clear();
    await recorded("t", 0, { raw: raw("t", 0) });
    const alone = (await exportArchive()).zip;
    await recorded("a", 20, { raw: raw("a", 20) });
    const [{ zip }, rows] = [await exportArchive(), await rowsOf(["a", "t"])];
    await merge("a", "t");
    await importArchive(alone, { mode: "replace" });
    return { zip, rows, marks: [] as string[] };
  },
  "a file with a row of its own left in its target, and deleted once back": async () => {
    await clear();
    await recorded("t", 0, { raw: raw("t", 0) });
    await recorded("a", 20, { raw: raw("a", 20) });
    const [{ zip }, [a]] = [await exportArchive(), await rowsOf(["a"])];
    await fsp.appendFile(`${dirOf("a")}/spl.csv`, `${at(29)},a,x,99\n`);
    await merge("a", "t");
    await importArchive(zip, { mode: "replace" });
    await deleteServiceRecords("a");
    await fsp.rm(dirOf("a"), { recursive: true });
    return { zip, rows: [a!, await rowsIn("t")], marks: ["a into t: finished"] };
  },
};
for (const [what, setUp] of Object.entries(UNDONE)) {
  for (const mode of ["skip", "merge", "replace"] as const) {
    if (!EVERY && mode === "replace") continue;
    test(`${mode}, ${what}: stopped at any file call or record save, the same import again brings it back whole`, { timeout: 900_000 }, async (t) => {
      const said = recordConsole(t);
      const keys = ["a", "t"];
      const calls = await run(t, (await setUp()).zip, mode, keys);
      // Its records are what comes last, and none of its target's is written.
      assert.deepEqual([calls.slice(-3), calls.filter((c) => c === "save t")], [["save a", "save a", "save a"], []]);
      for (const stop of [...killsOf(calls), ...failuresOf(calls)]) {
        const { zip, rows, marks } = await setUp();
        said.lines.length = 0;
        const where = `${calls[stop.n]} ${JSON.stringify(stop)}`;
        const before = (await rowsOf(keys)).flat();
        await run(t, zip, mode, keys, stop);
        const here = (await rowsOf(keys)).flat();
        for (const row of before) assert.ok(here.includes(row), `${where}: ${row} is gone`);
        await importArchive(zip, { mode });
        assert.deepEqual([await rowsOf(keys), await marksOnDisk()], [rows, marks], where);
        if (mode !== "skip") assert.equal((await recordsOf("a")).length, 3, where);
      }
    });
  }
}

// Under Merge its file here is added to, never moved.
for (const mode of ["skip", "replace"] as const) {
  test(`${mode}, a deleted service with rows recorded since the archive: stopped at any file call or record save, no row is gone, and the same import again ends it`, { timeout: 900_000 }, async (t) => {
    recordConsole(t);
    const since = { "spl.csv": `${at(29)},a,x,99`, "attendance.csv": `${at(29)},9` };
    const setUp = async () => {
      await clear();
      await recorded("a", 20, { raw: raw("a", 20) });
      const [{ zip }, rows] = [await exportArchive(), await rowsIn("a")];
      for (const [name, row] of Object.entries(since)) await fsp.appendFile(`${dirOf("a")}/${name}`, `${row}\n`);
      await deleteServiceRecords("a");
      return { zip, rows };
    };
    const linesIn = async (dir: string) => {
      const names = await fsp.readdir(dir).catch(() => [] as string[]);
      return (await Promise.all(names.map(async (name) => (await fsp.readFile(`${dir}/${name}`, "utf8")).split("\n").slice(1).filter(Boolean)))).flat();
    };
    const aside = () => linesIn(setAsideDir("a", DATE));
    const first = await setUp();
    const own = await linesIn(dirOf("a"));
    const calls = await run(t, first.zip, mode, ["a"]);
    assert.deepEqual([await rowsIn("a"), (await aside()).length], [first.rows, 7], "never stopped");
    // The new name is on disk before the archive's file takes the old one.
    const steps = calls.filter((c) => !/^(readFile|readdir|lstat) /.test(c));
    const moved = steps.findIndex((c) => c.startsWith("rename a/spl.csv -> archive-set-aside/"));
    assert.deepEqual(steps.slice(moved + 1, moved + 4), [`open archive-set-aside/${DATE}_a`, "open archive-set-aside", "open a"]);
    assert.ok(steps.findIndex((c) => c.endsWith("-> a/spl.csv")) > moved + 3);

    for (const stop of [...killsOf(calls), ...failuresOf(calls)]) {
      const { zip, rows } = await setUp();
      const where = `${calls[stop.n]} ${JSON.stringify(stop)}`;
      await run(t, zip, mode, ["a"], stop);
      const noneGone = async () => {
        const here = [...(await linesIn(dirOf("a"))), ...(await aside())];
        for (const row of own) assert.ok(here.filter((x) => x === row).length >= own.filter((x) => x === row).length, `${where}: ${row} is gone`);
      };
      await noneGone();
      if (stop.dead && calls.slice(stop.n).includes("save a") && !calls.slice(0, stop.n).includes("save a")) assert.deepEqual(await recordsOf("a"), [], where);
      await importArchive(zip, { mode });
      await noneGone();
      // A file that failed to move alone keeps its place, and is said (rawFilesFailed).
      if (stop.dead) assert.deepEqual([await rowsIn("a"), (await aside()).length], [rows, 7], where);
      if (mode !== "skip") assert.equal((await recordsOf("a")).length, 3, where);
    }
  });
}

test("replace, by an archive without the service merged away: stopped at any file call or record save, the same import again leaves that one free to come back", { timeout: 900_000 }, async (t) => {
  recordConsole(t);
  const setUp = async () => {
    await clear();
    await recorded("t", 0, { raw: raw("t", 0) });
    const alone = (await exportArchive()).zip;
    await recorded("a", 20, { raw: raw("a", 20) });
    const [{ zip }, rows] = [await exportArchive(), await rowsOf(["a", "t"])];
    await merge("a", "t");
    return { alone, zip, rows };
  };
  const calls = await run(t, (await setUp()).alone, "replace", ["a", "t"]);
  for (const stop of [...killsOf(calls), ...failuresOf(calls)]) {
    const { alone, zip, rows } = await setUp();
    await run(t, alone, "replace", ["a", "t"], stop);
    await importArchive(alone, { mode: "replace" });
    await importArchive(zip, { mode: "skip" });
    assert.deepEqual([await rowsOf(["a", "t"]), await marksOnDisk()], [rows, []], `${calls[stop.n]} ${JSON.stringify(stop)}`);
  }
});

test("a merge that changed nothing in its target's records: an import in any mode writes nothing, wherever it is stopped", { timeout: 900_000 }, async (t) => {
  recordConsole(t);
  await clear();
  await recorded("t", 0, { raw: raw("t", 0) });
  await recorded("a", 2, { raw: raw("a", 2) });
  await serviceTimelineStore.upsert({ ...(await serviceTimelineStore.get("a"))!, items: [], endedAt: at(3) });
  for (const store of [splHistoryStore, attendanceStore]) await store.delete("a");
  const { zip } = await exportArchive();
  assert.equal((await merge("a", "t")).status, 200);
  const state = async () => [await rowsOf(["a", "t"]), await recordsOfAll(["a", "t"]), await marksOnDisk()];
  const before = await state();
  for (const mode of ["skip", "merge", "replace"] as const) {
    const calls = await run(t, zip, mode, ["a", "t"]);
    assert.deepEqual([calls.filter((c) => !/^(readFile|readdir|lstat) /.test(c)), await state()], [[], before]);
    for (const stop of killsOf(calls)) {
      await run(t, zip, mode, ["a", "t"], stop);
      assert.deepEqual(await state(), before);
    }
  }
});

// The deadline stops the raw files alone, and a service with none in the archive has its
// records written all the same. Set back without the one that comes back, it would be the
// archive's already on the next import, and that one left out for good.
test("replace, stopped at its deadline on the service that comes back: its target, with no raw file in the archive, waits for the next import too", async (t) => {
  recordConsole(t);
  await clear();
  await recorded("t", 0, { raw: {} });
  await recorded("a", 20, { raw: raw("a", 20) });
  const { zip } = await exportArchive();
  assert.equal((await merge("a", "t")).status, 200);
  const saved = holdLimits.importServiceMs;
  t.after(() => void (holdLimits.importServiceMs = saved));
  holdLimits.importServiceMs = 50;
  let waited = 0;
  const first = await onFsCall(["mkdir"], ["a"], async (call) => {
    if (waited++ === 0) await new Promise((resolve) => setTimeout(resolve, 200));
    return call.act();
  }, () => importArchive(zip, { mode: "replace" }));
  assert.deepEqual([waited > 0, first.added, first.replaced, first.stoppedServices.sort()], [true, [], [], ["a", "t"]]);
  assert.deepEqual((await serviceTimelineStore.get("t"))?.items.map((i) => i.itemId), ["t0", "a0"], "T was set back without A");
  holdLimits.importServiceMs = saved;
  const next = await importArchive(zip, { mode: "replace" });
  assert.deepEqual([next.added, next.replaced], [["a"], ["t"]]);
  assert.deepEqual((await rowsOf(["a", "t"])).map((r) => r.length), [6, 0]);
});
