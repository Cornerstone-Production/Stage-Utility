import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

import { CsvAppender } from "./csv-appender.js";
import { recordConsole } from "../fixtures/console-record.js";
import { scratchDir } from "../fixtures/scratch-dir.js";
import { parseRows } from "../csv.js";

async function rows(dir: string, name: string): Promise<string[][]> {
  return parseRows(await fs.readFile(path.join(dir, name), "utf8"));
}

test("writes the header once, then rows", async () => {
  const dir = scratchDir();
  const a = new CsvAppender(dir, "spl");
  await a.append(["at", "db"], ["t1", 90]);
  await a.append(["at", "db"], ["t2", 91]);
  assert.deepEqual(await rows(dir, "spl.csv"), [
    ["at", "db"],
    ["t1", "90"],
    ["t2", "91"],
  ]);
});

test("serialises concurrent appends without splicing rows", async () => {
  const dir = scratchDir();
  const a = new CsvAppender(dir, "spl");
  const headers = ["n"];
  await Promise.all(Array.from({ length: 200 }, (_, i) => a.append(headers, [i])));
  const r = await rows(dir, "spl.csv");
  assert.deepEqual(r[0], ["n"], "exactly one header row, first");
  assert.equal(r.length, 201, "header + 200 rows");
  const got = r
    .slice(1)
    .map((x) => Number(x[0]))
    .sort((x, y) => x - y);
  assert.deepEqual(got, Array.from({ length: 200 }, (_, i) => i));
});

test("a changed column set rolls to a new file rather than a ragged one", async () => {
  const dir = scratchDir();
  const a = new CsvAppender(dir, "spl");
  await a.append(["at", "db"], ["t1", 90]);
  await a.append(["at", "db", "lceq"], ["t2", 91, 95]);
  await a.append(["at", "db", "lceq"], ["t3", 92, 96]);

  assert.deepEqual(await rows(dir, "spl.csv"), [
    ["at", "db"],
    ["t1", "90"],
  ]);
  assert.deepEqual(await rows(dir, "spl.2.csv"), [
    ["at", "db", "lceq"],
    ["t2", "91", "95"],
    ["t3", "92", "96"],
  ]);
  assert.deepEqual((await fs.readdir(dir)).sort(), ["spl.2.csv", "spl.csv"]);
});

test("resumes an existing file without repeating the header", async () => {
  const dir = scratchDir();
  await new CsvAppender(dir, "spl").append(["at", "db"], ["t1", 90]);
  await new CsvAppender(dir, "spl").append(["at", "db"], ["t2", 91]);
  assert.deepEqual(await rows(dir, "spl.csv"), [
    ["at", "db"],
    ["t1", "90"],
    ["t2", "91"],
  ]);
});

test("resuming with a different column set rolls rather than appending ragged rows", async () => {
  const dir = scratchDir();
  await new CsvAppender(dir, "spl").append(["at", "db"], ["t1", 90]);
  await new CsvAppender(dir, "spl").append(["at", "db", "lceq"], ["t2", 91, 95]);
  assert.deepEqual(await rows(dir, "spl.csv"), [
    ["at", "db"],
    ["t1", "90"],
  ]);
  assert.deepEqual(await rows(dir, "spl.2.csv"), [
    ["at", "db", "lceq"],
    ["t2", "91", "95"],
  ]);
});

test("a third process resuming the rolled file appends to it, not a fourth", async () => {
  const dir = scratchDir();
  await new CsvAppender(dir, "spl").append(["at", "db"], ["t1", 90]);
  await new CsvAppender(dir, "spl").append(["at", "db", "lceq"], ["t2", 91, 95]);
  await new CsvAppender(dir, "spl").append(["at", "db", "lceq"], ["t3", 92, 96]);
  assert.deepEqual(await rows(dir, "spl.2.csv"), [
    ["at", "db", "lceq"],
    ["t2", "91", "95"],
    ["t3", "92", "96"],
  ]);
  assert.ok(!(await fs.readdir(dir)).includes("spl.3.csv"), await fs.readdir(dir).then(String));
});

test("a write failure is logged rather than thrown at the recorder", async () => {
  const dir = scratchDir();
  // A file where the directory should be: mkdir will fail on every append.
  const blocked = path.join(dir, "blocked");
  await fs.writeFile(blocked, "not a directory");
  const a = new CsvAppender(blocked, "spl");
  await a.append(["at"], ["t1"]); // must resolve, not reject
  await a.settled();
});

test("settled resolves once queued appends have landed", async () => {
  const dir = scratchDir();
  const a = new CsvAppender(dir, "spl");
  void a.append(["n"], [1]);
  void a.append(["n"], [2]);
  await a.settled();
  assert.equal((await rows(dir, "spl.csv")).length, 3);
});

