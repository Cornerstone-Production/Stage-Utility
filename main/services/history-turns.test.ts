// History changes, archive exports and archive imports take turns (inTurn in
// history-edit.ts). What is told to one that waits, and that nothing is applied after
// its caller was told it was not. Real stores and files in a temp data dir, on a mocked
// clock; fs is wrapped only to hold one call.

import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { strFromU8, unzipSync } from "fflate";

import { recordConsole } from "./fixtures/console-record.js";
import { timelineItem, timelineRecord } from "./fixtures/history-records.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("history-turns-", { home: true });

const { serviceDirPath } = await import("./archive/archive-paths.js");
const { buildArchive, exportArchive, importArchive } = await import("./archive/archive-bundle.js");
const { backupScheduler } = await import("./backup-scheduler.js");
const { sampleArchive } = await import("./archive/sample-archive.js");
const { editServiceWindow, HISTORY_BUSY, rebuildServiceBaptisms, rebuildServiceRecords, setItemCounted } = await import("./history-edit.js");
const { replyMessage, replyStatus } = await import("./reply-error.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");

const DATE = "2026-09-20";
const stillWriting = (what: string) => `The disk has not finished writing ${what} in 30 seconds. Nothing was changed; check the disk, and try again once it answers.`;
/** The browser's own limit for each of these (HISTORY_ANSWER_MS). */
const BROWSER_MS = 300_000;

const recorded = (serviceKey: string) =>
  serviceTimelineStore.upsert(timelineRecord({ serviceKey, serviceDate: DATE, startedAt: `${DATE}T14:00:00.000Z`, endedAt: `${DATE}T15:00:00.000Z`, items: [timelineItem()] }));
const counted = async (serviceKey: string) => (await serviceTimelineStore.get(serviceKey))?.items[0]?.counted;

/** What performance.now() answers under clock(): moved by pass() and by a test, never by setTime(), as setting a machine's clock does not move it. */
let elapsed = 0;
const clock = (t: TestContext) => {
  elapsed = 0;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(`${DATE}T18:00:00.000Z`) });
  t.mock.method(performance, "now", () => elapsed);
};

/** Let real file work and its callbacks run; the mocked clock drives none of it. */
const turns = async (n = 200) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};
/** Move the clock on in the steps a waiting change looks in. */
const pass = async (t: TestContext, ms: number) => {
  for (let left = ms; left > 0; left -= 1_000) {
    elapsed += Math.min(1_000, left);
    t.mock.timers.tick(Math.min(1_000, left));
    await turns(3);
  }
};

/** What a call was answered, once it has been: "done", or its status and sentence. */
function answer(p: Promise<unknown>) {
  const said: { is: string | null } = { is: null };
  p.then(() => (said.is = "done"), (err: unknown) => (said.is = `${replyStatus(err)} ${replyMessage(err)}`));
  return said;
}

/** Rebuild `serviceKey`, and wait until it is waiting for its own rows to land: the clock is moved only then. */
async function rebuildAtItsRows(t: TestContext, serviceKey: string) {
  const flush = t.mock.method(sampleArchive, "flush");
  const said = answer(rebuildServiceRecords(serviceKey));
  while (flush.mock.callCount() === 0) await turns(1);
  return said;
}

