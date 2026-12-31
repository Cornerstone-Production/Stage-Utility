// A program on Windows that has a raw file open (Excel, a virus scanner, a backup) can stop
// it from being renamed, which nothing on macOS or Linux does. So a real one does it here:
// a PowerShell child holds A's spl.csv open, shared for reading and not for moving, while
// the real merge runs. The merge must say which file and why, lose nothing and lock
// nothing when that is the first file, and finish once the file is let go.
//
// Two holds, since what each stops differs: nothing moved yet, and part-way.
// .github/workflows/archive-merge-windows.yml runs it; anywhere else it is skipped.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-windows-", { home: true });

const { dirOf, filesIn, marksOnDisk, merge, recorded, rowsIn } = await import("../fixtures/merge-pair.js");
const { deleteServiceRecords } = await import("../history-edit.js");

const skip = process.platform === "win32" ? false : "a file held open stops a rename on Windows only";

/** Another program with `file` open, until the returned function is called. */
async function heldOpen(t: TestContext, file: string): Promise<() => Promise<void>> {
  const script = `$f = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('HELD'); [Console]::In.ReadLine() | Out-Null; $f.Dispose()`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, HELD_FILE: file }, stdio: ["pipe", "pipe", "inherit"] });
  const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  t.after(() => void child.kill());
  let out = "";
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (b: Buffer) => (out += b.toString()).includes("HELD") && resolve());
    void gone.then(() => reject(new Error(`PowerShell never held the file: ${out}`)));
  });
  return async () => {
    child.stdin.end("\n");
    await gone;
  };
}

test("A's first file held open: the merge names it and why, moves nothing and locks nothing; let go, it merges", { skip, timeout: 60_000 }, async (t) => {
  recordConsole(t);
  await recorded("t", 0);
  await recorded("a", 20);
  const [want, files] = [await rowsIn("a", "t"), await filesIn("a", "t")];
  const letGo = await heldOpen(t, path.join(dirOf("a"), "spl.csv"));
  const answer = await merge("a", "t");
  assert.equal(answer.status, 500, answer.message);
  assert.match(answer.message!, /^spl\.csv in archive folder 2026-09-20_a could not be moved \((EBUSY|EPERM|EACCES)\)\.$/);
  assert.deepEqual(await filesIn("a", "t"), files);
  assert.deepEqual(await marksOnDisk(), []);
  await letGo();
  assert.equal((await merge("a", "t")).status, 200);
  assert.deepEqual(await rowsIn("t"), want);
});

test("a later file held open: part-way and locked, every row kept; let go, the retry finishes", { skip, timeout: 60_000 }, async (t) => {
  recordConsole(t);
  await recorded("lt", 0);
  await recorded("la", 20);
  const want = await rowsIn("la", "lt");
  const letGo = await heldOpen(t, path.join(dirOf("la"), "events.csv"));
  const answer = await merge("la", "lt");
  assert.equal(answer.status, 500, answer.message);
  assert.deepEqual([answer.moved, answer.notMoved], [["spl", "attendance"], ["events", "baptism"]]);
  assert.match(answer.message!, /events\.csv in archive folder 2026-09-20_la could not be moved \((EBUSY|EPERM|EACCES)\)\.$/);
  assert.deepEqual(await rowsIn("la", "lt"), want);
  await assert.rejects(deleteServiceRecords("lt"), /is part-way through being merged into/);
  await letGo();
  assert.equal((await merge("la", "lt")).status, 200);
  assert.deepEqual(await rowsIn("lt"), want);
  assert.equal((await marksOnDisk()).at(-1), "la into lt: finished");
});
