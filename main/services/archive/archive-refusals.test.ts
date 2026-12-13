// What an archive import refuses: one that would unpack too far, and one whose
// manifest or records are not the shape the stores hold. Refused whole, with a
// reason, an [archive] line, and nothing written.

import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

import { deflateSync, strToU8, zipSync } from "fflate";
import { captureConsole } from "../fixtures/capture-console.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dataDir = tempDataDir("archive-refusals-");

const { ARCHIVE_KIND, buildArchive, importArchive, inspectArchive } = await import("./archive-bundle.js");
const { ARCHIVE_UNZIP_LIMITS, unzipBounded } = await import("./archive-unzip.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { baptismStore } = await import("../baptism-store.js");
const { readArchiveRows } = await import("./archive-rows.js");

const MB = 1024 * 1024;
const KEY = "st1:pR:t1";
const DATE = "2026-11-01";

function manifest(services: unknown = [{ serviceKey: KEY, serviceDate: DATE, dir: null }]): Uint8Array {
  return strToU8(JSON.stringify({ kind: ARCHIVE_KIND, version: 1, appVersion: "0", createdAt: `${DATE}T00:00:00.000Z`, services }));
}

function splRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    serviceKey: KEY,
    serviceTypeId: "st1",
    planId: "pR",
    planTitle: "Plan",
    seriesTitle: null,
    serviceDate: DATE,
    serviceTimeId: "t1",
    serviceTimeStartsAt: null,
    meterId: null,
    metricKey: null,
    startedAt: `${DATE}T09:00:00.000Z`,
    endedAt: `${DATE}T10:00:00.000Z`,
    items: [],
    ...over,
  };
}

function attendanceRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  const { items: _items, ...rest } = splRecord();
  return {
    ...rest,
    samples: [{ t: `${DATE}T09:01:00.000Z`, attendance: 10, occupancy: 9 }],
    attendanceBaseline: 0,
    totalAttendance: 10,
    peakAttendance: 10,
    peakOccupancy: 9,
    minOccupancy: 9,
    lastAttendance: 10,
    lastOccupancy: 9,
    ...over,
  };
}

/** Everything this box holds, to show a refused import wrote none of it. */
async function everything(): Promise<string> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else files.push(`${path.relative(dataDir, full)} ${(await fs.readFile(full)).length}`);
    }
  };
  await walk(dataDir);
  return JSON.stringify({
    files: files.sort(),
    spl: await splHistoryStore.list(),
    attendance: await attendanceStore.list(),
    timeline: await serviceTimelineStore.list(),
    baptism: await baptismStore.listSessions(),
  });
}

/** Both routes refuse it, with a reason matching `reason`, on an [archive] line,
 *  and nothing is written. */
async function refused(t: TestContext, zip: Uint8Array, reason: RegExp): Promise<void> {
  const lines = captureConsole(t, "warn", "error");
  const before = await everything();
  await assert.rejects(() => inspectArchive(zip), reason);
  await assert.rejects(() => importArchive(zip, { mode: "replace" }), reason);
  assert.equal(await everything(), before, "nothing was written");
  const said = lines.filter((l) => l.startsWith("[archive] refused"));
  assert.equal(said.length, 2, lines.join("\n"));
  assert.match(said[0]!, reason);
}

/** A zip whose central directory claims each entry unpacks to `claim` bytes. */
function claiming(files: Record<string, Uint8Array>, claim: number): Uint8Array {
  const zip = zipSync(files);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let i = 0; i + 4 <= zip.length; i++) {
    if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, claim, true);
  }
  return zip;
}

/**
 * A zip of already-deflated bodies, written stored and then relabelled deflate,
 * so a test can hand the inflater any bytes. Each entry claims to unpack to
 * `claim` bytes, or to its own length when there is none.
 */