/** Hold the first call of fs[fn] on a path under `under` until `open`. */
function holdAt(t: TestContext, fn: "readFile" | "appendFile", under: string) {
  const real = fsp[fn] as (...args: unknown[]) => Promise<unknown>;
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let held = false;
  t.mock.method(fsp, fn, (async (...args: unknown[]) => {
    if (!held && String(args[0]).startsWith(under)) {
      held = true;
      reached();
      await opened;
    }
    return real(...args);
  }) as never);
  syncBuiltinESMExports();
  t.after(() => {
    open();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { arrived, open };
}

test("while a write is stuck, the rebuild waiting on it, a change behind it, a new change and an import are refused, and none is applied when it answers", { timeout: 20_000 }, async (t) => {
  const said = recordConsole(t);
  await recorded("stuck");
  await recorded("other");
  const before = JSON.stringify(await serviceTimelineStore.get("stuck"));
  const archive = await buildArchive();
  clock(t);
  const write = holdAt(t, "appendFile", serviceDirPath("stuck", DATE));
  sampleArchive.recordEvent({ serviceKey: "stuck", serviceDate: DATE }, "pco", "item", "Song", { itemId: "i9", plannedLengthSec: 60, preService: false });
  await write.arrived;

  const rebuild = await rebuildAtItsRows(t, "stuck");
  const behind = answer(setItemCounted("other", "i1", false));
  await pass(t, 29_000);
  assert.deepEqual([rebuild.is, behind.is], [null, null], "answered before the write was taken as stuck");
  await pass(t, 2_000);
  const sentence = stillWriting(`events.csv of ${DATE}_stuck`);
  const refused = `409 ${sentence}`;
  assert.deepEqual([rebuild.is, behind.is], [refused, refused]);

  assert.equal(said.matching(/^\[history\] a rebuild of stuck was refused after waiting \d+ s: /).length, 1);

  const asked = [setItemCounted("other", "i1", false), rebuildServiceBaptisms("other"), importArchive(archive)];
  const later = asked.map(answer);
  await Promise.allSettled(asked);
  assert.deepEqual(later.map((a) => a.is), [refused, refused, refused]);
  assert.deepEqual(said.matching("[history] an archive import"), [`[history] an archive import was refused after waiting 0 s: ${sentence}`]);

  write.open();
  await sampleArchive.flush();
  // An export has its turn after anything still queued.
  await buildArchive();
  assert.equal(JSON.stringify(await serviceTimelineStore.get("stuck")), before, "the refused rebuild was applied when the write answered");
  assert.equal(await counted("other"), undefined, "a refused change was applied when the write answered");
});

test("while a write is stuck, an export and a backup are written all the same", { timeout: 20_000 }, async (t) => {
  recordConsole(t);
  await recorded("copied");
  await backupScheduler.setSchedule({ enabled: false, includeArchive: true });
  t.after(() => backupScheduler.stop());
  clock(t);
  const write = holdAt(t, "appendFile", serviceDirPath("copied", DATE));
  sampleArchive.recordSpl({ serviceKey: "copied", serviceDate: DATE }, "i1", "Song", { dbA: 70 });
  await write.arrived;
  await pass(t, 31_000);

  const holds = (zip: Uint8Array) => Object.keys(JSON.parse(strFromU8(unzipSync(zip)["stores/service-timeline.json"]!)).services).includes("copied");
  assert.ok(holds((await exportArchive()).zip));
  assert.equal((await backupScheduler.runNow()).lastError, null);
  const dir = await backupScheduler.destinationDir();
  const wrote = (await fsp.readdir(dir)).sort();
  assert.deepEqual(wrote.map((n) => n.replace(/\d{4}-.*\./, ".")), ["archive-.zip", "config-.json"]);
  assert.ok(holds(await fsp.readFile(path.join(dir, wrote[0]!))));
});

test("the refusal names the stuck service as History does, and counts the other files", { timeout: 20_000 }, async (t) => {
  recordConsole(t);
  const K = "named";
  await recorded(K);
  t.mock.method(serviceTimelineRecorder, "getCurrent", () => timelineRecord({ serviceKey: K, serviceDate: DATE, planTitle: "Harvest\nSunday" }));
  clock(t);
  const spl = holdAt(t, "appendFile", serviceDirPath(K, DATE));
  sampleArchive.recordSpl({ serviceKey: K, serviceDate: DATE }, "i1", "Song", { dbA: 70 });
  await spl.arrived;
  const people = holdAt(t, "appendFile", serviceDirPath(K, DATE));
  sampleArchive.recordAttendance({ serviceKey: K, serviceDate: DATE }, { attendance: 7 });
  await people.arrived;
  await pass(t, 31_000);
  await assert.rejects(setItemCounted(K, "i1", false), { message: stillWriting(`spl.csv of "Harvest\\nSunday" (${DATE}) and 1 more file`) });
});

test("a rebuild whose rows land too slowly to finish is refused, though no one write is stuck", { timeout: 20_000 }, async (t) => {
  const said = recordConsole(t);
  await recorded("slow");
  clock(t);
  const writes: (() => void)[] = [];
  let answering = false;
  const real = fsp.appendFile;
  t.mock.method(fsp, "appendFile", (async (...args: Parameters<typeof real>) => {
    if (!answering) await new Promise<void>((resolve) => writes.push(resolve));
    return real(...args);
  }) as never);
  syncBuiltinESMExports();
  const answerAll = () => {
    answering = true;
    for (const land of writes.splice(0)) land();
  };
  t.after(() => {
    answerAll();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const landed = async () => {
    while (writes.length === 0) await turns(1);
    writes.shift()!();
  };
  for (const itemId of ["i1", "i2"]) sampleArchive.recordEvent({ serviceKey: "slow", serviceDate: DATE }, "pco", "item", "Song", { itemId, plannedLengthSec: 60, preService: false });
  const rebuild = await rebuildAtItsRows(t, "slow");
  await pass(t, 20_000);
  await landed(); // the first row's header, and then the row: one write, answered at 20 s
  await landed();
  while (writes.length === 0) await turns(1); // the second row is out
  await pass(t, 11_000);
  assert.equal(rebuild.is, `409 ${stillWriting("this recording's rows")}`);
  assert.equal(said.matching("has not answered").length, 0, "setup: a write was taken as stuck");
  answerAll();
  await sampleArchive.flush();
});

for (const { name, stuck, afterMs, told } of [
  { name: "a write is stuck", stuck: true, afterMs: 31_000, told: stillWriting(`spl.csv of ${DATE}_wait-writer`) },
  { name: "the wait nears the browser's limit", stuck: false, afterMs: 241_000, told: HISTORY_BUSY },
]) {
  test(`a change behind an export that does not end is refused once ${name}, before the browser gives up, and never applied`, { timeout: 20_000 }, async (t) => {
    const said = recordConsole(t);
    const K = stuck ? "wait-stuck" : "wait-long";
    await recorded(K);
    const dir = serviceDirPath(K, DATE);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, "spl.csv"), "at,dbA\n");
    clock(t);
    const read = holdAt(t, "readFile", path.join(dir, "spl.csv"));
    const building = buildArchive();
    const exporting = answer(building);
    await read.arrived;
    const waiting = answer(setItemCounted(K, "i1", false));
    if (stuck) {
      const write = holdAt(t, "appendFile", serviceDirPath("wait-writer", DATE));
      sampleArchive.recordSpl({ serviceKey: "wait-writer", serviceDate: DATE }, "i1", "Song", { dbA: 70 });
      await write.arrived;
    }
    await pass(t, afterMs - 2_000);
    assert.equal(waiting.is, null, "refused too soon");
    await pass(t, 2_000);
    assert.equal(waiting.is, `409 ${told}`);
    assert.equal(exporting.is, null, "setup: the export ended");
    assert.ok(afterMs < BROWSER_MS);
    assert.equal(said.matching(/^\[history\] an item counted change was refused after waiting \d+ s: /).length, 1);

    read.open();
    await building;
    await turns();
    assert.equal(await counted(K), undefined, "a refused change was applied when its turn came");
  });
}

// The record as the operator was asked about it has one item outside the window; the
// archive's has three.
for (const { name, importWhen } of [
  { name: "waited behind an import", importWhen: "waiting" },
  { name: "was given while an import came and went", importWhen: "asking" },
] as const) {
  test(`a confirmed trim that ${name} asks again with what would go now`, { timeout: 20_000 }, async (t) => {
    recordConsole(t);
    const K = `trim-${importWhen}`;
    const at = (min: number) => `${DATE}T14:${String(min).padStart(2, "0")}:00.000Z`;
    const record = (starts: number[]) =>
      serviceTimelineStore.upsert(timelineRecord({ serviceKey: K, serviceDate: DATE, startedAt: at(0), endedAt: at(50), items: starts.map((m, i) => timelineItem({ itemId: `i${i}`, sequence: i, startedAt: at(m), endedAt: at(m + 5) })) }));
    const items = async () => (await serviceTimelineStore.get(K))?.items.length;
    await record([0, 20, 30, 40]);
    const zip = await buildArchive();
    await record([0, 20]);
    const ask = () => editServiceWindow(K, { endedAt: at(10) });
    const confirm = () => editServiceWindow(K, { endedAt: at(10), trim: true });
    const would = (n: string) => ({ code: "trims-data", message: `That window would delete ${n} recorded outside it. Nothing was changed.` });

    await assert.rejects(ask(), would("1 timeline item"));
    const inItsTurn = t.mock.method(serviceTimelineStore, "listStrict"); // the first thing an import reads there
    const importing = importArchive(zip, { mode: "replace" });
    if (importWhen === "asking") await importing;
    while (inItsTurn.mock.callCount() === 0) await turns(1);
    await assert.rejects(confirm(), would("3 timeline items"));
    await importing;
    assert.equal(await items(), 4, "it was trimmed all the same");
    await buildArchive(); // an export changes nothing, so the answer stands
    await confirm();
    assert.equal(await items(), 1);
  });
}

test("a change whose turn comes after the limit is refused, though nothing looked while it waited", { timeout: 20_000 }, async (t) => {
  recordConsole(t);
  await recorded("stalled");
  const dir = serviceDirPath("stalled", DATE);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, "spl.csv"), "at,dbA\n");
  clock(t);
  const read = holdAt(t, "readFile", path.join(dir, "spl.csv"));
  const building = buildArchive();
  await read.arrived;
  const change = setItemCounted("stalled", "i1", false);
  // As packing a large archive does to the server: the time goes by and no timer runs.
  elapsed += 241_000;
  read.open();
  await assert.rejects(change, { message: HISTORY_BUSY });
  await building;
  assert.equal(await counted("stalled"), undefined);
});