// ── A file that is there and cannot be used ──
//
// Taken for absent, an unreadable spl.csv got a second header written into the
// middle of the rows it already held (writable but not readable), or lost every
// row for the rest of the service (neither). Now it is passed over like a file
// with a different column set, and left exactly as it was.

/** File permissions do not stop root, so the permission cases skip there. */
const asRoot = process.getuid?.() === 0;

test("a directory where spl.csv should be is passed over, and the rows go to spl.2.csv", async (t) => {
  const said = recordConsole(t);
  const lines = () => said.text("error");
  const dir = scratchDir();
  await fs.mkdir(path.join(dir, "spl.csv"));
  const a = new CsvAppender(dir, "spl");
  await a.append(["at", "db"], ["t1", 90]);
  await a.append(["at", "db"], ["t2", 91]);
  assert.ok((await fs.stat(path.join(dir, "spl.csv"))).isDirectory(), "spl.csv was touched");
  assert.deepEqual(await rows(dir, "spl.2.csv"), [
    ["at", "db"],
    ["t1", "90"],
    ["t2", "91"],
  ]);
  assert.equal(lines().length, 1, `logged ${lines().length} times, not once:\n${lines().join("\n")}`);
  assert.match(lines()[0], /^\[archive\] \S+\/spl\.csv could not be read \(EISDIR\)\. Recording spl into the next file/);
});

test("an spl.csv that can be written but not read is left as it was", { skip: asRoot }, async (t) => {
  recordConsole(t);
  const dir = scratchDir();
  const file = path.join(dir, "spl.csv");
  const before = "at,db\nt0,80\n";
  await fs.writeFile(file, before);
  await fs.chmod(file, 0o200);
  try {
    await new CsvAppender(dir, "spl").append(["at", "db"], ["t1", 90]);
  } finally {
    await fs.chmod(file, 0o644);
  }
  assert.equal(await fs.readFile(file, "utf8"), before, "a second header was written into the recorded file");
  assert.deepEqual(await rows(dir, "spl.2.csv"), [
    ["at", "db"],
    ["t1", "90"],
  ]);
});

test("a file that stops taking appends mid-service hands the same row to the next file", { skip: asRoot }, async (t) => {
  const said = recordConsole(t);
  const lines = () => said.text("error");
  const dir = scratchDir();
  const file = path.join(dir, "spl.csv");
  const a = new CsvAppender(dir, "spl");
  await a.append(["at", "db"], ["t1", 90]);
  await fs.chmod(file, 0o444);
  try {
    await a.append(["at", "db"], ["t2", 91]);
    await a.append(["at", "db"], ["t3", 92]);
  } finally {
    await fs.chmod(file, 0o644);
  }
  assert.equal(lines().length, 1, `logged ${lines().length} times, not once:\n${lines().join("\n")}`);
  assert.match(lines()[0], /spl\.csv could not be appended to \(EACCES\)/);
  assert.deepEqual(await rows(dir, "spl.csv"), [
    ["at", "db"],
    ["t1", "90"],
  ]);
  assert.deepEqual(
    await rows(dir, "spl.2.csv"),
    [
      ["at", "db"],
      ["t2", "91"],
      ["t3", "92"],
    ],
    "a row was lost",
  );
  assert.deepEqual((await fs.readdir(dir)).sort(), ["spl.2.csv", "spl.csv"]);
});

test("a read failure that is not about the file passes nothing over, and the appender recovers", { skip: asRoot }, async (t) => {
  // Every name fails to read (here: the folder cannot be searched, as with
  // EMFILE or an EIO across the disk), including names with no file. Passing
  // those over walked all of them to the roll limit, logged each, and ended
  // this appender's archive until a restart.
  const said = recordConsole(t);
  const lines = () => said.text("error");
  const dir = scratchDir();
  const a = new CsvAppender(dir, "spl");
  await fs.chmod(dir, 0o200);
  try {
    await a.append(["at", "db"], ["t1", 90]);
  } finally {
    await fs.chmod(dir, 0o755);
  }
  assert.equal(lines().length, 1, `logged ${lines().length} lines for one row`);
  await a.append(["at", "db"], ["t2", 91]);
  assert.deepEqual(await rows(dir, "spl.csv"), [
    ["at", "db"],
    ["t2", "91"],
  ]);
});

