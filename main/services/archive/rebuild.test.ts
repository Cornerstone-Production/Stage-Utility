import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { captureConsole } from "../fixtures/capture-console.js";

tempDataDir("rebuild-");

const { sampleArchive } = await import("./sample-archive.js");
const { archivedSampleCount, rebuildSplItems, rebuildSplRecord } = await import("./rebuild.js");
const { addLeqSample } = await import("../spl-leq.js");
const { serviceDirPath } = await import("./archive-paths.js");

const CTX = { serviceKey: "st1:p1:t9", serviceDate: "2026-07-26" };

/**
 * Write a spl.csv by hand.
 *
 * sampleArchive stamps `at` with the wall clock, so it cannot produce rows an
 * hour apart. A run split is decided on those stamps, so the fixture has to.
 */
async function writeSplCsv(
  ctx: { serviceKey: string; serviceDate: string },
  rows: { at: string; itemId: string; item: string; v: number }[],
): Promise<void> {
  const dir = serviceDirPath(ctx.serviceKey, ctx.serviceDate);
  await fs.mkdir(dir, { recursive: true });
  const lines = ["at,itemId,item,SPL A Slow", ...rows.map((r) => `${r.at},${r.itemId},${r.item},${r.v}`)];
  await fs.writeFile(path.join(dir, "spl.csv"), lines.join("\n") + "\n", "utf8");
}

/** The same fold the live recorder does, as an independent reference. */
function expectedLeq(values: number[]): number {
  let leq: number | null = null;
  let count = 0;
  for (const v of values) {
    leq = addLeqSample(leq, count, v);
    count += 1;
  }
  return leq as number;
}

test("a rebuild reproduces the fold the live recorder computed", async () => {
  // Dynamic material — the case where an arithmetic mean of decibels goes wrong,
  // so a rebuild that silently used the wrong formula would show up here.
  const welcome = [88.2, 91.4, 79.0, 103.6, 85.1];
  const song = [95.0, 97.2, 99.9];
  for (const v of welcome) sampleArchive.recordSpl(CTX, "i1", "Welcome", { "SPL A Slow": v });
  for (const v of song) sampleArchive.recordSpl(CTX, "i2", "Song", { "SPL A Slow": v });
  await sampleArchive.flush();

  const items = await rebuildSplItems(CTX.serviceKey, CTX.serviceDate);
  assert.ok(items, "the service has an archive");
  assert.equal(items.length, 2);

  const [a, b] = items;
  assert.equal(a.itemId, "i1");
  assert.equal(a.title, "Welcome");
  assert.equal(a.metrics["SPL A Slow"].count, welcome.length);
  assert.equal(a.metrics["SPL A Slow"].max, 103.6);
  assert.ok(
    Math.abs((a.metrics["SPL A Slow"].leq as number) - expectedLeq(welcome)) < 1e-9,
    `${a.metrics["SPL A Slow"].leq} vs ${expectedLeq(welcome)}`,
  );

  assert.equal(b.itemId, "i2");
  assert.equal(b.metrics["SPL A Slow"].count, song.length);
  assert.equal(b.metrics["SPL A Slow"].max, 99.9);
  assert.ok(Math.abs((b.metrics["SPL A Slow"].leq as number) - expectedLeq(song)) < 1e-9);
});

test("energy averaging is not an arithmetic mean — the rebuild would fail if it were", () => {
  const values = [88.2, 91.4, 79.0, 103.6, 85.1];
  const arithmetic = values.reduce((s, v) => s + v, 0) / values.length;
  assert.ok(
    expectedLeq(values) - arithmetic > 3,
    "on dynamic material the energy average sits well above the arithmetic mean",
  );
});

test("item order and timestamps come back", async () => {
  const items = (await rebuildSplItems(CTX.serviceKey, CTX.serviceDate))!;
  assert.deepEqual(
    items.map((i) => i.sequence),
    [0, 1],
  );
  for (const it of items) {
    assert.ok(it.startedAt, "start stamped from the first sample");
    assert.ok(it.endedAt, "end stamped from the last");
    assert.ok(Date.parse(it.endedAt) >= Date.parse(it.startedAt));
  }
});

test("every metric is rebuilt, not just the primary one", async () => {
  const ctx = { serviceKey: "st1:p2:t1", serviceDate: "2026-07-26" };
  sampleArchive.recordSpl(ctx, "i1", "Song", { "SPL A Slow": 90, "LAeq 10": 85, "SPL C Fast": 99 });
  sampleArchive.recordSpl(ctx, "i1", "Song", { "SPL A Slow": 92, "LAeq 10": 86, "SPL C Fast": 101 });
  await sampleArchive.flush();

  const items = (await rebuildSplItems(ctx.serviceKey, ctx.serviceDate))!;
  assert.deepEqual(Object.keys(items[0].metrics).sort(), ["LAeq 10", "SPL A Slow", "SPL C Fast"]);
  assert.equal(items[0].metrics["SPL C Fast"].max, 101);
});