test("an export behind one whose read never returns is refused, and the next is made once it does", { timeout: 20_000 }, async (t) => {
  recordConsole(t);
  await recorded("unread");
  const dir = serviceDirPath("unread", DATE);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, "spl.csv"), "at,dbA\n");
  clock(t);
  const read = holdAt(t, "readFile", path.join(dir, "spl.csv"));
  const first = buildArchive();
  await read.arrived;
  const second = answer(buildArchive());
  await pass(t, 239_000);
  assert.equal(second.is, null, "refused too soon");
  await pass(t, 2_000);
  assert.equal(second.is, `409 ${HISTORY_BUSY}`);
  read.open();
  await first;
  await buildArchive();
});

for (const { name, byMs } of [
  { name: "back", byMs: -3_600_000 },
  { name: "forward", byMs: 3_600_000 },
]) {
  test(`the server's clock set ${name} an hour does not move the limit on a wait`, { timeout: 20_000 }, async (t) => {
    recordConsole(t);
    const K = `clock-${name}`;
    await recorded(K);
    const dir = serviceDirPath(K, DATE);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, "spl.csv"), "at,dbA\n");
    clock(t);
    const read = holdAt(t, "readFile", path.join(dir, "spl.csv"));
    const building = buildArchive();
    await read.arrived;
    const waiting = answer(setItemCounted(K, "i1", false));
    await pass(t, 9_000);
    // Between one look and the next being armed: a mocked timer is armed for a time of day, where a real one is not.
    elapsed += 1_000;
    t.mock.timers.tick(1_000);
    t.mock.timers.setTime(Date.now() + byMs);
    await turns(3);
    await pass(t, 229_000);
    assert.equal(waiting.is, null, "refused too soon");
    await pass(t, 2_000);
    assert.equal(waiting.is, `409 ${HISTORY_BUSY}`);
    read.open();
    await building;
    assert.equal(await counted(K), undefined);
  });
}

