// A merge stopped by a build that rewrote files (v1.33 and older) left a kind of raw row
// in both folders, and moving A's file into T would double it. Before a merge moves
// anything it asks whether T holds every row of one of A's files, and refuses if so.
// What that comparing answers for each shape of file is archive-rows.test.ts.
//
// The folders here are built as v1.32.0 leaves them: it wrote T's `spl.csv` again with
// both sides' rows, by time under every column of either, then deleted A's files of the kind.

import assert from "node:assert/strict";
import { test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";

import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-legacy-", { home: true });

const { MARKS, at, dirOf, errno, filesIn, marksOnDisk, merge, onFsCall, recorded, rowsIn } = await import("../fixtures/merge-pair.js");
const { rebuildServiceBaptisms } = await import("../history-edit.js");

const A_SPL = `at,itemId,dbA\n${at(20)},a0,80\n${at(21)},a0,81\n`;
const A_COUNTS = `at,attendance\n${at(20)},1\n`;
const T_SPL = `at,itemId,dbC\n${at(0)},t0,60\n`;
/** T's sound once v1.32.0 had written both sides' rows into it. */
const T_SPL_BOTH = `at,itemId,dbC,dbA\n${at(0)},t0,60,\n${at(20)},a0,,80\n${at(21)},a0,,81\n`;

test("stopped with the sound in both folders: refused in words, nothing changed, nothing locked; with A's copy gone it finishes", async (t) => {
  const said = recordConsole(t);
  await recorded("bt", 0, { title: "Morning", raw: { "spl.csv": T_SPL_BOTH } });
  await recorded("ba", 20, { title: "Fragment", raw: { "spl.csv": A_SPL, "attendance.csv": A_COUNTS } });
  const files = await filesIn("ba", "bt");
  for (let press = 0; press < 2; press++) {
    assert.deepEqual(await merge("ba", "bt"), {
      status: 409,
      message:
        'Every sound reading in "Fragment" is already in "Morning". An earlier merge may have stopped part-way, or "Fragment" came back from an archive. Nothing was changed; see the log.',
    });
    assert.deepEqual(await filesIn("ba", "bt"), files);
  }
  assert.deepEqual(said.matching("was refused: every row"), Array(2).fill(
    "[archive] merge 2026-09-20_ba -> 2026-09-20_bt was refused: every row of spl.csv in 2026-09-20_ba is in the target already. Nothing was changed.",
  ));
  await assert.rejects(fsp.access(MARKS), "a refusal left a mark");
  await rebuildServiceBaptisms("bt").catch((err: Error) => assert.doesNotMatch(err.message, /part-way/));

  // What docs/data-archive.md says to do: the file the log names goes from A's folder.
  await fsp.rm(path.join(dirOf("ba"), "spl.csv"));
  const want = await rowsIn("ba", "bt");
  assert.equal((await merge("ba", "bt")).status, 200);
  assert.deepEqual(await rowsIn("bt"), want);
  assert.deepEqual(want.length, 4);
});

test("stopped between two kinds: the sound is in T alone, so the merge goes through and moves the rest", async (t) => {
  recordConsole(t);
  await recorded("kt", 0, { raw: { "spl.csv": T_SPL_BOTH } });
  await recorded("ka", 20, { raw: { "attendance.csv": A_COUNTS } });
  const want = await rowsIn("ka", "kt");
  assert.equal((await merge("ka", "kt")).status, 200);
  assert.deepEqual(await rowsIn("kt"), want);
});

test("several kinds in both are all named, and one file of a kind is enough", async (t) => {
  recordConsole(t);
  await recorded("nt", 0, { title: "Sunday", raw: { "spl.csv": T_SPL_BOTH, "attendance.csv": A_COUNTS } });
  await recorded("na", 20, { title: "Sunday", raw: { "spl.csv": `at,dbZ\n${at(22)},1\n`, "spl.2.csv": A_SPL, "attendance.csv": A_COUNTS } });
  assert.equal(
    (await merge("na", "nt")).message,
    'Every sound reading and attendance count in "Sunday · 09:20" is already in "Sunday · 09:00". An earlier merge may have stopped part-way, or "Sunday · 09:20" came back from an archive. Nothing was changed; see the log.',
  );
});

test("a file of A with a header and no rows is moved, and refuses nothing", async (t) => {
  recordConsole(t);
  await recorded("ht", 0, { raw: { "spl.csv": T_SPL } });
  await recorded("ha", 20, { raw: { "spl.csv": "at,itemId,dbC\n", "attendance.csv": A_COUNTS } });
  assert.equal((await merge("ha", "ht")).status, 200);
  assert.equal((await filesIn("ht"))["ht/spl.101.csv"], "at,itemId,dbC\n");
});

// Every file was checked by the run that marked the merge started. A refusal on the retry
// would leave both recordings locked with no way out in the app.
test("the retry of a stopped merge does not ask again: it finishes where the check alone would refuse", async (t) => {
  recordConsole(t);
  await recorded("rt", 0, { raw: { "spl.csv": T_SPL } });
  await recorded("ra", 20, { raw: { "spl.csv": A_SPL, "attendance.csv": A_COUNTS } });
  const stop = await onFsCall(["rename"], ["ra", "rt"], async (call) => {
    if (call.text.startsWith("rename ra/attendance.csv")) throw errno("EIO");
    return call.act();
  }, () => merge("ra", "rt"));
  assert.equal(stop.status, 500);
  assert.equal((await marksOnDisk()).at(-1), "ra into rt: started");
  // T comes to hold A's one count row by its own recorder: a chance match the check would refuse.
  await fsp.writeFile(path.join(dirOf("rt"), "attendance.csv"), A_COUNTS);
  const want = await rowsIn("ra", "rt");
  assert.equal((await merge("ra", "rt")).status, 200);
  assert.deepEqual(await rowsIn("rt"), want);
});

// Two recordings of one title are told apart by the planned time, and where Planning
// Center gave none by when each began.
test("two recordings with one title and no planned time are named by when they began", async (t) => {
  recordConsole(t);
  const { serviceTimelineStore } = await import("../service-timeline-store.js");
  await recorded("ut", 0, { title: "Rehearsal", raw: { "spl.csv": A_SPL } });
  await recorded("ua", 95, { title: "Rehearsal", raw: { "spl.csv": A_SPL } });
  for (const key of ["ut", "ua"]) await serviceTimelineStore.upsert({ ...(await serviceTimelineStore.get(key))!, serviceTimeStartsAt: null });
  assert.match(String((await merge("ua", "ut")).message), /^Every sound reading in "Rehearsal · 10:35" is already in "Rehearsal · 09:00"\./);
});
