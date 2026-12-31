// One of A's files can never be moved (its folder's permissions, a program that holds it
// on Windows). At the first file nothing has moved, and nothing stays locked. At a later
// one the two recordings are part-way and locked, and everything the app then says names
// the file and the reason, since freeing that file is the only way out.
//
// The retry's own first file failing is a case of the second kind: the merge is part-way
// from the run before, so its mark stays, whatever this run moved.

import assert from "node:assert/strict";
import { test } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-locked-", { home: true });

const { errno, filesIn, marksOnDisk, merge, onFsCall, recorded, rowsIn } = await import("../fixtures/merge-pair.js");
const { sayPartWayMerges } = await import("./merge-marks.js");
const { deleteServiceRecords } = await import("../history-edit.js");

/** Press Merge with this file of A never movable. */
const mergeWithout = async (a: string, t: string, file: string) => {
  let fired = 0;
  const answer = await onFsCall(["rename"], [a, t], async (call) => {
    if (!call.text.startsWith(`rename ${a}/${file} ->`)) return call.act();
    fired++;
    throw errno("EACCES");
  }, () => merge(a, t));
  assert.equal(fired, 1, "the hook never fired");
  return answer;
};
const marksOf = async (a: string) => (await marksOnDisk()).filter((m) => m.startsWith(a));

test("the first file: named with the reason, nothing moved, no mark and no lock", async (t) => {
  recordConsole(t);
  await recorded("ft", 0);
  await recorded("fa", 20);
  const files = await filesIn("fa", "ft");
  assert.deepEqual(await mergeWithout("fa", "ft", "spl.csv"), { status: 500, message: "spl.csv in archive folder 2026-09-20_fa could not be moved (EACCES)." });
  assert.deepEqual([await filesIn("fa", "ft"), await marksOf("fa")], [files, []]);
  await deleteServiceRecords("ft");
});

test("a later file: the reply, every refusal and the start-up line name it and why, and once it can be moved the retry finishes", async (t) => {
  const said = recordConsole(t);
  await recorded("lt", 0, { title: "Morning" });
  await recorded("la", 20, { title: "Fragment" });
  const want = await rowsIn("la", "lt");
  const why = "events.csv in archive folder 2026-09-20_la could not be moved (EACCES).";
  // The second press moves nothing either, its first file being the one stuck: still part-way.
  for (let press = 0; press < 2; press++) {
    const answer = await mergeWithout("la", "lt", "events.csv");
    assert.equal(answer.status, 500);
    assert.ok(answer.message!.endsWith(`Press Merge again to finish it. ${why}`), answer.message);
    assert.equal(answer.cause, why);
    assert.deepEqual(await marksOf("la"), ["la into lt: started"]);
  }
  for (const key of ["la", "lt"]) {
    await assert.rejects(deleteServiceRecords(key), {
      status: 409,
      message: `"Fragment" is part-way through being merged into "Morning". Press Merge again on "Fragment", choosing "Morning", to finish that first. Nothing was changed. The last try stopped: ${why}`,
    });
  }
  await sayPartWayMerges();
  assert.deepEqual(said.matching("Press Merge again in History"), [`[archive] a merge of la into lt stopped part-way. Press Merge again in History to finish it. The last try stopped: ${why}`]);
  assert.equal((await merge("la", "lt")).status, 200);
  assert.deepEqual(await rowsIn("lt"), want);
  assert.deepEqual(await marksOf("la"), ["la into lt: finished"]);
});

// A rename can land and answer with an error, so what is left is asked of the disk. Here
// the disk will not say: taken as moved, so the mark and the lock stay for the retry.
test("the first move fails and the disk cannot say whether it landed: the mark stays, and the retry finishes", async (t) => {
  recordConsole(t);
  await recorded("dt", 0);
  await recorded("da", 20);
  const want = await rowsIn("da", "dt");
  let landed = false;
  let asked = 0;
  const answer = await onFsCall(["rename", "lstat"], ["da", "dt"], async (call) => {
    if (call.text.startsWith("rename da/spl.csv ->")) {
      await call.act();
      landed = true;
      throw errno("EIO");
    }
    if (landed && call.name === "lstat") {
      asked++;
      throw errno("EIO");
    }
    return call.act();
  }, () => merge("da", "dt"));
  assert.equal(answer.status, 500);
  assert.ok(asked > 0, "the hook never fired");
  assert.deepEqual(await marksOf("da"), ["da into dt: started"]);
  assert.equal((await merge("da", "dt")).status, 200);
  assert.deepEqual(await rowsIn("dt"), want);
});