test("samples that rolled to a second file are included", async () => {
  const ctx = { serviceKey: "st1:p3:t1", serviceDate: "2026-07-26" };
  sampleArchive.recordSpl(ctx, "i1", "Song", { "SPL A Slow": 90 });
  await sampleArchive.flush();
  // A meter starting to report a new metric mid-service rolls the file.
  sampleArchive.recordSpl(ctx, "i1", "Song", { "SPL A Slow": 92, "LAeq 10": 80 });
  await sampleArchive.flush();

  const items = (await rebuildSplItems(ctx.serviceKey, ctx.serviceDate))!;
  assert.equal(items[0].metrics["SPL A Slow"].count, 2, "both files were read");
  assert.equal(items[0].metrics["LAeq 10"].count, 1);
});

// A rebuild has to split runs the same way the live recorder does. Otherwise a
// mid-service restart undoes the fix: the recorder gives a re-run item its own
// entry, and resumeRecord rebuilds from the archive and merges the two back into
// one — the exact levels the split exists to keep apart.
test("a re-run item rebuilds as two entries, not one", async () => {
  const ctx = { serviceKey: "st1:rerun:t1", serviceDate: "2026-09-18" };
  await writeSplCsv(ctx, [
    { at: "2026-09-18T23:23:46.000Z", itemId: "doors", item: "Doors", v: 104 },
    { at: "2026-09-18T23:24:46.000Z", itemId: "doors", item: "Doors", v: 102 },
    // The second service's Doors, 1h 18m later.
    { at: "2026-09-19T00:43:15.000Z", itemId: "doors", item: "Doors", v: 78 },
    { at: "2026-09-19T00:44:15.000Z", itemId: "doors", item: "Doors", v: 76 },
  ]);

  const items = (await rebuildSplItems(ctx.serviceKey, ctx.serviceDate))!;
  assert.equal(items.length, 2, "both runs folded into one entry");
  assert.equal(items[0].metrics["SPL A Slow"].max, 104, "the first run's peak");
  assert.equal(items[0].metrics["SPL A Slow"].count, 2);
  assert.equal(items[0].endedAt, "2026-09-18T23:24:46.000Z");
  assert.equal(items[1].metrics["SPL A Slow"].max, 78, "the re-run's own peak");
  assert.equal(items[1].metrics["SPL A Slow"].count, 2);
  assert.equal(items[1].startedAt, "2026-09-19T00:43:15.000Z");
  assert.notEqual(items[0].sequence, items[1].sequence, "two runs cannot share a sequence");
});

test("samples inside one run stay in one entry however many there are", async () => {
  const ctx = { serviceKey: "st1:onerun:t1", serviceDate: "2026-09-18" };
  await writeSplCsv(ctx, [
    { at: "2026-09-18T23:23:46.000Z", itemId: "song", item: "Song", v: 90 },
    { at: "2026-09-18T23:28:46.000Z", itemId: "song", item: "Song", v: 95 },
    { at: "2026-09-18T23:33:46.000Z", itemId: "song", item: "Song", v: 92 },
  ]);
  const items = (await rebuildSplItems(ctx.serviceKey, ctx.serviceDate))!;
  assert.equal(items.length, 1, "a five-minute sampling gap is not a new run");
  assert.equal(items[0].metrics["SPL A Slow"].count, 3);
});

/** A stored record with `items`, for the rebuildSplRecord cases below. */
function priorRecord(ctx: { serviceKey: string; serviceDate: string }, items: unknown[]) {
  return {
    serviceKey: ctx.serviceKey,
    serviceTypeId: "st1",
    serviceTypeName: "Sunday",
    planId: "p1",
    planTitle: "A Plan",
    seriesTitle: null,
    serviceDate: ctx.serviceDate,
    serviceTimeId: "t1",
    serviceTimeStartsAt: null,
    meterId: "m1",
    metricKey: "SPL A Slow",
    startedAt: "2026-09-18T23:23:00.000Z",
    endedAt: null,
    items,
  };
}

function priorItem(over: Record<string, unknown>) {
  return {
    itemId: "doors",
    title: "Doors",
    itemType: "item",
    sequence: 0,
    metrics: {},
    maxSpl: null,
    avgSpl: null,
    sampleCount: 0,
    startedAt: "",
    endedAt: null,
    ...over,
  };
}

