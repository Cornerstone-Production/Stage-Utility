import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

import { strToU8, unzipSync, zipSync } from "fflate";
import { captureConsoleDuringAsync } from "../fixtures/capture-console.js";
import { tearing } from "../fixtures/tear-writes.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dataDir = tempDataDir("archive-bundle-");

const { ARCHIVE_KIND, buildArchive, importArchive, inspectArchive } = await import("./archive-bundle.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { parseRows: parseRowsForTest } = await import("../csv.js");

function record(serviceKey: string, serviceDate: string, planTitle = "Plan") {
  return {
    serviceKey,
    serviceTypeId: "st1",
    serviceTypeName: "Sunday",
    planId: "p1",
    planTitle,
    seriesTitle: null,
    serviceDate,
    serviceTimeId: "t9",
    serviceTimeStartsAt: null,
    meterId: null,
    metricKey: null,
    startedAt: `${serviceDate}T09:00:00.000Z`,
    endedAt: `${serviceDate}T10:15:00.000Z`,
    items: [],
  } as never;
}

async function writeRaw(dir: string, body: string): Promise<string> {
  const full = path.join(dataDir, "archive", dir);
  await fs.mkdir(full, { recursive: true });
  await fs.writeFile(path.join(full, "spl.csv"), body);
  return full;
}

test("bundles the raw files and the derived records", async () => {
  await splHistoryStore.upsert(record("st1:p1:t9", "2026-07-26"));
  await writeRaw("2026-07-26_st1-p1-t9", "at,db\n2026-07-26T09:00:00.000Z,90\n");

  const files = unzipSync(await buildArchive());
  const names = Object.keys(files);
  assert.ok(names.includes("manifest.json"), names.join());
  assert.ok(names.includes("archive/2026-07-26_st1-p1-t9/spl.csv"), names.join());
  assert.ok(names.includes("stores/spl-history.json"), names.join());

  const m = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
  assert.equal(m.kind, ARCHIVE_KIND);
  assert.equal(m.version, 1);
  assert.deepEqual(
    m.services.map((s: { serviceKey: string }) => s.serviceKey),
    ["st1:p1:t9"],
  );
  assert.equal(m.services[0].dir, "2026-07-26_st1-p1-t9");
});

test("inspect reports which services are new and which are already here", async () => {
  const zip = await buildArchive();
  const plan = await inspectArchive(zip);
  assert.equal(plan.identicalServices.length, 1, "this box produced it, byte for byte");
  assert.equal(plan.differingServices.length, 0);
  assert.equal(plan.newServices.length, 0);

  await splHistoryStore.delete("st1:p1:t9");
  const after = await inspectArchive(zip);
  assert.equal(after.newServices.length, 1);
  assert.equal(after.identicalServices.length, 0);
});

test("a service already here with matching content is identical, not merely present", async () => {
  await splHistoryStore.upsert(record("st1:pSame:t1", "2026-09-06"));
  const zip = await buildArchive();
  const plan = await inspectArchive(zip);
  assert.ok(
    plan.identicalServices.some((s) => s.serviceKey === "st1:pSame:t1"),
    JSON.stringify(plan.identicalServices),
  );
  assert.ok(!plan.differingServices.some((s) => s.serviceKey === "st1:pSame:t1"));
});

test("a service whose local copy has since changed is reported as differing", async () => {
  await splHistoryStore.upsert(record("st1:pDiff:t1", "2026-09-13"));
  const zip = await buildArchive();
  await splHistoryStore.upsert(record("st1:pDiff:t1", "2026-09-13", "edited since the archive"));

  const plan = await inspectArchive(zip);
  assert.ok(
    plan.differingServices.some((s) => s.serviceKey === "st1:pDiff:t1"),
    JSON.stringify(plan.differingServices),
  );
  assert.ok(!plan.identicalServices.some((s) => s.serviceKey === "st1:pDiff:t1"));
});

test("field order alone never counts as a difference", async () => {
  // Same data, keys emitted in a different order — a record round-tripped through
  // another tool would otherwise read as changed and prompt a pointless decision.
  const forward = record("st1:pOrder:t1", "2026-09-20") as unknown as Record<string, unknown>;
  const reversed = Object.fromEntries(Object.entries(forward).reverse());
  await splHistoryStore.upsert(forward as never);
  const zip = await buildArchive();
  await splHistoryStore.upsert(reversed as never);

  const plan = await inspectArchive(zip);
  assert.ok(
    plan.identicalServices.some((s) => s.serviceKey === "st1:pOrder:t1"),
    JSON.stringify(plan.differingServices),
  );
});

test("a config snapshot is rejected by name, not read as an empty archive", async () => {
  const snapshot = zipSync({
    "manifest.json": strToU8(JSON.stringify({ kind: "stage-utility-config", version: 1, files: {} })),
  });
  await assert.rejects(() => inspectArchive(snapshot), /not a Stage Utility data archive/i);
});

test("a newer schema version is refused with the version in the message", async () => {
  const future = zipSync({
    "manifest.json": strToU8(JSON.stringify({ kind: ARCHIVE_KIND, version: 99, services: [] })),
  });
  await assert.rejects(() => inspectArchive(future), /version 99/);
});

test("a zip with no manifest is refused", async () => {
  await assert.rejects(() => inspectArchive(zipSync({ "spl.csv": strToU8("at,db\n") })), /no manifest/i);
});

test("something that is not a zip at all is refused", async () => {
  await assert.rejects(() => inspectArchive(strToU8("just some text")), /not a readable zip/i);
});

test("the config snapshot json — the realistic mistake — is named, not called an unreadable zip", async () => {
  // The real file: plain JSON, so it never reaches the manifest kind check.
  const snapshot = strToU8(
    JSON.stringify({ kind: "stage-utility-config", version: 1, appVersion: "1.6.0", files: { "views.json": {} } }),
  );
  await assert.rejects(() => inspectArchive(snapshot), /config snapshot.*Config snapshots/is);
});

test("importing a service this box does not have adds it, raw files and all", async () => {
  await splHistoryStore.upsert(record("st1:pX:t1", "2026-08-02"));
  const dir = await writeRaw("2026-08-02_st1-pX-t1", "at,db\n2026-08-02T09:00:00.000Z,88\n");
  const zip = await buildArchive();

  await splHistoryStore.delete("st1:pX:t1");
  await fs.rm(dir, { recursive: true, force: true });

  const res = await importArchive(zip);
  assert.ok(res.added.includes("st1:pX:t1"), JSON.stringify(res));
  assert.ok(await splHistoryStore.get("st1:pX:t1"), "derived record restored");
  assert.equal(await fs.readFile(path.join(dir, "spl.csv"), "utf8"), "at,db\n2026-08-02T09:00:00.000Z,88\n");
});

test("an import whose gap repair fails answers without the data folder's path, and the log keeps the cause", async (t: TestContext) => {
  const { attendanceStore } = await import("../attendance-store.js");
  await splHistoryStore.upsert(record("st1:pGap:t1", "2026-08-09"));
  const zip = await buildArchive();
  await splHistoryStore.delete("st1:pGap:t1");

  const named = path.join(dataDir, "attendance", "2026-08-09.json");
  // The import reads this box's records several times before the repair; only the repair's
  // read, which comes after the records have landed, fails.
  const read = attendanceStore.list.bind(attendanceStore);
  t.mock.method(attendanceStore, "list", async () => {
    if (new Error().stack?.includes("repairBootCloseGaps")) throw new Error(`EIO: i/o error, read '${named}'`);
    return read();
  });
  let res: Awaited<ReturnType<typeof importArchive>> | undefined;
  const warned = await captureConsoleDuringAsync(["warn"], async () => {
    res = await importArchive(zip);
  });

  // Rides back to the browser (archive-routes.ts) and shows in the Data panel.
  assert.ok(res?.gapRepairFailed, JSON.stringify(res));
  assert.ok(!res.gapRepairFailed.includes(dataDir), `the reply names the server's data folder: ${res.gapRepairFailed}`);
  assert.ok(warned.some((w) => w.startsWith("[archive]") && w.includes(named)), `the log lost the cause: ${warned.join("\n")}`);
});

test("importing the same archive twice is a no-op the second time", async () => {
  const zip = await buildArchive();
  const first = await importArchive(zip);
  const second = await importArchive(zip);
  assert.equal(second.added.length, 0, JSON.stringify(second));
  assert.equal(second.replaced.length, 0);
  assert.deepEqual(second.skipped.sort(), [...first.added, ...first.skipped].sort());
});

test("a service already present is skipped, not overwritten", async () => {
  await splHistoryStore.upsert(record("st1:pY:t1", "2026-08-09"));
  const zip = await buildArchive();
  await splHistoryStore.upsert(record("st1:pY:t1", "2026-08-09", "MINE - do not clobber"));

  const res = await importArchive(zip);
  assert.ok(res.skipped.includes("st1:pY:t1"), JSON.stringify(res));
  assert.equal((await splHistoryStore.get("st1:pY:t1"))!.planTitle, "MINE - do not clobber");
});

test("replace only touches the service that differs", async () => {
  const zip = await buildArchive();
  await splHistoryStore.upsert(record("st1:pY:t1", "2026-08-09", "MINE"));

  const res = await importArchive(zip, { mode: "replace" });
  assert.deepEqual(res.replaced, ["st1:pY:t1"]);
  assert.equal((await splHistoryStore.get("st1:pY:t1"))!.planTitle, "MINE - do not clobber");
  assert.ok(res.skipped.includes("st1:pX:t1"), "the identical service is left alone");
});

test("a corrupt member aborts the whole import with nothing written", async () => {
  const before = JSON.stringify(await splHistoryStore.list());
  const bad = zipSync({
    "manifest.json": strToU8(
      JSON.stringify({
        kind: ARCHIVE_KIND,
        version: 1,
        appVersion: "0",
        createdAt: "2026-08-09T00:00:00.000Z",
        services: [{ serviceKey: "st1:pZ:t1", serviceDate: "2026-08-16", dir: null }],
      }),
    ),
    "stores/spl-history.json": strToU8("{ this is not json"),
  });

  await assert.rejects(() => importArchive(bad), /unreadable/i);
  assert.equal(JSON.stringify(await splHistoryStore.list()), before, "nothing was written");
});

test("a service with no raw files still imports its derived record", async () => {
  const zip = zipSync({
    "manifest.json": strToU8(
      JSON.stringify({
        kind: ARCHIVE_KIND,
        version: 1,
        appVersion: "0",
        createdAt: "2026-08-09T00:00:00.000Z",
        services: [{ serviceKey: "st1:pOld:t1", serviceDate: "2025-01-05", dir: null }],
      }),
    ),
    "stores/spl-history.json": strToU8(
      JSON.stringify({ services: { "st1:pOld:t1": record("st1:pOld:t1", "2025-01-05") } }),
    ),
  });
  const res = await importArchive(zip);
  assert.ok(res.added.includes("st1:pOld:t1"), JSON.stringify(res));
  assert.ok(await splHistoryStore.get("st1:pOld:t1"));
});

test("merge fills the gap without touching what this box already recorded", async () => {
  // A box that recorded only the second half; the archive has the first half.
  const full = {
    ...(record("st1:pMerge:t1", "2026-10-04") as unknown as Record<string, unknown>),
    items: [
      { itemId: "i1", title: "Welcome", sequence: 0, metrics: {}, maxSpl: 80, sampleCount: 1, startedAt: "2026-10-04T09:00:00.000Z", endedAt: "2026-10-04T09:05:00.000Z" },
      { itemId: "i2", title: "Song", sequence: 1, metrics: {}, maxSpl: 95, sampleCount: 1, startedAt: "2026-10-04T09:05:00.000Z", endedAt: "2026-10-04T09:10:00.000Z" },
    ],
  };
  await splHistoryStore.upsert(full as never);
  const dir = await writeRaw("2026-10-04_st1-pMerge-t1", "at,db\n09:00,80\n09:05,95\n");
  const zip = await buildArchive();

  // Now this box only has the second item, with its own figure, and only the later row.
  await splHistoryStore.upsert({
    ...full,
    items: [{ itemId: "i2", title: "Song", sequence: 1, metrics: {}, maxSpl: 91, sampleCount: 1, startedAt: "2026-10-04T09:05:00.000Z", endedAt: "2026-10-04T09:10:00.000Z" }],
  } as never);
  await fs.writeFile(path.join(dir, "spl.csv"), "at,db\n09:05,91\n");

  const res = await importArchive(zip, { mode: "merge" });
  assert.deepEqual(res.merged, ["st1:pMerge:t1"]);
  assert.equal(res.replaced.length, 0);

  const after = (await splHistoryStore.get("st1:pMerge:t1"))! as unknown as {
    items: { itemId: string; maxSpl: number }[];
  };
  assert.deepEqual(after.items.map((i) => i.itemId), ["i1", "i2"], "missing item filled in");
  assert.equal(after.items[1].maxSpl, 91, "the item this box recorded is untouched");

  const csv = await fs.readFile(path.join(dir, "spl.csv"), "utf8");
  assert.deepEqual(parseRowsForTest(csv), [
    ["at", "db"],
    ["09:00", "80"],
    ["09:05", "91"],
    // A different reading at the same stamp is another row, not a duplicate.
    ["09:05", "95"],
  ]);
});

test("merge is idempotent end to end", async () => {
  const zip = await buildArchive();
  // Differs from the archive's copy, so the first import has something to merge.
  await splHistoryStore.upsert({ ...((await splHistoryStore.get("st1:pMerge:t1")) as object), meterId: "m2" } as never);
  const once = await importArchive(zip, { mode: "merge" });
  assert.deepEqual(once.merged, ["st1:pMerge:t1"]);
  const before = JSON.stringify(await splHistoryStore.get("st1:pMerge:t1"));
  await importArchive(zip, { mode: "merge" });
  assert.equal(JSON.stringify(await splHistoryStore.get("st1:pMerge:t1")), before);
});

test("merging another box's attendance puts both recordings in one frame", async () => {
  // Box A opened the 9am at a raw count of 500; box B, restarted ten minutes in,
  // at 520. Each stores the raw counter minus its own baseline, and their clocks
  // never stamp the same instant, so an unshifted union read every B sample
  // twenty people low across the whole overlap. Through the real import.
  const { attendanceStore } = await import("../attendance-store.js");
  const key = "st1:pAtt:t1";
  const t9 = Date.parse("2026-10-18T09:00:00.000Z");
  const raw = (m: number) => 500 + 2 * m;
  const box = (from: number, to: number, skewSec: number) => {
    const minutes = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    return {
      ...(record(key, "2026-10-18") as unknown as Record<string, unknown>),
      items: undefined,
      attendanceBaseline: raw(from),
      totalAttendance: raw(to),
      samples: minutes.map((m) => ({
        t: new Date(t9 + m * 60_000 + skewSec * 1000).toISOString(),
        attendance: raw(m) - raw(from),
        occupancy: 300,
      })),
      peakAttendance: raw(to) - raw(from),
      peakOccupancy: 300,
      minOccupancy: 300,
      lastAttendance: raw(to) - raw(from),
      lastOccupancy: 300,
    };
  };
  await attendanceStore.upsert(box(10, 30, 7) as never); // box B's recording, exported
  const zip = await buildArchive();
  await attendanceStore.upsert(box(0, 25, 0) as never); // what this box, A, holds

  const res = await importArchive(zip, { mode: "merge" });

  assert.ok(res.merged.includes(key), JSON.stringify(res));
  const after = (await attendanceStore.get(key))!;
  assert.equal(after.attendanceBaseline, 500);
  const series = after.samples.map((s) => s.attendance);
  for (let i = 1; i < series.length; i++) {
    assert.ok(series[i]! >= series[i - 1]!, `saw-tooth at sample ${i}: ${series.slice(Math.max(0, i - 2), i + 2).join(", ")}`);
  }
  assert.equal(after.lastAttendance, raw(30) - 500);
});

test("an attendance merge it could not align, or that left samples out, says so on [archive] lines", async () => {
  const { attendanceStore } = await import("../attendance-store.js");
  const key = "st1:pAttWarn:t1";
  const base = {
    ...(record(key, "2026-10-19") as unknown as Record<string, unknown>),
    items: undefined,
    totalAttendance: 0, peakAttendance: 0, peakOccupancy: 300, minOccupancy: 300, lastAttendance: 0, lastOccupancy: 300,
  };
  const sample = (min: number) => ({ t: `2026-10-19T09:${String(min).padStart(2, "0")}:07.000Z`, attendance: min, occupancy: 300 });
  // The archive's copy: a baseline that is not a number, and one sample that
  // is not a reading.
  await attendanceStore.upsert({ ...base, attendanceBaseline: "520", samples: [sample(1), { t: "2026-10-19T09:02:07.000Z", occupancy: 300 }] } as never);
  const zip = await buildArchive();
  await attendanceStore.upsert({ ...base, attendanceBaseline: 500, samples: [sample(3), sample(4)] } as never);

  let res: Awaited<ReturnType<typeof importArchive>> | undefined;
  const warned = await captureConsoleDuringAsync(["warn"], async () => {
    res = await importArchive(zip, { mode: "merge" });
  });
  assert.ok(warned.some((w) => w.startsWith("[archive]") && w.includes("without aligning")), warned.join("\n"));
  assert.ok(warned.some((w) => w.startsWith("[archive]") && w.includes("left out 1 attendance sample")), warned.join("\n"));
  assert.deepEqual(res?.samplesLeftOut, [{ serviceKey: key, count: 1 }]);
});

// A legacy archive (no baseline: raw counts) converts this box's record to
// raw counts to join it. That changes what its figures mean, so the import
// says so, once the record is saved.
test("an import that converts this box's attendance to raw counts says so", async () => {
  const { attendanceStore } = await import("../attendance-store.js");
  const key = "st1:pAttRaw:t1";
  const base = {
    ...(record(key, "2026-10-21") as unknown as Record<string, unknown>),
    items: undefined,
    totalAttendance: 0, peakAttendance: 0, peakOccupancy: 300, minOccupancy: 300, lastAttendance: 0, lastOccupancy: 300,
  };
  const sample = (min: number, attendance: number) => ({ t: `2026-10-21T09:${String(min).padStart(2, "0")}:07.000Z`, attendance, occupancy: 300 });
  await attendanceStore.upsert({ ...base, attendanceBaseline: null, samples: [sample(1, 501), sample(2, 502)] } as never);
  const zip = await buildArchive();
  await attendanceStore.upsert({ ...base, attendanceBaseline: 510, samples: [sample(10, 0), sample(11, 4)] } as never);

  const logged = await captureConsoleDuringAsync(["log"], async () => {
    await importArchive(zip, { mode: "merge" });
  });
  assert.equal(logged.filter((l) => l.startsWith(`[archive] import into ${key}:`) && l.includes("converted to raw counts")).length, 1, logged.join("\n"));
  const stored = (await attendanceStore.get(key))!;
  assert.equal(stored.attendanceBaseline, null);
  assert.deepEqual(stored.samples.map((x) => x.attendance), [501, 502, 510, 514]);
});

test("an import over a record whose baseline disagrees with the other box's is joined unshifted, and says why", async () => {
  // This box's record carries the already-baselined 0 a v1.9.3 Recalculate
  // wrote; its samples and total still say the service began at raw 500.
  const { attendanceStore } = await import("../attendance-store.js");
  const key = "st1:pAttOld:t1";
  const box = (from: number, to: number, skewSec: number, baseline: number) => ({
    ...(record(key, "2026-10-20") as unknown as Record<string, unknown>),
    items: undefined,
    attendanceBaseline: baseline,
    totalAttendance: 500 + 2 * to,
    samples: Array.from({ length: to - from + 1 }, (_, i) => ({
      t: new Date(Date.parse("2026-10-20T09:00:00.000Z") + (from + i) * 60_000 + skewSec * 1000).toISOString(),
      attendance: 2 * (from + i) - 2 * from,
      occupancy: 300,
    })),
    peakAttendance: 2 * (to - from), peakOccupancy: 300, minOccupancy: 300, lastAttendance: 2 * (to - from), lastOccupancy: 300,
  });
  await attendanceStore.upsert(box(5, 15, 7, 510) as never); // the archive's honest copy
  const zip = await buildArchive();
  await attendanceStore.upsert(box(0, 10, 0, 0) as never); // this box, baseline rewritten to 0

  const warned = await captureConsoleDuringAsync(["warn"], () => importArchive(zip, { mode: "merge" }));
  const after = (await attendanceStore.get(key))!;
  assert.ok(Math.max(...after.samples.map((x) => x.attendance)) < 100, "the archive's samples were shifted by the whole morning");
  assert.ok(warned.some((w) => w.startsWith("[archive]") && w.includes("disagree by about")), warned.join("\n"));
});

test("mode applies to every service already here, with no per-key list", async () => {
  await splHistoryStore.upsert(record("st1:pBulkA:t1", "2026-11-01"));
  await splHistoryStore.upsert(record("st1:pBulkB:t1", "2026-11-08"));
  const zip = await buildArchive();
  await splHistoryStore.upsert(record("st1:pBulkA:t1", "2026-11-01", "edited A"));
  await splHistoryStore.upsert(record("st1:pBulkB:t1", "2026-11-08", "edited B"));

  const res = await importArchive(zip, { mode: "replace" });
  assert.ok(res.replaced.includes("st1:pBulkA:t1"), JSON.stringify(res.replaced));
  assert.ok(res.replaced.includes("st1:pBulkB:t1"));
  assert.ok(!res.skipped.includes("st1:pBulkA:t1"), "a differing service is not skipped under mode replace");
  assert.ok(!res.skipped.includes("st1:pBulkB:t1"));
  assert.equal((await splHistoryStore.get("st1:pBulkA:t1"))!.planTitle, "Plan");
  assert.equal((await splHistoryStore.get("st1:pBulkB:t1"))!.planTitle, "Plan");
});

test("the default mode is skip — an import with no choice changes nothing", async () => {
  await splHistoryStore.upsert(record("st1:pBulkA:t1", "2026-11-01", "mine again"));
  const res = await importArchive(await buildArchive());
  assert.equal(res.replaced.length, 0);
  assert.equal(res.merged.length, 0);
  assert.equal((await splHistoryStore.get("st1:pBulkA:t1"))!.planTitle, "mine again");
});

test("mode does not touch services that are already identical", async () => {
  // The readout promises a count of DIFFERING services; the result has to match it,
  // or "50 differ" comes back as "merged 56" and the operator was told the wrong thing.
  await splHistoryStore.upsert(record("st1:pSameAsArchive:t1", "2026-12-06"));
  const zip = await buildArchive();
  const plan = await inspectArchive(zip);
  const res = await importArchive(zip, { mode: "merge" });

  assert.ok(res.skipped.includes("st1:pSameAsArchive:t1"), "identical service left alone");
  assert.ok(!res.merged.includes("st1:pSameAsArchive:t1"));
  assert.equal(
    res.merged.length + res.replaced.length,
    plan.differingServices.length,
    "exactly the services the readout said would change",
  );
});

test("a merge whose write tears leaves this box's own CSV whole", async () => {
  await splHistoryStore.upsert(record("st1:pTorn:t1", "2026-10-05"));
  const dir = await writeRaw("2026-10-05_st1-pTorn-t1", "at,db\n09:00,80\n");
  const zip = await buildArchive();
  // This box's copy has since moved on, so the service differs and merges.
  await splHistoryStore.upsert({ ...(record("st1:pTorn:t1", "2026-10-05") as object), meterId: "m2" } as never);
  const mine = "at,db\n09:05,91\n";
  await fs.writeFile(path.join(dir, "spl.csv"), mine);

  // A full card under the CSV: its write gets three bytes down, then fails. The
  // record store's own writes go through untouched.
  let res!: Awaited<ReturnType<typeof importArchive>>;
  await tearing((file) => file.includes("spl.csv"), async () => {
    res = await importArchive(zip, { mode: "merge" });
  });

  assert.ok(res.rawFilesFailed.some((f) => f.file.endsWith("spl.csv") && /ENOSPC/.test(f.reason)), JSON.stringify(res.rawFilesFailed));
  assert.ok(res.rawFilesFailed.every((f) => f.keptHere === true), "the file this machine had is not marked as kept");
  assert.equal(await fs.readFile(path.join(dir, "spl.csv"), "utf8"), mine, "the rows this box recorded survived the failed write");
  assert.deepEqual((await fs.readdir(dir)).filter((n) => n.endsWith(".tmp")), [], "no scratch file left beside it");
});

// ── A raw file this box cannot read ──

/** File permissions do not stop root, so these skip there. */
const asRoot = process.getuid?.() === 0;

test("merge leaves a CSV this box cannot read as it is, and reports it", { skip: asRoot }, async () => {
  // Taken for "nothing here yet", the archive's rows replaced the box's own.
  await splHistoryStore.upsert(record("st1:pUnread:t1", "2026-10-11"));
  const dir = await writeRaw("2026-10-11_st1-pUnread-t1", "at,db\n09:00,80\n");
  const zip = await buildArchive();
  // This box's copy has since moved on, so the service differs and merges.
  await splHistoryStore.upsert({ ...(record("st1:pUnread:t1", "2026-10-11") as object), meterId: "m2" } as never);
  const mine = "at,db\n09:00,80\n09:05,91\n";
  const file = path.join(dir, "spl.csv");
  await fs.writeFile(file, mine);
  await fs.chmod(file, 0o000);
  let res;
  try {
    res = await importArchive(zip, { mode: "merge" });
  } finally {
    await fs.chmod(file, 0o644);
  }
  assert.equal(await fs.readFile(file, "utf8"), mine, "the rows this box recorded were replaced");
  assert.deepEqual(
    res.rawFilesFailed.map((f) => f.file),
    ["2026-10-11_st1-pUnread-t1/spl.csv"],
  );
  assert.match(res.rawFilesFailed[0].reason, /EACCES/);
  // The report is answered to the browser: the code and the reason, with no file on this server named.
  assert.ok(!res.rawFilesFailed[0].reason.includes(file), `the report names the file: ${res.rawFilesFailed[0].reason}`);
  assert.ok(!res.rawFilesFailed[0].reason.includes(dir), `the report names the folder: ${res.rawFilesFailed[0].reason}`);
});

test("an export fails, naming the file and no path, on a raw file it cannot read", { skip: asRoot }, async () => {
  const dir = await writeRaw("2026-10-12_st1-pRaw-t1", "at,db\n09:00,80\n");
  await fs.chmod(path.join(dir, "spl.csv"), 0o000);
  try {
    await assert.rejects(buildArchive(), (err: Error) => {
      assert.equal(err.name, "StoreReadError");
      assert.equal(err.message, "spl.csv in archive folder 2026-10-12_st1-pRaw-t1 could not be read (EACCES)");
      return true;
    });
  } finally {
    await fs.chmod(path.join(dir, "spl.csv"), 0o644);
  }
});

test("an export fails rather than leaving out a raw archive it cannot list", { skip: asRoot }, async () => {
  const root = path.join(dataDir, "archive");
  await fs.mkdir(root, { recursive: true });
  await fs.chmod(root, 0o000);
  try {
    await assert.rejects(buildArchive(), { name: "StoreReadError", code: "EACCES", message: /^The archive folder archive could not be read/ });
  } finally {
    await fs.chmod(root, 0o755);
  }
});

// ── A raw CSV whose columns are not this box's ──
//
// mergeCsv cannot interleave rows across two column sets, and the import used
// to keep this box's file and drop the archive's rows without a word. Now the
// archive is refused, before anything is written.

/** Every file under the data folder and its bytes. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const e of await fs.readdir(root, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) {
      const full = path.join(e.parentPath, e.name);
      out.set(path.relative(root, full), (await fs.readFile(full)).toString("base64"));
    }
  }
  return out;
}

test("a merge whose raw CSV has other columns than this box's is refused, with nothing written", async () => {
  const key = "st1:pCols:t1";
  await splHistoryStore.upsert(record(key, "2026-10-06"));
  const dir = await writeRaw("2026-10-06_st1-pCols-t1", "at,LAeq\n2026-10-06T09:00:00.000Z,80\n");
  const zip = await buildArchive();
  // This box's copy has since moved on, with a meter reporting another metric.
  await splHistoryStore.upsert({ ...(record(key, "2026-10-06") as object), meterId: "m2" } as never);
  await fs.writeFile(path.join(dir, "spl.csv"), "at,Peak\n2026-10-06T09:05:00.000Z,101\n");
  const before = await snapshot(dataDir);

  const warned = await captureConsoleDuringAsync(["warn"], () =>
    assert.rejects(importArchive(zip, { mode: "merge" }), /spl\.csv for st1:pCols:t1: its columns are not the ones this machine recorded.*Nothing was written/),
  );
  assert.deepEqual(await snapshot(dataDir), before, "a file changed");
  assert.ok(warned.some((l) => l.includes("[archive] refused an archive") && l.includes("spl.csv")), warned.join("\n"));
});

test("a merge whose raw CSV has this box's columns still merges", async () => {
  const key = "st1:pColsSame:t1";
  await splHistoryStore.upsert(record(key, "2026-10-07"));
  const dir = await writeRaw("2026-10-07_st1-pColsSame-t1", "at,db\n2026-10-07T09:00:00.000Z,80\n");
  const zip = await buildArchive();
  await splHistoryStore.upsert({ ...(record(key, "2026-10-07") as object), meterId: "m2" } as never);
  await fs.writeFile(path.join(dir, "spl.csv"), "at,db\n2026-10-07T09:05:00.000Z,91\n");
  const res = await importArchive(zip, { mode: "merge" });
  assert.ok(res.merged.includes(key));
  assert.equal(
    await fs.readFile(path.join(dir, "spl.csv"), "utf8"),
    "at,db\n2026-10-07T09:00:00.000Z,80\n2026-10-07T09:05:00.000Z,91\n",
  );
});

test("a merge keeps an archive's row stamped in the same millisecond as a different row here, and collapses a true duplicate", async () => {
  const key = "st1:pSameMs:t1";
  await splHistoryStore.upsert(record(key, "2026-10-08"));
  const dir = await writeRaw("2026-10-08_st1-pSameMs-t1", "at,db\n2026-10-08T09:00:00.000Z,80\n2026-10-08T09:01:00.000Z,81\n");
  const zip = await buildArchive();
  // This box's copy kept the 09:01 row's stamp with another reading, as a
  // redundant pair's two boxes would have.
  await splHistoryStore.upsert({ ...(record(key, "2026-10-08") as object), meterId: "m2" } as never);
  await fs.writeFile(path.join(dir, "spl.csv"), "at,db\n2026-10-08T09:00:00.000Z,80\n2026-10-08T09:01:00.000Z,99\n");
  const res = await importArchive(zip, { mode: "merge" });
  assert.ok(res.merged.includes(key));
  assert.equal(
    await fs.readFile(path.join(dir, "spl.csv"), "utf8"),
    "at,db\n2026-10-08T09:00:00.000Z,80\n2026-10-08T09:01:00.000Z,99\n2026-10-08T09:01:00.000Z,81\n",
  );
});

// ── After a raw write that FAILED ──
//
// A failed write is not a stop: the service's records land, so History shows
// it, and the file is missing. Importing again takes the service for identical
// and brings in each raw file missing here (the per-file fill), which is the
// only thing that repairs it. A file this machine already had is not
// rewritten: Replace mine over it leaves this machine's copy, as the panel and
// docs/data-archive.md say.

test("a raw file whose write failed is brought in by the next import, and the one after writes nothing", async () => {
  const key = "st1:pFailedNew:t1";
  const dirName = "2026-10-21_st1-pFailedNew-t1";
  await splHistoryStore.upsert(record(key, "2026-10-21"));
  const archived = "at,db\n2026-10-21T09:00:00.000Z,80\n";
  const dir = await writeRaw(dirName, archived);
  const zip = await buildArchive();
  // This machine has never seen the service.
  await splHistoryStore.delete(key);
  await fs.rm(dir, { recursive: true });
  const file = path.join(dir, "spl.csv");
  // New here, so not counted as an identical service missing a file.
  const missingAtFirst = (await inspectArchive(zip)).identicalMissingFiles;

  let first!: Awaited<ReturnType<typeof importArchive>>;
  await captureConsoleDuringAsync(["log", "warn", "error"], () =>
    tearing((f) => f.includes(dirName), async () => {
      first = await importArchive(zip);
    }),
  );
  assert.ok(first.added.includes(key), JSON.stringify(first));
  assert.deepEqual(first.rawFilesFailed.map((f) => f.file), [`${dirName}/spl.csv`]);
  assert.ok(!first.rawFilesFailed[0]!.stopped);
  assert.ok(!first.rawFilesFailed[0]!.keptHere, "a file that was not here is marked as kept");
  assert.ok(await splHistoryStore.get(key), "the records did not land");
  await assert.rejects(fs.stat(file), /ENOENT/, "the torn write left a file behind");
  // The preview counts it, so the panel offers the import that brings it in.
  const missingBefore = (await inspectArchive(zip)).identicalMissingFiles;
  assert.equal(missingBefore, missingAtFirst + 1, "the service missing its file is not counted exactly once");

  let second!: Awaited<ReturnType<typeof importArchive>>;
  const secondLines = await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    second = await importArchive(zip);
  });
  assert.deepEqual(second.rawFilesFailed, []);
  assert.ok(second.skipped.includes(key), JSON.stringify(second));
  assert.equal(await fs.readFile(file, "utf8"), archived, "the retry did not bring the file in");
  assert.ok(secondLines.some((l) => l.includes(`brought in 1 raw file(s) of ${key}`)), secondLines.join("\n"));
  assert.ok(second.filled.includes(key), JSON.stringify(second.filled));
  assert.equal((await inspectArchive(zip)).identicalMissingFiles, missingBefore - 1);

  const { mtimeMs } = await fs.stat(file);
  const thirdLines = await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    const third = await importArchive(zip);
    assert.deepEqual(third.rawFilesFailed, []);
    assert.ok(!third.filled.includes(key));
  });
  assert.equal((await fs.stat(file)).mtimeMs, mtimeMs, "a third import wrote the file again");
  assert.ok(!thirdLines.some((l) => l.includes(`brought in`) && l.includes(key)), thirdLines.join("\n"));
});

test("Replace mine whose raw write failed over a file here leaves this machine's copy, and importing again does not replace it", async () => {
  const key = "st1:pFailedOver:t1";
  const dirName = "2026-10-22_st1-pFailedOver-t1";
  await splHistoryStore.upsert(record(key, "2026-10-22", "Archived"));
  const dir = await writeRaw(dirName, "at,db\n2026-10-22T09:00:00.000Z,80\n");
  const zip = await buildArchive();
  await splHistoryStore.upsert(record(key, "2026-10-22", "Mine"));
  const mine = "at,db\n2026-10-22T09:05:00.000Z,91\n";
  const file = path.join(dir, "spl.csv");
  await fs.writeFile(file, mine);

  let first!: Awaited<ReturnType<typeof importArchive>>;
  await captureConsoleDuringAsync(["log", "warn", "error"], () =>
    tearing((f) => f.includes(dirName), async () => {
      first = await importArchive(zip, { mode: "replace" });
    }),
  );
  assert.ok(first.replaced.includes(key), JSON.stringify(first));
  assert.deepEqual(first.rawFilesFailed.map((f) => f.file), [`${dirName}/spl.csv`]);
  assert.equal(first.rawFilesFailed[0]!.keptHere, true, "the file this machine had is not marked as kept");
  assert.equal((await splHistoryStore.get(key))!.planTitle, "Archived", "the records were not replaced");
  assert.equal(await fs.readFile(file, "utf8"), mine);

  // The records now match the archive's: the retry takes the service for identical.
  const second = await importArchive(zip, { mode: "replace" });
  assert.deepEqual(second.rawFilesFailed, []);
  assert.ok(second.skipped.includes(key), JSON.stringify(second));
  assert.equal(await fs.readFile(file, "utf8"), mine, "the known gap closed: update the panel's failed-write sentence and docs/data-archive.md");
});

// ── keptHere: which failed writes left this machine's own file ──
//
// The panel says "keeps its own copy" (Replace mine) or "holds this machine's
// rows only" (Merge) only for a failed write over a file that was here. A
// file that was not here is simply missing, and importing again fills it.

/** A record and a spl.csv for `key`, archived; then `after` shapes this machine. */
async function failedWrite(
  key: string,
  date: string,
  mode: "skip" | "merge" | "replace",
  after: (dir: string) => Promise<void>,
): Promise<Awaited<ReturnType<typeof importArchive>>> {
  const dirName = `${date}_${key.replaceAll(":", "-")}`;
  await splHistoryStore.upsert(record(key, date, "Archived"));
  const dir = await writeRaw(dirName, `at,db\n${date}T09:00:00.000Z,80\n`);
  const zip = await buildArchive();
  await after(dir);
  let res!: Awaited<ReturnType<typeof importArchive>>;
  await captureConsoleDuringAsync(["log", "warn", "error"], () =>
    tearing((f) => f.includes(dirName), async () => {
      res = await importArchive(zip, { mode });
    }),
  );
  assert.deepEqual(res.rawFilesFailed.map((f) => f.file), [`${dirName}/spl.csv`]);
  return res;
}

test("a failed write of a new service's file, an identical service's fill, or a merged service's absent file is not marked kept", async () => {
  // New: neither record nor file here.
  const fresh = await failedWrite("st1:pKeptNew:t1", "2026-11-02", "merge", async (dir) => {
    await splHistoryStore.delete("st1:pKeptNew:t1");
    await fs.rm(dir, { recursive: true });
  });
  // Identical: the record here, the file not.
  const fill = await failedWrite("st1:pKeptFill:t1", "2026-11-03", "merge", async (dir) => {
    await fs.rm(path.join(dir, "spl.csv"));
  });
  // Differing, merged: no such file here yet.
  const merged = await failedWrite("st1:pKeptMerged:t1", "2026-11-04", "merge", async (dir) => {
    await splHistoryStore.upsert(record("st1:pKeptMerged:t1", "2026-11-04", "Mine"));
    await fs.rm(path.join(dir, "spl.csv"));
  });
  assert.ok(merged.merged.includes("st1:pKeptMerged:t1"), JSON.stringify(merged));
  for (const res of [fresh, fill, merged]) assert.equal(res.rawFilesFailed[0]!.keptHere, undefined, JSON.stringify(res.rawFilesFailed));
});

test("a failed write over a file this machine has is marked kept, under Merge and under Replace mine", async () => {
  for (const mode of ["merge", "replace"] as const) {
    const key = `st1:pKeptOver-${mode}:t1`;
    const res = await failedWrite(key, mode === "merge" ? "2026-11-05" : "2026-11-06", mode, async (dir) => {
      await splHistoryStore.upsert(record(key, mode === "merge" ? "2026-11-05" : "2026-11-06", "Mine"));
      await fs.writeFile(path.join(dir, "spl.csv"), "at,db\n2026-11-05T09:05:00.000Z,91\n");
    });
    assert.equal(res.rawFilesFailed[0]!.keptHere, true, `${mode}: ${JSON.stringify(res.rawFilesFailed)}`);
  }
});

// ── A fill takes only what is missing ──

for (const mode of ["skip", "merge", "replace"] as const) {
  test(`${mode}: an identical service brings in its missing raw file and leaves the one it has, though it differs`, async () => {
    const key = `st1:pFillOnly-${mode}:t1`;
    const date = { skip: "2026-11-07", merge: "2026-11-08", replace: "2026-11-09" }[mode];
    await splHistoryStore.upsert(record(key, date));
    const dir = await writeRaw(`${date}_st1-pFillOnly-${mode}-t1`, `at,db\n${date}T09:00:00.000Z,80\n`);
    const events = `at,item\n${date}T09:00:00.000Z,Song\n`;
    await fs.writeFile(path.join(dir, "events.csv"), events);
    const zip = await buildArchive();
    // This machine's spl.csv has other rows than the archive's; its events.csv is gone.
    const mine = `at,db\n${date}T09:05:00.000Z,91\n`;
    await fs.writeFile(path.join(dir, "spl.csv"), mine);
    const { mtimeMs } = await fs.stat(path.join(dir, "spl.csv"));
    await fs.rm(path.join(dir, "events.csv"));

    let res!: Awaited<ReturnType<typeof importArchive>>;
    await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
      res = await importArchive(zip, { mode });
    });

    assert.equal(await fs.readFile(path.join(dir, "spl.csv"), "utf8"), mine, "the file this machine had was written");
    assert.equal((await fs.stat(path.join(dir, "spl.csv"))).mtimeMs, mtimeMs, "the file this machine had was rewritten");
    assert.equal(await fs.readFile(path.join(dir, "events.csv"), "utf8"), events, "the missing file did not come in");
    assert.ok(res.filled.includes(key), JSON.stringify(res.filled));
    assert.ok(res.skipped.includes(key), JSON.stringify(res));
  });
}

