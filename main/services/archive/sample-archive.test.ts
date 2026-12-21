import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { syncBuiltinESMExports } from "node:module";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dataDir = tempDataDir("archive-svc-");

const { sampleArchive } = await import("./sample-archive.js");
const fsDefault = (await import("node:fs/promises")).default;
const { parseRows } = await import("../csv.js");
const { readArchiveRows } = await import("./archive-rows.js");

const CTX = { serviceKey: "st1:p1:t9", serviceDate: "2026-07-26" };

function dirFor(ctx: { serviceKey: string; serviceDate: string }): string {
  return path.join(dataDir, "archive", `${ctx.serviceDate}_${ctx.serviceKey.replace(/:/g, "-")}`);
}

async function rows(ctx: typeof CTX, name: string): Promise<string[][]> {
  return parseRows(await fs.readFile(path.join(dirFor(ctx), name), "utf8"));
}

test("writes one wide SPL row per tick", async () => {
  sampleArchive.recordSpl(CTX, "i1", "Welcome", { "SPL A Slow": 88.2, "LAeq 10": 85.1 });
  sampleArchive.recordSpl(CTX, "i1", "Welcome", { "SPL A Slow": 89.0, "LAeq 10": 85.4 });
  await sampleArchive.flush();

  const r = await rows(CTX, "spl.csv");
  assert.deepEqual(r[0], ["at", "itemId", "item", "LAeq 10", "SPL A Slow"]);
  assert.equal(r.length, 3, "header + 2 ticks");
  assert.equal(r[1][1], "i1");
  assert.equal(r[1][2], "Welcome");
  assert.equal(r[1][4], "88.2");
  assert.equal(r[2][4], "89");
});

test("metric columns are stable regardless of key order", async () => {
  sampleArchive.recordSpl(CTX, "i2", "Song", { "LAeq 10": 90, "SPL A Slow": 95 });
  await sampleArchive.flush();
  const r = await rows(CTX, "spl.csv");
  assert.equal(r[0].length, 5, "no new file was rolled");
  assert.equal(r.length, 4);
  assert.equal(r[3][3], "90");
  assert.equal(r[3][4], "95");
});

test("events land in their own file", async () => {
  sampleArchive.recordEvent(CTX, "pco", "item", "Welcome");
  await sampleArchive.flush();
  const r = await rows(CTX, "events.csv");
  assert.deepEqual(r[0], ["at", "source", "kind", "detail", "itemId", "plannedLengthSec", "preService"]);
  assert.deepEqual(r[1].slice(1), ["pco", "item", "Welcome", "", "", ""]);
});

// A timeline record is rebuilt from these rows, and a title is not an identity.
// Without the id column the rebuild can only match on the title, which is the
// fallback path, not the intended one.
test("a plan-item event row carries the item id, planned length and pre-service flag", async () => {
  const ctx = { serviceKey: "st1:p9:t1", serviceDate: "2026-07-26" };
  sampleArchive.recordEvent(ctx, "pco", "item", "Welcome", {
    itemId: "item-77",
    plannedLengthSec: 300,
    preService: true,
  });
  await sampleArchive.flush();
  const r = await rows(ctx, "events.csv");
  assert.deepEqual(r[0], ["at", "source", "kind", "detail", "itemId", "plannedLengthSec", "preService"]);
  assert.deepEqual(r[1].slice(1), ["pco", "item", "Welcome", "item-77", "300", "true"]);
});

// One header for every event source. An automation row writing a narrower
// header would roll the file on each alternation, and readArchiveRows
// concatenates rolled files in FILE order — so a rebuild would walk the rows
// out of time order.
test("an automation event shares the item row's columns and does not roll the file", async () => {
  const ctx = { serviceKey: "st1:p10:t1", serviceDate: "2026-07-26" };
  sampleArchive.recordEvent(ctx, "pco", "item", "Welcome", {
    itemId: "item-1",
    plannedLengthSec: null,
    preService: false,
  });
  sampleArchive.recordEvent(ctx, "automation", "fired", "House lights: ok");
  sampleArchive.recordEvent(ctx, "pco", "item", "Song", {
    itemId: "item-2",
    plannedLengthSec: 240,
    preService: false,
  });
  await sampleArchive.flush();
  const dir = dirFor(ctx);
  assert.deepEqual(
    (await fs.readdir(dir)).filter((n) => n.startsWith("events")).sort(),
    ["events.csv"],
    "the event file rolled",
  );
  const r = await rows(ctx, "events.csv");
  assert.equal(r.length, 4, "header + three rows in one file");
  assert.deepEqual(r[2].slice(1), ["automation", "fired", "House lights: ok", "", "", ""]);
  assert.deepEqual(r[3].slice(1), ["pco", "item", "Song", "item-2", "240", "false"]);
});