test("running out of file handles passes no file over, on a read or an append", async (t) => {
  // EMFILE is the machine, not the file: lstat still finds the file, and
  // passing it over rolled it to a new one on every blip. That row is lost
  // and the next one goes on in the same file.
  recordConsole(t);
  const { syncBuiltinESMExports } = await import("node:module");
  const fsp = (await import("node:fs/promises")).default;
  const dir = scratchDir();
  await new CsvAppender(dir, "spl").append(["at", "db"], ["t1", 90]);
  const emfile = Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
  const fail = <F extends (...a: never[]) => unknown>(name: "readFile" | "appendFile") => {
    const real = fsp[name] as unknown as F;
    let once = true;
    t.mock.method(fsp, name, (async (...args: Parameters<F>) => {
      if (once) {
        once = false;
        throw emfile;
      }
      return real(...args);
    }) as never);
    syncBuiltinESMExports();
  };

  const reopened = new CsvAppender(dir, "spl"); // reads the header first
  fail("readFile");
  await reopened.append(["at", "db"], ["t2", 91]); // lost
  await reopened.append(["at", "db"], ["t3", 92]);
  fail("appendFile");
  await reopened.append(["at", "db"], ["t4", 93]); // lost
  await reopened.append(["at", "db"], ["t5", 94]);
  t.mock.restoreAll();
  syncBuiltinESMExports();

  assert.deepEqual(await fs.readdir(dir), ["spl.csv"], "a file was rolled for a machine failure");
  assert.deepEqual(await rows(dir, "spl.csv"), [
    ["at", "db"],
    ["t1", "90"],
    ["t3", "92"],
    ["t5", "94"],
  ]);
});

// An interrupted write leaves a line with no terminator. parseRows reads past
// it, but the appender used to append straight after it: a torn first write
// `at,d` took the header to make `at,dat,db`, so the file's header matched no
// column set and every row after it misread; a torn row took the next row's
// cells. The partial line is cut off before the file is appended to.

test("a file holding only a torn first write gets its header, not the torn bytes glued to it", async (t) => {
  const said = recordConsole(t);
  const dir = scratchDir();
  await fs.writeFile(path.join(dir, "spl.csv"), "at,d");
  const a = new CsvAppender(dir, "spl");
  await a.append(["at", "db"], ["t1", 90]);
  assert.equal(await fs.readFile(path.join(dir, "spl.csv"), "utf8"), "at,db\nt1,90\n");
  assert.deepEqual(said.text("warn"), [
    `[archive] ${path.basename(dir)}/spl.csv: dropped 4 byte(s) of a line an interrupted write left incomplete, before appending to it.`,
  ]);
});

test("a torn last row is cut off before the next row lands, and the rows before it kept", async (t) => {
  const said = recordConsole(t);
  const lines = () => said.text("warn");
  const dir = scratchDir();
  await fs.writeFile(path.join(dir, "spl.csv"), 'at,db\nt1,90\nt2,"9');
  const a = new CsvAppender(dir, "spl");
  await a.append(["at", "db"], ["t3", 92]);
  assert.equal(await fs.readFile(path.join(dir, "spl.csv"), "utf8"), "at,db\nt1,90\nt3,92\n");
  assert.equal(lines().length, 1, lines().join("\n"));
  assert.match(lines()[0], /spl\.csv: dropped 5 byte\(s\)/);
});

test("a torn file with a different column set is passed over untouched", async (t) => {
  const said = recordConsole(t);
  const dir = scratchDir();
  await fs.writeFile(path.join(dir, "spl.csv"), "at,lceq\nt1,9");
  const a = new CsvAppender(dir, "spl");
  await a.append(["at", "db"], ["t2", 91]);
  assert.equal(await fs.readFile(path.join(dir, "spl.csv"), "utf8"), "at,lceq\nt1,9");
  assert.equal(await fs.readFile(path.join(dir, "spl.2.csv"), "utf8"), "at,db\nt2,91\n");
  // Nothing said at any level, which takes in the warn this test was written for.
  assert.deepEqual(said.text(), []);
});

test("an empty file gets its header and says nothing", async (t) => {
  const said = recordConsole(t);
  const dir = scratchDir();
  await fs.writeFile(path.join(dir, "spl.csv"), "");
  const a = new CsvAppender(dir, "spl");
  await a.append(["at", "db"], ["t1", 90]);
  assert.equal(await fs.readFile(path.join(dir, "spl.csv"), "utf8"), "at,db\nt1,90\n");
  // Says nothing at any level, which takes in the warn this test was written for.
  assert.deepEqual(said.text(), []);
});

// A write the disk never answers was silent: the rows behind it waited in memory
// and nothing on /log said so. The clock is mocked; the writes are real files,
// each let through by the test.