// ── Entries that are not files ──

test("a directory entry in the zip is neither counted as a missing file nor written as one", async () => {
  const key = "st1:pDirEntry:t1";
  const dirName = "2026-11-10_st1-pDirEntry-t1";
  await splHistoryStore.upsert(record(key, "2026-11-10"));
  await writeRaw(dirName, "at,db\n2026-11-10T09:00:00.000Z,80\n");
  const entries = unzipSync(await buildArchive());
  // An explicit directory entry, as many zip tools write one.
  entries[`archive/${dirName}/`] = new Uint8Array(0);
  const zip = zipSync(entries);
  const before = (await fs.readdir(path.join(dataDir, "archive", dirName))).sort();

  const plan = await inspectArchive(zip);
  const res = await importArchive(zip);

  assert.ok(!res.filled.includes(key), JSON.stringify(res.filled));
  assert.deepEqual((await fs.readdir(path.join(dataDir, "archive", dirName))).sort(), before);
  // Nothing here is missing a file: the count is what it is without the entry.
  delete entries[`archive/${dirName}/`];
  assert.equal(plan.identicalMissingFiles, (await inspectArchive(zipSync(entries))).identicalMissingFiles);
});

test("a manifest that lists a service twice counts its missing file once", async () => {
  const key = "st1:pTwice:t1";
  const dirName = "2026-11-11_st1-pTwice-t1";
  await splHistoryStore.upsert(record(key, "2026-11-11"));
  const dir = await writeRaw(dirName, "at,db\n2026-11-11T09:00:00.000Z,80\n");
  const entries = unzipSync(await buildArchive());
  const manifest = JSON.parse(new TextDecoder().decode(entries["manifest.json"]!)) as { services: { serviceKey: string }[] };
  const once = manifest.services.find((s) => s.serviceKey === key)!;
  manifest.services.push({ ...once });
  entries["manifest.json"] = strToU8(JSON.stringify(manifest));
  const twice = zipSync(entries);
  await fs.rm(path.join(dir, "spl.csv"));
  manifest.services.pop();
  entries["manifest.json"] = strToU8(JSON.stringify(manifest));

  const counted = (await inspectArchive(twice)).identicalMissingFiles;
  assert.equal(counted, (await inspectArchive(zipSync(entries))).identicalMissingFiles, "the twice-listed service is counted twice");
  const res = await importArchive(twice);
  assert.deepEqual(res.filled.filter((k) => k === key), [key]);
});