test("a rebuilt re-run keeps a unique sequence even when the prior record had one entry", async () => {
  const ctx = { serviceKey: "st1:rerun:t1", serviceDate: "2026-09-18" };
  const record = priorRecord(ctx, [priorItem({ sequence: 0 })]);
  const out = (await rebuildSplRecord(record as never))!;
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0].itemType, "item", "the first run pairs with the prior entry");
  assert.equal(out.items[0].sequence, 0);
  assert.equal(out.items[1].sequence, 1, "the re-run must not inherit the first run's sequence");
  assert.equal(out.items[1].maxSpl, 78, "the primary-metric mirror is the re-run's own");
});

// The prior record's fields are paired with the rebuilt runs BY RUN. Pairing on
// the id alone hands the second run whatever the first run's plan row said, and
// nothing in the archive can correct it: itemType comes from Planning Center,
// not from a sample.
test("a second run takes its own prior entry's item type, not the first run's", async () => {
  const ctx = { serviceKey: "st1:rerun:t1", serviceDate: "2026-09-18" };
  const record = priorRecord(ctx, [
    priorItem({ sequence: 0, itemType: "item" }),
    // The same id, re-run as a different kind of plan item — which is exactly
    // what a reprise of a song inside a media block looks like.
    priorItem({ sequence: 1, itemType: "media" }),
  ]);
  const out = (await rebuildSplRecord(record as never))!;
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0].itemType, "item");
  assert.equal(out.items[1].itemType, "media", "the second run was given the first run's item type");
});

// `sequence` is the run's place in the SERVICE. Carrying the prior record's
// numbers instead put a re-run at the bottom of the table — its fresh number was
// above every carried one — and needed a uniquing pass behind it that masked the
// pairing above.
test("runs are numbered in the order they happened, whatever the prior record numbered them", async () => {
  const ctx = { serviceKey: "st1:rerun:t1", serviceDate: "2026-09-18" };
  const record = priorRecord(ctx, [
    // A prior record whose numbers do not match the archive's order at all.
    priorItem({ sequence: 9 }),
    priorItem({ sequence: 4 }),
  ]);
  const out = (await rebuildSplRecord(record as never))!;
  assert.deepEqual(
    out.items.map((i) => i.sequence),
    [0, 1],
    "sequences must be the chronological index of the run",
  );
  assert.equal(out.items[0].startedAt, "2026-09-18T23:23:46.000Z", "the earlier run must come first");
  assert.equal(out.items[1].startedAt, "2026-09-19T00:43:15.000Z", "the re-run must not sort to the bottom");
});

test("a service with no archive rebuilds to null rather than an empty record", async () => {
  assert.equal(await rebuildSplItems("st1:never:t1", "2020-01-01"), null);
  assert.equal(await archivedSampleCount("st1:never:t1", "2020-01-01"), 0);
});

test("rebuilding a record keeps its identity and the fields samples cannot carry", async () => {
  const record = {
    serviceKey: CTX.serviceKey,
    serviceTypeId: "st1",
    serviceTypeName: "Sunday",
    planId: "p1",
    planTitle: "A Plan",
    seriesTitle: null,
    serviceDate: CTX.serviceDate,
    serviceTimeId: "t9",
    serviceTimeStartsAt: null,
    meterId: "m1",
    metricKey: "SPL A Slow",
    startedAt: "2026-07-26T09:00:00.000Z",
    endedAt: "2026-07-26T10:15:00.000Z",
    items: [
      { itemId: "i1", title: "Welcome", itemType: "song", sequence: 0, metrics: {}, maxSpl: null, avgSpl: null, sampleCount: 0, startedAt: "", endedAt: null },
    ],
  };
  const out = (await rebuildSplRecord(record as never))!;
  assert.equal(out.planTitle, "A Plan", "identity is not in the samples and is preserved");
  assert.equal(out.serviceTimeId, "t9");
  assert.equal(out.items[0].itemType, "song", "item type comes from the plan, carried from the prior record");
  assert.equal(out.items[0].maxSpl, 103.6, "primary-metric mirror repopulated");
  assert.equal(out.items[0].sampleCount, 5);
});