test("attendance lands in its own file", async () => {
  sampleArchive.recordAttendance(CTX, { inside: 1100, entries: 1240, exits: 140 });
  await sampleArchive.flush();
  const r = await rows(CTX, "attendance.csv");
  assert.deepEqual(r[0], ["at", "entries", "exits", "inside"]);
  assert.deepEqual(r[1].slice(1), ["1240", "140", "1100"]);
});

test("attendance columns stay stable when a field is momentarily null", async () => {
  const ctx = { serviceKey: "st1:p2:t1", serviceDate: "2026-07-26" };
  sampleArchive.recordAttendance(ctx, { inside: 10, entries: 12, exits: 2 });
  sampleArchive.recordAttendance(ctx, { inside: null, entries: 13, exits: 3 });
  await sampleArchive.flush();
  const r = await rows(ctx, "attendance.csv");
  assert.equal(r.length, 3, "one file, not rolled");
  assert.deepEqual(r[2].slice(1), ["13", "3", ""]);
});

test("the manifest names a file an earlier run wrote, not only this run's", async () => {
  // A restart mid-service whose meter came back with another column set: the
  // earlier run's spl.csv stays, this run writes spl.2.csv. Listing only this
  // run's appenders left spl.csv out of the manifest.
  const ctx = { serviceKey: "st1:p1:restart", serviceDate: "2026-07-26" };
  await fs.mkdir(dirFor(ctx), { recursive: true });
  await fs.writeFile(path.join(dirFor(ctx), "spl.csv"), "at,itemId,item,LAeq 10\nt0,i1,Welcome,80\n");
  sampleArchive.recordSpl(ctx, "i1", "Welcome", { "LAeq 10": 85, "SPL A Slow": 88 });
  await sampleArchive.writeManifest(ctx);
  const m = JSON.parse(await fs.readFile(path.join(dirFor(ctx), "manifest.json"), "utf8"));
  assert.deepEqual(m.files, ["spl.2.csv", "spl.csv"]);
});

test("writes a manifest naming every file", async () => {
  await sampleArchive.writeManifest(CTX);
  const m = JSON.parse(await fs.readFile(path.join(dirFor(CTX), "manifest.json"), "utf8"));
  assert.equal(m.serviceKey, CTX.serviceKey);
  assert.equal(m.serviceDate, CTX.serviceDate);
  assert.equal(m.version, 1);
  assert.ok(m.files.includes("spl.csv"), JSON.stringify(m.files));
  assert.ok(m.files.includes("events.csv"));
  assert.ok(m.files.includes("attendance.csv"));
});

test("an empty serviceKey writes nothing at all", async () => {
  const before = (await fs.readdir(path.join(dataDir, "archive"))).sort();
  const none = { serviceKey: "", serviceDate: "2026-07-26" };
  sampleArchive.recordSpl(none, "i1", "x", { a: 1 });
  sampleArchive.recordAttendance(none, { inside: 1 });
  sampleArchive.recordEvent(none, "pco", "item", "x");
  await sampleArchive.writeManifest(none);
  await sampleArchive.flush();
  assert.deepEqual((await fs.readdir(path.join(dataDir, "archive"))).sort(), before);
});