function deflatedZip(bodies: Record<string, Uint8Array>, claim?: number): Uint8Array {
  const files: Record<string, [Uint8Array, { level: 0 }] | Uint8Array> = { "manifest.json": manifest() };
  for (const [name, body] of Object.entries(bodies)) files[name] = [body, { level: 0 }];
  const zip = zipSync(files);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let i = 0; i + 4 <= zip.length; i++) {
    const sig = view.getUint32(i, true);
    const isBody = (nameAt: number, nameLen: number) =>
      new TextDecoder().decode(zip.subarray(nameAt, nameAt + nameLen)) in bodies;
    if (sig === 0x04034b50 && isBody(i + 30, view.getUint16(i + 26, true))) {
      view.setUint16(i + 8, 8, true);
      if (claim !== undefined) view.setUint32(i + 22, claim, true);
    }
    if (sig === 0x02014b50 && isBody(i + 46, view.getUint16(i + 28, true))) {
      view.setUint16(i + 10, 8, true);
      if (claim !== undefined) view.setUint32(i + 24, claim, true);
    }
  }
  return zip;
}

/**
 * A zip whose one entry claims to be small, inflates to `inflates` bytes of
 * zeros, and then turns to garbage. Inflating it all ends in a corrupt-data
 * error; stopping at a cap ends in the cap's refusal. So which error comes back
 * says how far it was inflated.
 */
function lyingBomb(inflates: number): Uint8Array {
  const deflated = deflateSync(new Uint8Array(inflates));
  const body = new Uint8Array(deflated.length - 8 + 64).fill(0xff);
  body.set(deflated.subarray(0, deflated.length - 8));
  return deflatedZip({ "archive/x/spl.csv": body });
}

// ── Size ──

test("an archive claiming to unpack past the total cap is refused before anything is inflated", async (t) => {
  // Twelve entries, each under the per-entry cap, together over the total.
  const files: Record<string, Uint8Array> = { "manifest.json": manifest() };
  for (let i = 0; i < 12; i++) files[`archive/x/f${i}.csv`] = strToU8("at\n");
  const perEntry = Math.floor(ARCHIVE_UNZIP_LIMITS.total / 11);
  assert.ok(perEntry < ARCHIVE_UNZIP_LIMITS.entry);
  await refused(t, claiming(files, perEntry), /unpacks to more than 1024 MB/);
});

test("an entry claiming to unpack past the per-entry cap is refused, naming it", async (t) => {
  const zip = claiming({ "manifest.json": manifest(), "archive/x/spl.csv": strToU8("at\n") }, ARCHIVE_UNZIP_LIMITS.entry + 1);
  await refused(t, zip, /manifest\.json in that archive unpacks to more than 128 MB/);
});

test("an entry that lies about its size is stopped at the cap, not inflated to the end", () => {
  // 64 MB of zeros under a header claiming a few KB, against a 1 MB cap. Read
  // to the end, it is the garbage after them that fails it.
  const limits = { total: 1 * MB, entry: 1 * MB, ratio: 1e9 };
  assert.throws(() => unzipBounded(lyingBomb(64 * MB), limits), /spl\.csv in that archive unpacks to more than 1 MB/);
});

test("the total cap counts what is inflated, not what the entries claim", () => {
  const limits = { total: 3 * MB, entry: 2 * MB, ratio: 1e9 };
  const zip = claiming(
    { a: new Uint8Array(1.5 * MB), b: new Uint8Array(1.5 * MB), c: new Uint8Array(1.5 * MB) },
    10,
  );
  assert.throws(() => unzipBounded(zip, limits), /That archive unpacks to more than 3 MB/);
});

test("an entry that packs far tighter than real data is stopped while it inflates", () => {
  // Honest about its size and under every byte cap: 64 MB of zeros, which no
  // recorded file compresses like. Read to the end, the garbage after them
  // fails it instead.
  const big = { total: 1024 * MB, entry: 1024 * MB, ratio: 100 };
  assert.throws(() => unzipBounded(lyingBomb(64 * MB), big), /spl\.csv in that archive packs more tightly than any real one/);
});

test("eight entries just under the per-entry cap, 1 MB zipped, are refused before they reach 1 GB", async (t) => {
  // Deflated once and listed eight times, each claiming its true 127 MB.
  const zeros = deflateSync(new Uint8Array(127 * MB));
  const zip = deflatedZip(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`archive/x/f${i}.csv`, zeros])), 127 * MB);
  assert.ok(zip.length < 2 * MB, `${zip.length}`);
  const before = process.memoryUsage().arrayBuffers;
  await refused(t, zip, /f0\.csv in that archive packs more tightly than any real one/);
  assert.ok(process.memoryUsage().arrayBuffers - before < 256 * MB, "it unpacked most of a gigabyte first");
});

