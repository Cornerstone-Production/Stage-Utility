// The server ends part-way through a History merge: asked to stop (SIGTERM, what an
// update, a restart and a reboot send), or killed where it stands (SIGKILL, what a power
// cut comes to for all but the disk's own cache). Each run is two real processes on one
// data dir: the merge, stuck at one call with rows arriving for both recordings, and the
// next start, which writes the rows the first kept and merges again.
//
// Twelve stops of the 162 a hand run tried (every call of the merge under nine ways to
// end), as each is two processes: one call of each kind (the mark, a move, a sync, A's
// folder, T's manifest), made and unanswered or never made. archive-merge-retry.test.ts
// stops at every call.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { mergeChild } from "../fixtures/merge-child-run.js";
import { scratchDir } from "../fixtures/scratch-dir.js";

const ALL = ["spl", "attendance", "events", "baptism"];
/** What a merge asked to stop tells the page is still to move; undefined where it had not begun, and a killed one tells nothing. */
const STOPS: [call: string, how: "hang" | "acted", signal: NodeJS.Signals, notMoved?: string[]][] = [
  ["rename .history-merges.json.tmp -> history-merges.json", "acted", "SIGTERM"],
  ["rename .history-merges.json.tmp -> history-merges.json", "hang", "SIGKILL"],
  ["rename a/spl.csv -> t/spl.101.csv", "hang", "SIGTERM", ALL],
  ["rename a/spl.csv -> t/spl.101.csv", "acted", "SIGTERM", ALL],
  ["rename a/spl.csv -> t/spl.101.csv", "acted", "SIGKILL"],
  ["rename a/events.csv -> t/events.101.csv", "hang", "SIGTERM", ["events", "baptism"]],
  ["rename a/baptism.csv -> t/baptism.101.csv", "acted", "SIGKILL"],
  ["open t", "hang", "SIGTERM", []],
  ["rmdir a", "hang", "SIGTERM", []],
  ["rmdir a", "acted", "SIGTERM", []],
  ["rmdir a", "acted", "SIGKILL"],
  ["rename t/.manifest.json.tmp -> t/manifest.json", "hang", "SIGTERM", []],
];

describe("a server that ends part-way through a merge", { concurrency: 4, timeout: 180_000 }, () => {
  for (const [call, how, signal, notMoved] of STOPS) {
    test(`${signal} with "${call}" ${how === "acted" ? "made and unanswered" : "not made"}: the next start and Merge again keep every row once`, async (t) => {
      const data = scratchDir(t);
      const seeded = (await mergeChild(data, ["record"]))!;
      const want = [...seeded.rows.a, ...seeded.rows.t].sort();
      assert.equal(want.filter((r) => r.includes("before-")).length, 6, "setup: the rows recorded before the merge");
      const ended = await mergeChild(data, ["merge", call, how], signal);
      assert.deepEqual(
        [ended?.answer.status, ended?.answer.notMoved, /The server stopped before this finished\. Run it again once it is back\.$/.test(ended?.answer.message ?? "")],
        signal === "SIGKILL" ? [undefined, undefined, false] : [notMoved ? 500 : 503, notMoved, true],
      );

      const next = (await mergeChild(data, ["next"]))!;
      assert.equal(next.answer.status, 200, next.answer.message);
      const during = (rows: string[]) => rows.filter((r) => r.includes("during-"));
      const older = (rows: string[]) => rows.filter((r) => !r.includes("during-"));
      assert.deepEqual(older([...next.mid.a, ...next.mid.t].sort()), want, "after the start, before the merge");
      assert.deepEqual(older(next.rows.t), want);
      assert.deepEqual(next.rows.a, []);
      assert.deepEqual([next.recovered.folderGone, next.recovered.failed], [0, 0]);
      // Asked to stop, it writes or keeps what it held. Killed, it loses what was only in memory, and doubles none.
      const rows = during(next.rows.t);
      assert.equal(new Set(rows).size, rows.length, "a row recorded during the merge is there twice");
      if (signal === "SIGTERM") assert.equal(rows.length, 6, `rows recorded during the merge: ${rows.join("\n")}`);
    });
  }
});