// A service that started before the id/length columns shipped keeps its narrow
// `events.csv`; the appender rolls to `events.2.csv` for the wider set. Both
// have to read back, with the old rows simply absent in the new columns — the
// rebuild's title-only fallback depends on getting them at all.
test("an events file written before the new columns still reads back beside one written after", async () => {
  const ctx = { serviceKey: "st1:p11:t1", serviceDate: "2026-07-26" };
  const dir = dirFor(ctx);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "events.csv"),
    "at,source,kind,detail\n2026-07-26T10:00:00.000Z,pco,item,Doors\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "events.2.csv"),
    "at,source,kind,detail,itemId,plannedLengthSec,preService\n" +
      "2026-07-26T10:05:00.000Z,pco,item,Welcome,item-3,300,false\n",
    "utf8",
  );

  const read = await readArchiveRows(dir, "events");
  assert.ok(read, "the events source read back as absent");
  assert.equal(read.length, 2);
  assert.equal(read[0].detail, "Doors");
  assert.equal(read[0].itemId, undefined, "an old row has no itemId key at all");
  assert.equal(read[1].itemId, "item-3");
  assert.equal(read[1].plannedLengthSec, "300");
  assert.equal(read[1].preService, "false");
});

test("closeService releases the appenders so a later tick reopens cleanly", async () => {
  const ctx = { serviceKey: "st1:p3:t1", serviceDate: "2026-07-26" };
  sampleArchive.recordEvent(ctx, "pco", "item", "one");
  await sampleArchive.flush();
  assert.equal(await sampleArchive.closeService(ctx.serviceKey), true);
  sampleArchive.recordEvent(ctx, "pco", "item", "two");
  await sampleArchive.flush();
  const r = await rows(ctx, "events.csv");
  assert.equal(r.length, 3, "header written once across the close");
  assert.equal(r[2][3], "two");
});

/**
 * Hold the append of each row whose text includes one of `markers` until its
 * release(), and count appends in flight per file. Real files otherwise.
 */
function holdAppends(t: TestContext, ...markers: string[]) {
  const real = fsDefault.appendFile;
  const gate = (marker: string) => {
    let release!: () => void;
    let begin!: () => void;
    const g = {
      marker,
      landed: false,
      released: new Promise<void>((resolve) => (release = resolve)),
      started: new Promise<void>((resolve) => (begin = resolve)),
      release: () => release(),
      begin: () => begin(),
    };
    return g;
  };
  const gates = markers.map(gate);
  const inFlight = new Map<string, number>();
  const state = { mostAtOnce: 0, gates };
  t.mock.method(fsDefault, "appendFile", (async (file: string, data: string, enc: BufferEncoding) => {
    const n = (inFlight.get(file) ?? 0) + 1;
    inFlight.set(file, n);
    state.mostAtOnce = Math.max(state.mostAtOnce, n);
    try {
      const g = gates.find((x) => data.includes(x.marker));
      g?.begin();
      if (g) await g.released;
      await real(file, data, enc);
      if (g) g.landed = true;
    } finally {
      inFlight.set(file, (inFlight.get(file) ?? 1) - 1);
    }
  }) as never);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return state;
}

async function headerDown(ctx: typeof CTX): Promise<void> {
  sampleArchive.recordAttendance(ctx, { attendance: 1, occupancy: 1, rawAttendance: 1 });
  await sampleArchive.flush(); // only the rows after this are held
}

const taperRow = (ctx: typeof CTX, n: number) =>
  sampleArchive.recordAttendance(ctx, { attendance: n, occupancy: 2, rawAttendance: n });

// Releasing a service's writers with a row still queued lost that row from
// every later flush(), and the attendance taper (which writes on after SPL
// closes the archive) then built a second writer appending to the same file.
test("closeService resolves after a row queued before it has landed", async (t) => {
  const ctx = { serviceKey: "st1:p-close:a", serviceDate: "2026-07-26" };
  await headerDown(ctx);
  const { gates: [row] } = holdAppends(t, "4242");
  taperRow(ctx, 4242);
  await row.started;
  const closing = sampleArchive.closeService(ctx.serviceKey);
  setImmediate(row.release);
  await closing;
  assert.equal(row.landed, true, "close resolved with a queued row still unwritten");
});