test("the tightest-packing real file, the timeline store, still unpacks", () => {
  // Pretty-printed JSON of near-identical records: the highest ratio a heavy
  // install's archive was measured at (about 34 to 1 at 468 services).
  const services: Record<string, unknown> = {};
  for (let n = 0; n < 200; n++) {
    const key = `1234567:${87654321 + n}:${99887766 + n}`;
    const at = (s: number) => new Date(Date.parse("2024-01-07T14:30:00Z") + n * 2e8 + s * 1000).toISOString();
    services[key] = {
      serviceKey: key, serviceDate: at(0).slice(0, 10), startedAt: at(0), endedAt: at(9000), planTitle: "Advent Week 2",
      items: Array.from({ length: 40 }, (_, i) => ({ itemId: `10000${i}`, title: "Worship Set: Opening Song Title", sequence: i, plannedLengthSec: 300, startedAt: at(i * 225), endedAt: at(i * 225 + 225), actualDurationSec: 225, preService: false })),
    };
  }
  const body = strToU8(JSON.stringify({ services }, null, 2));
  const zip = zipSync({ "stores/service-timeline.json": [body, { level: 6 }] });
  assert.ok(body.length / zip.length > 25, `ratio ${body.length / zip.length}`);
  assert.equal(unzipBounded(zip)["stores/service-timeline.json"]!.length, body.length);
});

test("an archive under the caps unpacks byte for byte", () => {
  const body = new Uint8Array(3 * MB).map((_, i) => (i * 7919) % 251);
  const out = unzipBounded(zipSync({ "a/b.bin": body, "c.txt": strToU8("x") }), { total: 4 * MB, entry: 4 * MB, ratio: 1e9 });
  assert.deepEqual(Object.keys(out).sort(), ["a/b.bin", "c.txt"]);
  assert.deepEqual(out["a/b.bin"], body);
});

// ── Manifest ──

test("a null manifest is refused with a reason, not a TypeError", async (t) => {
  await refused(t, zipSync({ "manifest.json": strToU8("null") }), /manifest/i);
});

test("a manifest whose services are not a list is refused", async (t) => {
  await refused(t, zipSync({ "manifest.json": manifest({ [KEY]: {} }) }), /manifest\.json: services is not a list/);
});

test("a numeric serviceKey in the manifest is refused, not reported as added", async (t) => {
  await refused(t, zipSync({ "manifest.json": manifest([{ serviceKey: 42, serviceDate: DATE, dir: null }]) }), /services\[0\]\.serviceKey is not a nonempty string/);
});

// ── Records ──

function withSpl(record: Record<string, unknown>): Uint8Array {
  return zipSync({
    "manifest.json": manifest(),
    "stores/spl-history.json": strToU8(JSON.stringify({ services: { [KEY]: record } })),
  });
}

test("a record with an empty serviceKey is refused, naming the file", async (t) => {
  await refused(t, withSpl(splRecord({ serviceKey: "" })), /spl-history\.json, service st1:pR:t1: serviceKey is not a nonempty string/);
});

test("a record whose items are not a list is refused", async (t) => {
  await refused(t, withSpl(splRecord({ items: { 0: {} } })), /items is not a list/);
});

test("an attendance record whose samples are not a list is refused", async (t) => {
  const zip = zipSync({
    "manifest.json": manifest(),
    "stores/attendance-history.json": strToU8(JSON.stringify({ services: { [KEY]: attendanceRecord({ samples: "lots" }) } })),
  });
  await refused(t, zip, /attendance-history\.json, service st1:pR:t1: samples is not a list/);
});

test("a number that is not finite is refused", async (t) => {
  // JSON cannot say NaN (stringify writes null), but 1e999 parses to Infinity.
  const text = JSON.stringify({ services: { [KEY]: attendanceRecord() } }).replace('"attendance":10', '"attendance":1e999');
  assert.ok(text.includes("1e999"));
  const zip = zipSync({ "manifest.json": manifest(), "stores/attendance-history.json": strToU8(text) });
  await refused(t, zip, /samples\[0\]\.attendance is not a finite number/);
});