test("a change that waited is applied, and says what for", { timeout: 20_000 }, async (t) => {
  const said = recordConsole(t);
  await recorded("logged");
  const dir = serviceDirPath("logged", DATE);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, "spl.csv"), "at,dbA\n");
  clock(t);
  const read = holdAt(t, "readFile", path.join(dir, "spl.csv"));
  const exporting = buildArchive();
  await read.arrived;
  const waiting = setItemCounted("logged", "i1", false);
  await pass(t, 12_000);
  read.open();
  await Promise.all([exporting, waiting]);
  assert.equal(await counted("logged"), false);
  assert.deepEqual(said.matching(/^\[history\] .* waited/), ["[history] an item counted change waited 12 s behind an archive export"]);

  // Asked in the same moment as the export, so before that has its turn: not named after the last one to have had it.
  said.lines.length = 0;
  const again = holdAt(t, "readFile", path.join(dir, "spl.csv"));
  const both = [buildArchive(), setItemCounted("logged", "i1", true)];
  await again.arrived;
  await pass(t, 6_000);
  again.open();
  await Promise.all(both);
  assert.deepEqual(said.matching(/^\[history\] .* waited/), ["[history] an item counted change waited 6 s behind another History change"]);
});

for (const kind of ["export", "import"] as const) {
  test(`a change behind an ${kind} that fails is applied`, { timeout: 20_000 }, async (t) => {
    recordConsole(t);
    const K = `after-${kind}`;
    await recorded(K);
    const zip = await buildArchive();
    let fail!: () => void;
    const failing = new Promise<never>((_, reject) => (fail = () => reject(new Error("the disk said no"))));
    // Both read every timeline record in their turn.
    const list = t.mock.method(serviceTimelineStore, "listStrict", () => failing);
    const ahead: Promise<unknown> = kind === "export" ? buildArchive() : importArchive(zip);
    const failed = assert.rejects(ahead, /the disk said no/);
    while (list.mock.callCount() === 0) await turns(1);
    const change = setItemCounted(K, "i1", false);
    const waiting = answer(change);
    await turns();
    assert.equal(waiting.is, null);
    fail();
    await failed;
    await change;
    assert.equal(await counted(K), false);
  });
}
