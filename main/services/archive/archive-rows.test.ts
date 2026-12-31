// archive-rows.test.ts — the order every reader of the raw layer walks rows in, and
// whether one folder's files hold every row of another's.

import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { describe, test, type TestContext } from "node:test";

import { StoreReadError } from "../data-store.js";
import { scratchDir } from "../fixtures/scratch-dir.js";
import { filesAlreadyIn, rowsByTime, type ArchiveRow } from "./archive-rows.js";

const at = (s: number) => new Date(Date.UTC(2026, 8, 27, 11, 0, s)).toISOString();
const r = (id: string, stamp: string): ArchiveRow => ({ at: stamp, id });

test("a row with an unreadable stamp stays after the row it was written after", () => {
  // The old comparator answered 0 for any pair holding the bad stamp, which is
  // not an order: the engine's sort left the readable rows around it unsorted.
  const rows = [r("a", at(5)), r("bad", "2026-09-27T11:0"), r("c", at(1)), r("d", at(2))];
  assert.deepEqual(rowsByTime(rows).map((x) => x.id), ["c", "d", "a", "bad"]);
});

test("unreadable stamps before any readable one stay first, in file order", () => {
  const rows = [r("x", ""), r("y", "nope"), r("b", at(2)), r("a", at(1))];
  assert.deepEqual(rowsByTime(rows).map((x) => x.id), ["x", "y", "a", "b"]);
});

test("rows with one stamp keep the order they were given", () => {
  const rows = [r("1", at(3)), r("2", at(3)), r("3", at(1)), r("4", at(3))];
  assert.deepEqual(rowsByTime(rows).map((x) => x.id), ["3", "1", "2", "4"]);
});