/** Every append waits for `answer()`, which lets the oldest one through. */
function answerByHand(t: TestContext) {
  const real = fsp.appendFile;
  const waiting: (() => void)[] = [];
  let issued = 0;
  t.mock.method(fsp, "appendFile", (async (...args: Parameters<typeof real>) => {
    issued++;
    await new Promise<void>((resolve) => waiting.push(resolve));
    return real(...args);
  }) as never);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const out = async () => {
    while (waiting.length === 0) await new Promise((resolve) => setImmediate(resolve));
  };
  return { out, answer: () => waiting.shift()!(), issued: () => issued };
}

test("a write that does not answer is said once at 30 s and once when it answers, and so is the next one", { timeout: 10_000 }, async (t) => {
  const said = recordConsole(t);
  const dir = scratchDir();
  await fs.writeFile(path.join(dir, "spl.csv"), "at,db\n");
  const disk = answerByHand(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const a = new CsvAppender(dir, "spl");
  const stuck = `[archive] ${path.basename(dir)}: a write to spl.csv has not answered for 30 s. Its rows wait in memory; nothing else writes that file. Check the disk, and do not restart the server until it answers: a restart waits on the same file.`;

  const first = a.append(["at", "db"], ["t1", 90]);
  const behind = a.append(["at", "db"], ["t2", 91]);
  await disk.out();
  t.mock.timers.tick(29_999);
  assert.deepEqual(said.text(), []);
  assert.equal(a.unanswered, null);
  t.mock.timers.tick(1);
  assert.deepEqual(said.text("warn"), [stuck]);
  assert.equal(a.unanswered, "spl.csv");
  t.mock.timers.tick(30_000);
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disk.issued(), 1, "a second write went to a file whose first has not answered");
  assert.deepEqual(said.text(), [stuck], "said again at 60 s");
  disk.answer();
  await first;
  const answered = `[archive] ${path.basename(dir)}: the write to spl.csv answered after 60 s.`;
  assert.deepEqual(said.text(), [stuck, answered]);
  assert.equal(a.unanswered, null);

  // The row behind it takes 29 s of its own: not said, though it has waited 89 s in all.
  await disk.out();
  t.mock.timers.tick(29_000);
  disk.answer();
  await behind;
  t.mock.timers.tick(60_000);
  assert.deepEqual(said.text(), [stuck, answered], "a write that took 29 s was said, or its timer outlived it");

  const second = a.append(["at", "db"], ["t3", 92]);
  await disk.out();
  t.mock.timers.tick(31_000);
  disk.answer();
  await second;
  assert.deepEqual(said.text(), [stuck, answered, stuck, `[archive] ${path.basename(dir)}: the write to spl.csv answered after 31 s.`]);
  assert.equal(await fs.readFile(path.join(dir, "spl.csv"), "utf8"), "at,db\nt1,90\nt2,91\nt3,92\n");
});

test("a write that does not answer while a new file is opened is said of that file", { timeout: 10_000 }, async (t) => {
  const said = recordConsole(t);
  const dir = scratchDir();
  await fs.writeFile(path.join(dir, "spl.csv"), "at,other\n");
  const disk = answerByHand(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const a = new CsvAppender(dir, "spl");
  const row = a.append(["at", "db"], ["t1", 90]);
  await disk.out(); // spl.2.csv's header
  t.mock.timers.tick(30_000);
  assert.equal(a.unanswered, "spl.2.csv");
  assert.match(said.text("warn")[0]!, /a write to spl\.2\.csv has not answered/);
  disk.answer();
  await disk.out();
  disk.answer();
  await row;
});

test("a write the disk refused is not said later as one that did not answer", async (t) => {
  const said = recordConsole(t);
  const dir = scratchDir();
  await fs.writeFile(path.join(dir, "spl.csv"), "at,db\n");
  t.mock.method(fsp, "appendFile", (async () => {
    throw Object.assign(new Error("no space"), { code: "ENOSPC" });
  }) as never);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const a = new CsvAppender(dir, "spl");
  assert.equal(await a.append(["at", "db"], ["t1", 90]), false);
  t.mock.timers.tick(60_000);
  assert.equal(a.unanswered, null);
  assert.deepEqual(said.text("warn"), []);
});

test("a write that does not answer keeps no process alive", { timeout: 10_000 }, async (t) => {
  // getActiveResourcesInfo lists the timers that would hold the process open.
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const dir = scratchDir();
  await fs.writeFile(path.join(dir, "spl.csv"), "at,db\n");
  const disk = answerByHand(t);
  const before = timers();
  const row = new CsvAppender(dir, "spl").append(["at", "db"], ["t1", 90]);
  await disk.out();
  assert.equal(timers(), before);
  disk.answer();
  await row;
});