test("a time that does not parse is refused", async (t) => {
  await refused(t, withSpl(splRecord({ startedAt: "around nine" })), /startedAt is not a time/);
});

test("a bad record refuses the whole archive, the good one beside it included", async (t) => {
  const other = "st1:pGood:t1";
  const zip = zipSync({
    "manifest.json": manifest([
      { serviceKey: other, serviceDate: DATE, dir: null },
      { serviceKey: KEY, serviceDate: DATE, dir: null },
    ]),
    "stores/spl-history.json": strToU8(
      JSON.stringify({ services: { [other]: splRecord({ serviceKey: other }), [KEY]: splRecord({ items: [{ itemId: "i1" }] }) } }),
    ),
  });
  await refused(t, zip, /items\[0\]\.sequence is not a finite number/);
  assert.equal(await splHistoryStore.get(other), null);
});

test("a refusal names a metric by position and cuts a long key, quoting nothing else of the record", async (t) => {
  const long = `st1:${"p".repeat(200)}:t1`;
  const item = { itemId: "i1", title: "Welcome", sequence: 0, metrics: { "Secret Metric": { max: "loud" } }, startedAt: `${DATE}T09:00:00.000Z` };
  const zip = zipSync({
    "manifest.json": manifest([{ serviceKey: long, serviceDate: DATE, dir: null }]),
    "stores/spl-history.json": strToU8(JSON.stringify({ services: { [long]: splRecord({ serviceKey: long, items: [item] }) } })),
  });
  await refused(t, zip, /service st1:p{76}…: items\[0\]\.metrics\[0\]\.max is not a finite number/);
  await assert.rejects(() => inspectArchive(zip), (err: Error) => !err.message.includes("Secret") && !err.message.includes("p".repeat(100)));
});

test("a baptism session whose people are not a list is refused", async (t) => {
  const session = { id: "bap-1", startedAt: `${DATE}T09:00:00.000Z`, finishedAt: `${DATE}T09:30:00.000Z`, people: 3, title: null, serviceTypeId: null, planId: null };
  const zip = zipSync({ "manifest.json": manifest(), "stores/baptism.json": strToU8(JSON.stringify({ current: null, sessions: [session] })) });
  await refused(t, zip, /baptism\.json, session bap-1: people is not a list/);
});

test("a real archive still imports as it did", async () => {
  await splHistoryStore.upsert(splRecord({ items: [{ itemId: "i1", title: "Welcome", sequence: 1, metrics: { "LAeq 10": { max: 90, avg: null, leq: 85, count: 3 } }, maxSpl: 90, leqSpl: 85, sampleCount: 3, startedAt: `${DATE}T09:00:00.000Z`, endedAt: `${DATE}T09:05:00.000Z` }] }) as never);
  await attendanceStore.upsert(attendanceRecord() as never);
  const raw = path.join(dataDir, "archive", `${DATE}_st1-pR-t1`);
  await fs.mkdir(raw, { recursive: true });
  await fs.writeFile(path.join(raw, "spl.csv"), "at,db\n2026-11-01T09:00:00.000Z,90\n");
  const zip = await buildArchive();
  const spl = await splHistoryStore.get(KEY);
  const att = await attendanceStore.get(KEY);

  await splHistoryStore.delete(KEY);
  await attendanceStore.delete(KEY);
  await fs.rm(raw, { recursive: true, force: true });

  const plan = await inspectArchive(zip);
  assert.deepEqual(plan.newServices.map((s) => s.serviceKey), [KEY]);
  const res = await importArchive(zip);
  assert.deepEqual(res.added, [KEY]);
  assert.deepEqual(await splHistoryStore.get(KEY), spl);
  assert.deepEqual(await attendanceStore.get(KEY), att);
  assert.equal(await fs.readFile(path.join(raw, "spl.csv"), "utf8"), "at,db\n2026-11-01T09:00:00.000Z,90\n");
});

// ── Raw rows ──

test("a CSV column named __proto__ is read back like any other", async () => {
  const dir = path.join(dataDir, "proto-rows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "spl.csv"), "at,__proto__,db\n2026-11-01T09:00:00.000Z,x,90\n");
  const rows = (await readArchiveRows(dir, "spl"))!;
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), ["at", "__proto__", "db"]);
  assert.equal(rows[0]!["__proto__"], "x");
});