// What a merge asks before it moves anything: which of the source's files the target
// holds already, as a merge stopped by a build that rewrote files left them.
describe("filesAlreadyIn", () => {
  const A = "at,itemId,item,dbA\n2026-10-04T14:00:00.000Z,i1,Song,80\n2026-10-04T14:00:01.000Z,i1,Song,81\n";
  const cases: { name: string; a: string; t: Record<string, string>; already: string[] }[] = [
    { name: "every row is there, in another order", a: A, t: { "spl.csv": "at,itemId,item,dbA\n2026-10-04T14:00:01.000Z,i1,Song,81\n2026-10-04T14:00:00.000Z,i1,Song,80\n" }, already: ["spl.csv"] },
    { name: "every row is there, over two files", a: A, t: { "spl.csv": "at,itemId,item,dbA\n2026-10-04T14:00:01.000Z,i1,Song,81\n", "spl.2.csv": "at,itemId,item,dbA\n2026-10-04T14:00:00.000Z,i1,Song,80\n" }, already: ["spl.csv"] },
    { name: "one row is not there", a: A, t: { "spl.csv": "at,itemId,item,dbA\n2026-10-04T14:00:00.000Z,i1,Song,80\n" }, already: [] },
    { name: "one cell differs", a: A, t: { "spl.csv": A.replace("Song,81", "Song,82") }, already: [] },
    { name: "a row recorded twice is there once", a: "at,dbA\n2026-10-04T14:00:00.000Z,80\n2026-10-04T14:00:00.000Z,80\n", t: { "spl.csv": "at,dbA\n2026-10-04T14:00:00.000Z,80\n" }, already: [] },
    { name: "a row recorded twice is there twice", a: "at,dbA\n2026-10-04T14:00:00.000Z,80\n2026-10-04T14:00:00.000Z,80\n", t: { "spl.csv": "at,dbA\n2026-10-04T14:00:00.000Z,80\n", "spl.3.csv": "at,dbA\n2026-10-04T14:00:00.000Z,80\n" }, already: ["spl.csv"] },
    { name: "its columns were widened and put in another order", a: A, t: { "spl.csv": "at,dbC,dbA,item,itemId\n2026-10-04T14:00:00.000Z,,80,Song,i1\n2026-10-04T14:00:01.000Z,,81,Song,i1\n" }, already: ["spl.csv"] },
    { name: "the same cells under other column names", a: "at,dbA\n2026-10-04T14:00:00.000Z,80\n", t: { "spl.csv": "at,dbC\n2026-10-04T14:00:00.000Z,80\n" }, already: [] },
    { name: "a cell is quoted in one and not the other", a: 'at,item,dbA\n2026-10-04T14:00:00.000Z,"Song",80\n', t: { "spl.csv": "at,item,dbA\n2026-10-04T14:00:00.000Z,Song,80\n" }, already: ["spl.csv"] },
    { name: "a cell holds a comma, a quote and a line end", a: 'at,item,dbA\n2026-10-04T14:00:00.000Z,"a, ""b""\nc",80\n', t: { "spl.csv": 'at,dbA,item\n2026-10-04T14:00:00.000Z,80,"a, ""b""\nc"\n' }, already: ["spl.csv"] },
    // No reader counts a line with no end to it, so it is not a row to look for.
    { name: "its last line is torn", a: `${A}2026-10-04T14:00:02.000Z,i1,So`, t: { "spl.csv": A }, already: ["spl.csv"] },
    { name: "it has a header and one torn line", a: "at,dbA\n2026-10-04T14:00:00.000Z,8", t: { "spl.csv": "at,dbA\n2026-10-04T14:00:00.000Z,80\n" }, already: [] },
    { name: "it has a header and no rows", a: "at,itemId,item,dbA\n", t: { "spl.csv": A }, already: [] },
    { name: "it is empty", a: "", t: { "spl.csv": A }, already: [] },
    { name: "the other holds no file of the kind", a: A, t: { "attendance.csv": "at,attendance\n2026-10-04T14:00:00.000Z,1\n" }, already: [] },
  ];

  async function folders(t: TestContext, a: Record<string, string>, target: Record<string, string>) {
    const root = scratchDir(t);
    for (const [dir, files] of [["a", a], ["t", target]] as const) {
      await fsp.mkdir(path.join(root, dir));
      for (const [name, text] of Object.entries(files)) await fsp.writeFile(path.join(root, dir, name), text);
    }
    return [path.join(root, "a"), path.join(root, "t")] as const;
  }

  for (const c of cases) {
    test(`${c.name}: ${c.already.length ? "it is there" : "it is not"}`, async (t) => {
      const [a, target] = await folders(t, { "spl.csv": c.a }, c.t);
      assert.deepEqual(await filesAlreadyIn(a, target, "spl"), c.already);
    });
  }

  test("names only the files that are there whole", async (t) => {
    const later = "at,dbZ\n2026-10-04T14:00:00.000Z,1\n";
    const [a, target] = await folders(t, { "spl.csv": A, "spl.2.csv": later, "spl.10.csv": A }, { "spl.csv": A + A.slice(A.indexOf("\n") + 1) });
    assert.deepEqual(await filesAlreadyIn(a, target, "spl"), ["spl.csv", "spl.10.csv"]);
  });

  test("a file it cannot read is an error, never an answer from the rest", async (t) => {
    const [a, target] = await folders(t, { "spl.csv": A }, { "spl.csv": A });
    await fsp.mkdir(path.join(target, "spl.2.csv"));
    await assert.rejects(filesAlreadyIn(a, target, "spl"), StoreReadError);
  });

  // A day's sound is 50 MB, and comparing two held every request for five seconds.
  test("lets the server take other work between pieces of a long file", async (t) => {
    const long = "at,dbA\n" + Array.from({ length: 40_001 }, (_, i) => `2026-10-04T14:00:00.000Z,${i}\n`).join("");
    const [a, target] = await folders(t, { "spl.csv": long }, { "spl.csv": long });
    let turns = 0;
    let running = true;
    const tick = () => {
      turns++;
      if (running) setImmediate(tick);
    };
    const real = fsp.readFile;
    t.mock.method(fsp, "readFile", (async (...args: Parameters<typeof real>) => {
      const text = await real(...args);
      turns = 0; // what counts is the comparing, after the last file is in memory
      return text;
    }) as never);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    setImmediate(tick);
    assert.deepEqual(await filesAlreadyIn(a, target, "spl"), ["spl.csv"]);
    running = false;
    assert.ok(turns >= 4, `other work had ${turns} turns while 80,002 rows were compared`);
  });
});