test("closeService waits for a row queued while it was waiting", async (t) => {
  const ctx = { serviceKey: "st1:p-close:e", serviceDate: "2026-07-26" };
  await headerDown(ctx);
  const { gates: [first, second] } = holdAppends(t, "4646", "4747");
  taperRow(ctx, 4646);
  await first.started;
  const closing = sampleArchive.closeService(ctx.serviceKey);
  taperRow(ctx, 4747); // the next tick, while the first is still out
  first.release();
  await second.started;
  setImmediate(second.release);
  await closing;
  assert.equal(second.landed, true, "close resolved with a row queued during its wait still unwritten");
});

test("flush() still waits for a row queued before closeService", async (t) => {
  const ctx = { serviceKey: "st1:p-close:b", serviceDate: "2026-07-26" };
  await headerDown(ctx);
  const { gates: [row] } = holdAppends(t, "4343");
  taperRow(ctx, 4343);
  await row.started;
  const closing = sampleArchive.closeService(ctx.serviceKey);
  setImmediate(row.release);
  await sampleArchive.flush();
  assert.equal(row.landed, true, "flush() missed a row queued before the close");
  await closing;
});

test("a row after closeService never shares the file with a writer still appending", async (t) => {
  const ctx = { serviceKey: "st1:p-close:c", serviceDate: "2026-07-26" };
  await headerDown(ctx);
  const held = holdAppends(t, "4444", "4545");
  const [first, next] = held.gates;
  taperRow(ctx, 4444);
  await first.started;
  const closing = sampleArchive.closeService(ctx.serviceKey);
  taperRow(ctx, 4545); // the taper's next tick, while the first row is still out
  next.release(); // not held itself: only counted
  // A second writer appends it at once. One writer queues it behind the first,
  // so stop waiting for it after 100 ms.
  await Promise.race([next.started, new Promise((resolve) => setTimeout(resolve, 100))]);
  first.release();
  await closing;
  await sampleArchive.flush();
  assert.equal(held.mostAtOnce, 1, "two writers appended to one file at once");
  const r = await rows(ctx, "attendance.csv");
  assert.deepEqual(r.slice(1).map((row) => row[1]), ["1", "4444", "4545"], "rows out of order or missing");
});

test("closeService keeps the writers of a service that is open again", async () => {
  const ctx = { serviceKey: "st1:p-close:d", serviceDate: "2026-07-26" };
  sampleArchive.recordEvent(ctx, "pco", "item", "one");
  assert.equal(await sampleArchive.closeService(ctx.serviceKey, () => true), false);
  sampleArchive.recordEvent(ctx, "pco", "item", "two");
  await sampleArchive.flush();
  assert.equal((await rows(ctx, "events.csv")).length, 3);
  assert.equal(await sampleArchive.closeService(ctx.serviceKey), true);
});

test("a merge waits for a source row still queued, and moves it", async (t) => {
  const src = { serviceKey: "st1:p-merge:9am", serviceDate: "2026-07-26" };
  const tgt = { serviceKey: "st1:p-merge:11am", serviceDate: "2026-07-26" };
  await headerDown(src);
  await headerDown(tgt);
  const { gates: [row] } = holdAppends(t, "4848");
  taperRow(src, 4848);
  await row.started;
  // Let the row land only once the merge has read the source (a merge that
  // does not wait reads it at once), or after 100 ms (one that waits reads
  // nothing until the row is down).
  const realRead = fsDefault.readFile;
  let sourceRead!: () => void;
  const readDone = new Promise<void>((resolve) => (sourceRead = resolve));
  t.mock.method(fsDefault, "readFile", (async (...args: Parameters<typeof realRead>) => {
    const out = await realRead(...args);
    if (String(args[0]).startsWith(dirFor(src))) sourceRead();
    return out;
  }) as never);
  syncBuiltinESMExports();
  const merging = sampleArchive.mergeInto(src, tgt);
  await Promise.race([readDone, new Promise((resolve) => setTimeout(resolve, 100))]);
  row.release();
  const moved = await merging;
  assert.equal(moved.attendance, 2, "the queued row was not moved");
  const r = await rows(tgt, "attendance.csv");
  assert.ok(r.some((cells) => cells.includes("4848")), "the queued row is not in the merged file");
  await assert.rejects(fs.stat(dirFor(src)), "the source archive was left behind");
});