test("rows are folded in time order, not the order of the files they are in", async () => {
  // A column set that comes back resumes the earlier rolled file, and a file
  // the appender passed over is resumed once it reads again, so spl.csv can
  // hold a row later than one in spl.2.csv. An item's last row is its end.
  const ctx = { serviceKey: "st1:p1:order", serviceDate: "2026-10-18" };
  const dir = serviceDirPath(ctx.serviceKey, ctx.serviceDate);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "spl.csv"),
    "at,itemId,item,laeq\n2026-10-18T14:00:00.000Z,i1,Song,90\n2026-10-18T14:02:00.000Z,i1,Song,92\n",
  );
  await fs.writeFile(path.join(dir, "spl.2.csv"), "at,itemId,item,laeq,lceq\n2026-10-18T14:01:00.000Z,i1,Song,91,95\n");
  const items = (await rebuildSplItems(ctx.serviceKey, ctx.serviceDate))!;
  assert.equal(items.length, 1);
  assert.equal(items[0].startedAt, "2026-10-18T14:00:00.000Z");
  assert.equal(items[0].endedAt, "2026-10-18T14:02:00.000Z", "the item ended at the row read last, not the latest");
});

test("a sample row whose stamp cannot be read starts and ends no item, and is counted", async (t) => {
  // Taken as it was, a torn stamp became an item's endedAt (the last row of
  // a run) or its startedAt (the first), which every chart then placed nowhere.
  const warned: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => void warned.push(String(args[0])));
  const ctx = { serviceKey: "st1:pTorn:t9", serviceDate: "2026-07-26" };
  await writeSplCsv(ctx, [
    { at: "2026-07-26T09:00:0", itemId: "i1", item: "Welcome", v: 70 },
    { at: "2026-07-26T09:00:01.000Z", itemId: "i1", item: "Welcome", v: 80 },
    { at: "2026-07-26T09:00:02.000Z", itemId: "i1", item: "Welcome", v: 85 },
    { at: "2026-07-26T09:0", itemId: "i1", item: "Welcome", v: 90 },
  ]);
  const items = (await rebuildSplItems(ctx.serviceKey, ctx.serviceDate))!;
  assert.deepEqual(
    items.map((i) => [i.startedAt, i.endedAt, i.metrics["SPL A Slow"]!.count]),
    [["2026-07-26T09:00:01.000Z", "2026-07-26T09:00:02.000Z", 2]],
  );
  assert.deepEqual(warned, ["[spl-history] rebuild of st1:pTorn:t9: skipped 2 sample row(s) with an unreadable timestamp"]);
});

// A 1 Hz meter writes 120,000 rows in about 33 hours, and a merged target holds
// both services' rows in one file. Rows spread into a call's arguments overflow
// the stack well before that (a 200,000-row spl.csv failed to rebuild on resume).
test("a rebuild reads a raw file of 300,000 rows", async () => {
  const ctx = { serviceKey: "st1:big:t1", serviceDate: "2026-07-26" };
  const dir = serviceDirPath(ctx.serviceKey, ctx.serviceDate);
  await fs.mkdir(dir, { recursive: true });
  const start = Date.parse("2026-07-26T00:00:00.000Z");
  const lines = ["at,itemId,item,SPL A Slow"];
  for (let i = 0; i < 300_000; i++) lines.push(`${new Date(start + i * 1000).toISOString()},i1,Song,90`);
  await fs.writeFile(path.join(dir, "spl.csv"), lines.join("\n") + "\n", "utf8");

  const rebuilt = await rebuildSplRecord({
    serviceKey: ctx.serviceKey,
    serviceDate: ctx.serviceDate,
    metricKey: "SPL A Slow",
    items: [],
  } as unknown as Parameters<typeof rebuildSplRecord>[0]);
  const counted = (rebuilt?.items ?? []).reduce((n, it) => n + (it.metrics["SPL A Slow"]?.count ?? 0), 0);
  assert.equal(counted, 300_000);
});

test("a rebuild from fewer readings than the record holds keeps the record and says so", async (t) => {
  const lines = captureConsole(t, "warn");
  const ctx = { serviceKey: "st1:shrunk:t1", serviceDate: "2026-09-19" };
  await writeSplCsv(ctx, [{ at: "2026-09-19T14:00:00.000Z", itemId: "song", item: "Song", v: 90 }]);
  const stat = (count: number) => ({ "SPL A Slow": { max: 95, avg: null, leq: 92, count } });
  // The record holds the earlier item too, whose rows are no longer in this folder.
  const earlier = priorItem({ itemId: "doors", metrics: stat(40), sampleCount: 40 });
  const later = priorItem({ itemId: "song", title: "Song", sequence: 1, metrics: stat(1), sampleCount: 1 });
  assert.equal(await rebuildSplRecord(priorRecord(ctx, [earlier, later]) as never), null, "rebuilt from fewer readings than stored");
  assert.match(lines.join("\n"), /st1:shrunk:t1: its raw rows hold 1 reading\(s\), fewer than the 41 its record holds/);
  // As many as stored, or more: rebuilt.
  assert.ok(await rebuildSplRecord(priorRecord(ctx, [later]) as never), "a rebuild from as many readings was refused");
});
