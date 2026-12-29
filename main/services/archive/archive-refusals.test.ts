// What an archive import refuses (one that would unpack too far, or holds
// something that would corrupt a store: refused whole, with a reason, an
// [archive] line, and nothing written), and what it writes as it came but
// flags (a record whose fields are not what the store keeps).

import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

import { deflateSync, strToU8, zipSync } from "fflate";
import { recordConsole } from "../fixtures/console-record.js";
import { attendanceRecord as attendanceHistoryRecord, splRecord as splHistoryRecord, without } from "../fixtures/history-records.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

// One recorder for the file: `refused` runs more than once in a test, and a second recorder in it would throw.
const heard = recordConsole();
beforeEach(() => void (heard.lines.length = 0));
const dataDir = tempDataDir("archive-refusals-");

const { ARCHIVE_KIND, buildArchive, exportArchive, importArchive, inspectArchive } = await import("./archive-bundle.js");
const { ARCHIVE_UNZIP_LIMITS, unzipBounded } = await import("./archive-unzip.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { baptismStore } = await import("../baptism-store.js");
const { readArchiveRows } = await import("./archive-rows.js");
const { appTimeZone, setAppTimeZone } = await import("../app-timezone.js");

const MB = 1024 * 1024;

/** An empty folder for a direct unzipBounded call, removed when the test file ends. */
let scratches = 0;
function scratch(): string {
  const dir = path.join(dataDir, "unzip-scratch", String(++scratches));
  mkdirSync(dir, { recursive: true });
  return dir;
}
const KEY = "st1:pR:t1";
const DATE = "2026-11-01";

function manifest(services: unknown = [{ serviceKey: KEY, serviceDate: DATE, dir: null }]): Uint8Array {
  return strToU8(JSON.stringify({ kind: ARCHIVE_KIND, version: 1, appVersion: "0", createdAt: `${DATE}T00:00:00.000Z`, services }));
}

/** What names the service KEY on DATE, whichever store holds it: the builders' record, moved to that day. */
const ON_DATE = { serviceKey: KEY, planId: "pR", serviceDate: DATE, serviceTimeStartsAt: null, startedAt: `${DATE}T09:00:00.000Z`, endedAt: `${DATE}T10:00:00.000Z` };

/** A record as an older install kept it, without the two fields added since. */
const older = (record: { serviceTypeName?: unknown; openingItemId?: unknown }) => without(record, "serviceTypeName", "openingItemId");

/** `over` is not typed, so a test can put a field in that is not what the store keeps. */
function splRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...older(splHistoryRecord({ ...ON_DATE, meterId: null, metricKey: null, items: [] })), ...over };
}

function attendanceRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...older(attendanceHistoryRecord({
      ...ON_DATE,
      serviceStartedAt: `${DATE}T09:00:00.000Z`,
      samples: [{ t: `${DATE}T09:01:00.000Z`, attendance: 10, occupancy: 9 }],
      attendanceBaseline: 0,
      totalAttendance: 10,
      peakAttendance: 10,
      peakOccupancy: 9,
      minOccupancy: 9,
      lastAttendance: 10,
      lastOccupancy: 9,
    })),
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
async function refused(zip: Uint8Array, reason: RegExp): Promise<void> {
  // A test may call this again: read only what this call says.
  heard.lines.length = 0;
  const before = await everything();
  await assert.rejects(() => inspectArchive(zip), reason);
  await assert.rejects(() => importArchive(zip, { mode: "replace" }), reason);
  assert.equal(await everything(), before, "nothing was written");
  const lines = heard.text("warn", "error");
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

test("an archive claiming to unpack past the total cap is refused before anything is inflated", async () => {
  // Twelve entries, each under the per-entry cap, together over the total.
  const files: Record<string, Uint8Array> = { "manifest.json": manifest() };
  for (let i = 0; i < 12; i++) files[`archive/x/f${i}.csv`] = strToU8("at\n");
  const perEntry = Math.floor(ARCHIVE_UNZIP_LIMITS.total / 11);
  assert.ok(perEntry < ARCHIVE_UNZIP_LIMITS.entry);
  await refused(claiming(files, perEntry), /the sizes it lists are impossible/);
});

test("an entry claiming to unpack past the per-entry cap is refused, naming it", async () => {
  const zip = claiming({ "manifest.json": manifest(), "archive/x/spl.csv": strToU8("at\n") }, ARCHIVE_UNZIP_LIMITS.entry + 1);
  await refused(zip, /the sizes it lists are impossible/);
});

test("an entry that lies about its size is stopped at the cap, not inflated to the end", () => {
  // 64 MB of zeros under a header claiming a few KB, against a 1 MB cap. Read
  // to the end, it is the garbage after them that fails it.
  const limits = { total: 1 * MB, entry: 1 * MB, ratio: 1e9, entries: 1e6 };
  assert.throws(() => unzipBounded(lyingBomb(64 * MB), scratch(), limits), /spl\.csv in that archive unpacks to more than 1 MB/);
});

test("the total cap counts what is inflated, not what the entries claim", () => {
  const limits = { total: 3 * MB, entry: 2 * MB, ratio: 1e9, entries: 1e6 };
  const zip = claiming(
    { a: new Uint8Array(1.5 * MB), b: new Uint8Array(1.5 * MB), c: new Uint8Array(1.5 * MB) },
    10,
  );
  assert.throws(() => unzipBounded(zip, scratch(), limits), /That archive unpacks to more than 3 MB/);
});

test("an entry that packs far tighter than real data is stopped while it inflates", () => {
  // Honest about its size and under every byte cap: 64 MB of zeros, which no
  // recorded file compresses like. Read to the end, the garbage after them
  // fails it instead.
  const big = { total: 1024 * MB, entry: 1024 * MB, ratio: 100, entries: 1e6 };
  assert.throws(() => unzipBounded(lyingBomb(64 * MB), scratch(), big), /spl\.csv in that archive packs more tightly than any real one/);
});

test("eight entries just under the per-entry cap, 1 MB zipped, are refused before they reach 1 GB", async () => {
  // Deflated once and listed eight times, each claiming its true 127 MB.
  const zeros = deflateSync(new Uint8Array(127 * MB));
  const zip = deflatedZip(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`archive/x/f${i}.csv`, zeros])), 127 * MB);
  assert.ok(zip.length < 2 * MB, `${zip.length}`);
  const before = process.memoryUsage().arrayBuffers;
  await refused(zip, /f0\.csv in that archive packs more tightly than any real one/);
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
  assert.equal(unzipBounded(zip, scratch()).get("stores/service-timeline.json")!.length, body.length);
});

test("an archive under the caps unpacks byte for byte", () => {
  const body = new Uint8Array(3 * MB).map((_, i) => (i * 7919) % 251);
  const out = unzipBounded(zipSync({ "a/b.bin": body, "c.txt": strToU8("x") }), scratch(), { total: 4 * MB, entry: 4 * MB, ratio: 1e9, entries: 1e6 });
  assert.deepEqual([...out.names()].sort(), ["a/b.bin", "c.txt"]);
  assert.deepEqual(out.get("a/b.bin"), body);
});

// ── Manifest ──

test("a null manifest is refused with a reason, not a TypeError", async () => {
  await refused(zipSync({ "manifest.json": strToU8("null") }), /manifest/i);
});

test("a manifest whose services are not a list is refused", async () => {
  await refused(zipSync({ "manifest.json": manifest({ [KEY]: {} }) }), /manifest\.json: services is not a list/);
});

test("a numeric serviceKey in the manifest is refused, not reported as added", async () => {
  await refused(zipSync({ "manifest.json": manifest([{ serviceKey: 42, serviceDate: DATE, dir: null }]) }), /services\[0\]\.serviceKey is not a nonempty string/);
});

// ── Records ──

function withSpl(record: Record<string, unknown>): Uint8Array {
  return zipSync({
    "manifest.json": manifest(),
    "stores/spl-history.json": strToU8(JSON.stringify({ services: { [KEY]: record } })),
  });
}

/** Imported, with exactly `key`'s record left out of `file` for a reason
 *  matching `reason`, named on an [archive] line. */
/** Imported, with `key`'s record in `file` written as it came and flagged for
 *  a reason matching `reason`, on an [archive] line. */
async function flagged(zip: Uint8Array, file: string, key: string, reason: RegExp) {
  await inspectArchive(zip);
  const res = await importArchive(zip, { mode: "replace" });
  assert.deepEqual(res.recordsFlagged.map((f) => [f.file, f.key]), [[file, key]]);
  assert.match(res.recordsFlagged[0]!.reason, reason);
  const said = `[archive] import: ${key} in ${file} is written as it is, though ${res.recordsFlagged[0]!.reason}.`;
  const lines = heard.text("warn", "error");
  assert.ok(lines.includes(said), lines.join("\n"));
  // At every level, not only warn and error: no line may say the import refused.
  assert.ok(!heard.text().some((l) => l.startsWith("[archive] refused")), heard.text().join("\n"));
  return res;
}

async function forget(...keys: string[]): Promise<void> {
  for (const k of keys) for (const store of [splHistoryStore, attendanceStore, serviceTimelineStore]) await store.delete(k);
}

// Refused: what would corrupt a store or break what reads it.

test("a record with an empty serviceKey is refused, naming the file", async () => {
  await refused(withSpl(splRecord({ serviceKey: "" })), /spl-history\.json, service st1:pR:t1: serviceKey is not a nonempty string/);
});

test("a record whose items are there and not a list is refused", async () => {
  await refused(withSpl(splRecord({ items: { 0: {} } })), /items is not a list/);
});

test("an attendance record whose samples are there and not a list is refused", async () => {
  const zip = zipSync({
    "manifest.json": manifest(),
    "stores/attendance-history.json": strToU8(JSON.stringify({ services: { [KEY]: attendanceRecord({ samples: "lots" }) } })),
  });
  await refused(zip, /attendance-history\.json, service st1:pR:t1: samples is not a list/);
});

test("a key that reaches the prototype chain is refused, anywhere in a record", async () => {
  // Written as text: JSON.parse makes "__proto__" an own key, as an upload would.
  const text = JSON.stringify({ services: { [KEY]: splRecord() } }).replace('"items":[]', '"items":[{"__proto__":{"polluted":true}}]');
  await refused(zipSync({ "manifest.json": manifest(), "stores/spl-history.json": strToU8(text) }), /items\[0\]\.__proto__ is not a key allowed in a record/);
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
});

test("a service filed under constructor is refused", async () => {
  const zip = zipSync({ "manifest.json": manifest(), "stores/spl-history.json": strToU8(JSON.stringify({ services: { constructor: splRecord() } })) });
  await refused(zip, /spl-history\.json: a service is filed under a key not allowed in a record/);
});

test("a baptism session whose people are there and not a list is refused", async () => {
  const session = { id: "bap-1", startedAt: `${DATE}T09:00:00.000Z`, finishedAt: `${DATE}T09:30:00.000Z`, people: 3, title: null, serviceTypeId: null, planId: null };
  const zip = zipSync({ "manifest.json": manifest(), "stores/baptism.json": strToU8(JSON.stringify({ current: null, sessions: [session] })) });
  await refused(zip, /baptism\.json, session bap-1: people is not a list/);
});

test("a timeline whose items or time edits are there and not lists is refused", async () => {
  const tl = (over: Record<string, unknown>) =>
    zipSync({ "manifest.json": manifest(), "stores/service-timeline.json": strToU8(JSON.stringify({ services: { [KEY]: splRecord(over) } })) });
  await refused(tl({ items: "many" }), /service-timeline\.json, service st1:pR:t1: items is not a list/);
  await refused(tl({ itemTimeEdits: { 0: {} } }), /service-timeline\.json, service st1:pR:t1: itemTimeEdits is not a list/);
});

test("a key that reaches the prototype chain is refused in a timeline's time edits", async () => {
  const text = JSON.stringify({ services: { [KEY]: splRecord({ itemTimeEdits: [{ itemId: "i1", sequence: 0, editedAt: `${DATE}T11:00:00.000Z` }] }) } })
    .replace('"itemId":"i1"', '"itemId":"i1","constructor":{"prototype":{}}');
  await refused(zipSync({ "manifest.json": manifest(), "stores/service-timeline.json": strToU8(text) }), /itemTimeEdits\[0\]\.constructor is not a key allowed in a record/);
});

/** A zip64 of `count` empty stored entries, written by hand: zipSync takes
 *  tens of seconds over this many. Its directory lists the first `listed`. */
function emptyEntries(count: number, listed = count): Uint8Array {
  const names = Array.from({ length: count }, (_, i) => strToU8(`e${i}`));
  const nameBytes = names.reduce((n, b) => n + b.length, 0);
  const cdAt = 30 * count + nameBytes;
  const cdSize = 46 * listed + names.slice(0, listed).reduce((n, b) => n + b.length, 0);
  const out = new Uint8Array(cdAt + cdSize + 56 + 20 + 22);
  count = listed;
  const v = new DataView(out.buffer);
  let at = 0;
  const offsets: number[] = [];
  for (const name of names) {
    offsets.push(at);
    v.setUint32(at, 0x04034b50, true);
    v.setUint16(at + 4, 20, true);
    v.setUint16(at + 26, name.length, true);
    out.set(name, at + 30);
    at += 30 + name.length;
  }
  names.slice(0, listed).forEach((name, i) => {
    v.setUint32(at, 0x02014b50, true);
    v.setUint16(at + 4, 45, true);
    v.setUint16(at + 6, 20, true);
    v.setUint16(at + 28, name.length, true);
    v.setUint32(at + 42, offsets[i]!, true);
    out.set(name, at + 46);
    at += 46 + name.length;
  });
  const z64 = at;
  v.setUint32(at, 0x06064b50, true);
  v.setBigUint64(at + 4, 44n, true);
  v.setUint16(at + 12, 45, true);
  v.setUint16(at + 14, 45, true);
  v.setBigUint64(at + 24, BigInt(count), true);
  v.setBigUint64(at + 32, BigInt(count), true);
  v.setBigUint64(at + 40, BigInt(cdSize), true);
  v.setBigUint64(at + 48, BigInt(cdAt), true);
  at += 56;
  v.setUint32(at, 0x07064b50, true);
  v.setBigUint64(at + 8, BigInt(z64), true);
  v.setUint32(at + 16, 1, true);
  at += 20;
  v.setUint32(at, 0x06054b50, true);
  v.setUint16(at + 8, 0xffff, true);
  v.setUint16(at + 10, 0xffff, true);
  v.setUint32(at + 12, 0xffffffff, true);
  v.setUint32(at + 16, 0xffffffff, true);
  return out;
}

test("300,000 entries its directory does not list are refused at once", async () => {
  // The directory lists one; the body holds 300,000 local headers, which the
  // streaming pass would read every one of.
  const zip = emptyEntries(300_000, 1);
  const started = performance.now();
  await refused(zip, /That archive holds entries its directory does not list/);
  assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
});

test("an archive of 300,000 empty entries is refused at once", async () => {
  const zip = emptyEntries(300_000);
  // Readable as a zip, so the refusal is the count's and not a parse failure.
  assert.equal(unzipBounded(emptyEntries(50), scratch(), { ...ARCHIVE_UNZIP_LIMITS }).size, 50);
  const started = performance.now();
  await refused(zip, /That archive holds more than 10000 files/);
  assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
});

test("a directory claiming more packed bytes than the zip holds is refused", () => {
  // Every compressed size in the directory set past the end of the zip: an
  // allowance the ratio cap would otherwise grant on the uploader's word.
  const zip = zipSync({ "a.csv": strToU8("at\n"), "b.csv": strToU8("at\n") });
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let i = 0; i + 4 <= zip.length; i++) if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 20, zip.length, true);
  assert.throws(() => unzipBounded(zip, scratch()), /invalid zip data/);
});

test("a key that reaches the prototype chain in the manifest is refused", async () => {
  const text = JSON.stringify({ kind: ARCHIVE_KIND, version: 1, services: [{ serviceKey: KEY, serviceDate: DATE, dir: null }] })
    .replace('"dir":null', '"dir":null,"__proto__":{"polluted":true}');
  await refused(zipSync({ "manifest.json": strToU8(text) }), /manifest\.json: services\[0\]\.__proto__ is not a key allowed in a manifest/);
});

test("an export says when an import would refuse it for its file count, and still exports", async () => {
  const was = ARCHIVE_UNZIP_LIMITS.entries;
  ARCHIVE_UNZIP_LIMITS.entries = 1;
  try {
    const { zip, findings } = await exportArchive();
    assert.ok(zip.length > 0);
    assert.ok(findings.some((f) => /it holds \d+ files, and an import refuses more than 1$/.test(f)), findings.join("\n"));
    const lines = heard.text("warn");
    assert.ok(lines.some((l) => /^\[archive\] export: it holds \d+ files/.test(l)), lines.join("\n"));
  } finally {
    ARCHIVE_UNZIP_LIMITS.entries = was;
  }
});

test("an export says when a file in it is past the per-entry cap, and still exports", async () => {
  const was = ARCHIVE_UNZIP_LIMITS.entry;
  ARCHIVE_UNZIP_LIMITS.entry = 10;
  try {
    const { findings } = await exportArchive();
    assert.ok(findings.some((f) => /^manifest\.json is \d+ bytes unpacked, and an import refuses a file over 10 bytes$/.test(f)), findings.join("\n"));
  } finally {
    ARCHIVE_UNZIP_LIMITS.entry = was;
  }
});

test("an export says when its files together pass the total cap, and still exports", async () => {
  const was = ARCHIVE_UNZIP_LIMITS.total;
  ARCHIVE_UNZIP_LIMITS.total = 100;
  try {
    const { zip, findings } = await exportArchive();
    assert.ok(zip.length > 0);
    assert.ok(findings.some((f) => /^it is \d+ bytes unpacked, and an import refuses more than 100$/.test(f)), findings.join("\n"));
  } finally {
    ARCHIVE_UNZIP_LIMITS.total = was;
  }
});

test("the export route counts its findings in X-Archive-Findings", async () => {
  const { archiveRoutes } = await import("../routes/archive-routes.js");
  const { callRoute } = await import("../routes/route-harness.js");
  const key = "st1:pHeader:t1";
  await splHistoryStore.upsert(splRecord({ serviceKey: key, startedAt: "around nine" }) as never);
  try {
    const res = await callRoute(archiveRoutes, "/api/archive/export");
    assert.equal(res.status, 200);
    const { findings } = await exportArchive();
    assert.ok(findings.length >= 1);
    assert.equal(res.headers["X-Archive-Findings"], String(findings.length));
  } finally {
    await forget(key);
  }
});

test("the import route refuses an X-Archive-Mode it does not know, before it reads the zip", async () => {
  const { archiveRoutes } = await import("../routes/archive-routes.js");
  const { callRoute } = await import("../routes/route-harness.js");
  for (const mode of ["Replace", "overwrite", "merge, merge", ""]) {
    const res = await callRoute(archiveRoutes, "/api/archive/import", { method: "POST", raw: "not a zip", headers: { "x-archive-mode": mode } });
    assert.equal(res.status, 400, `"${mode}" was not refused`);
    assert.deepEqual(res.json, { error: "x-archive-mode must be one of skip, merge, replace" });
  }
  // Each mode it knows, and none at all (skip), gets as far as reading the zip.
  for (const headers of [{ "x-archive-mode": "skip" }, { "x-archive-mode": "merge" }, { "x-archive-mode": "replace" }, {}] as Record<string, string>[]) {
    const res = await callRoute(archiveRoutes, "/api/archive/import", { method: "POST", raw: "not a zip", headers });
    assert.notDeepEqual(res.json, { error: "x-archive-mode must be one of skip, merge, replace" });
  }
});

// Flagged: written as it came, as the import always did, and named.

test("a record taken whole keeps samples that are not readings as they were, and flags them", async () => {
  const samples = [
    { t: `${DATE}T09:01:00.000Z`, attendance: 10, occupancy: 9 },
    { t: `${DATE}T09:02:00.000Z`, attendance: "11", occupancy: 9 },
    { t: `${DATE}T09:03:00.000Z`, attendance: 12 },
    null,
  ];
  const zip = zipSync({ "manifest.json": manifest(), "stores/attendance-history.json": strToU8(JSON.stringify({ services: { [KEY]: attendanceRecord({ samples }) } })) });
  const res = await flagged(zip, "attendance-history.json", KEY, /^samples\[1\]\.attendance is not a finite number$/);
  assert.deepEqual(res.added, [KEY]);
  assert.deepEqual(res.samplesLeftOut, []);
  assert.deepEqual((await attendanceStore.get(KEY))?.samples, samples);
  await forget(KEY);
});

test("a record whose time does not parse is written as it came and flagged, beside a good one", async () => {
  const other = "st1:pGood:t1";
  const zip = zipSync({
    "manifest.json": manifest([
      { serviceKey: other, serviceDate: DATE, dir: null },
      { serviceKey: KEY, serviceDate: DATE, dir: null },
    ]),
    "stores/spl-history.json": strToU8(JSON.stringify({ services: { [other]: splRecord({ serviceKey: other }), [KEY]: splRecord({ startedAt: "around nine" }) } })),
  });
  await flagged(zip, "spl-history.json", KEY, /^startedAt is not a time$/);
  assert.ok(await splHistoryStore.get(other));
  assert.equal((await splHistoryStore.get(KEY))?.startedAt, "around nine");
  await forget(other, KEY);
});

// An archive's times are stored as the routes that edit a record store one: as
// toISOString spells the instant, flagged record or not, nested lists included.
test("an imported record's times are stored as the instant, flagged or not", async (t) => {
  // Neither this machine's zone nor CI's: an app-zone reading would move the stamp.
  const was = appTimeZone();
  setAppTimeZone("Asia/Tokyo");
  t.after(() => setAppTimeZone(was));
  const other = "st1:pCanon:t1";
  // A stored stamp keeps the instant Date.parse reads, as every reader of one
  // takes it, a spelling with no zone included (this machine's zone, here).
  const local = new Date(`${DATE}T09:10:00.000Z`);
  const two = (n: number) => String(n).padStart(2, "0");
  const noZone = `${local.getFullYear()}-${two(local.getMonth() + 1)}-${two(local.getDate())}T${two(local.getHours())}:${two(local.getMinutes())}`;
  const item = { itemId: "i1", title: "Welcome", sequence: 0, startedAt: `${DATE}T03:05:00-06:00`, endedAt: noZone };
  const zip = zipSync({
    "manifest.json": manifest([
      { serviceKey: other, serviceDate: DATE, dir: null },
      { serviceKey: KEY, serviceDate: DATE, dir: null },
    ]),
    "stores/spl-history.json": strToU8(
      JSON.stringify({
        services: {
          [other]: splRecord({ serviceKey: other, startedAt: `${DATE}T03:00:00-06:00`, items: [item] }),
          [KEY]: splRecord({ startedAt: "around nine", endedAt: `${DATE}T04:00:00-06:00` }),
        },
      }),
    ),
    "stores/attendance-history.json": strToU8(
      JSON.stringify({ services: { [other]: attendanceRecord({ serviceKey: other, samples: [{ t: new Date(`${DATE}T09:01:00.000Z`).toUTCString(), attendance: 10, occupancy: 9 }] }) } }),
    ),
  });
  await flagged(zip, "spl-history.json", KEY, /^startedAt is not a time$/);
  const good = (await splHistoryStore.get(other))!;
  assert.deepEqual(
    [good.startedAt, good.items[0]?.startedAt, good.items[0]?.endedAt, (await attendanceStore.get(other))?.samples[0]?.t],
    [`${DATE}T09:00:00.000Z`, `${DATE}T09:05:00.000Z`, `${DATE}T09:10:00.000Z`, `${DATE}T09:01:00.000Z`],
    "an imported time was stored as it came",
  );
  const odd = (await splHistoryStore.get(KEY))!;
  assert.deepEqual([odd.startedAt, odd.endedAt], ["around nine", `${DATE}T10:00:00.000Z`], "a flagged record's good time was stored as it came");
  await forget(other, KEY);
});

test("a reason names a metric by position and cuts a long key, quoting nothing else of the record", async () => {
  const long = `st1:${"p".repeat(200)}:t1`;
  const item = { itemId: "i1", title: "Welcome", sequence: 0, metrics: { "Secret Metric": { max: "loud" } }, startedAt: `${DATE}T09:00:00.000Z` };
  const zip = zipSync({
    "manifest.json": manifest([{ serviceKey: long, serviceDate: DATE, dir: null }]),
    "stores/spl-history.json": strToU8(JSON.stringify({ services: { [long]: splRecord({ serviceKey: long, items: [item] }) } })),
  });
  const res = await flagged(zip, "spl-history.json", `st1:${"p".repeat(76)}…`, /^items\[0\]\.metrics\[0\]\.max is not a finite number$/);
  assert.ok(!JSON.stringify(res.recordsFlagged).includes("Secret"));
  await forget(long);
});

test("a baptism session that is not a session is written as it came and flagged", async () => {
  const session = { id: "bap-2", startedAt: "later", finishedAt: `${DATE}T09:30:00.000Z`, people: [], title: null, serviceTypeId: null, planId: null };
  const zip = zipSync({ "manifest.json": manifest([]), "stores/baptism.json": strToU8(JSON.stringify({ current: null, sessions: [session] })) });
  const res = await flagged(zip, "baptism.json", "bap-2", /^startedAt is not a time$/);
  assert.equal(res.baptismSessionsAdded, 1);
});

// Everything a box writes into its own history imports back, flagged where its
// fields are odd, and its export says so first.

test("a box's own odd records, as the boot repair and an older Rebuild over a torn row left them, import back as they were", async () => {
  const keys = ["st1:pOdd1:t1", "st1:pOdd2:t1", "st1:pOdd3:t1", "st1:pOdd4:t1", "st1:pRebuilt:t1"];
  // Closed items, so the gap repair an import runs leaves them alone.
  const it = (itemId: string, startedAt: string) => ({ itemId, title: itemId, itemType: null, sequence: 0, metrics: {}, maxSpl: null, sampleCount: 0, startedAt, endedAt: `${DATE}T09:30:00.000Z` });
  // As reconcile-repair.test.ts writes them: a null item, no items at all, an
  // item start that does not parse, and attendance with no samples.
  await splHistoryStore.upsert(splRecord({ serviceKey: keys[0], items: [null, it("song", `${DATE}T09:00:00.000Z`)] }) as never);
  const noItems = splRecord({ serviceKey: keys[1] });
  delete noItems.items;
  await splHistoryStore.upsert(noItems as never);
  await serviceTimelineStore.upsert({ ...splRecord({ serviceKey: keys[2] }), items: [{ itemId: "m", title: "Message", sequence: 0, plannedLengthSec: 1800, startedAt: "not a time", endedAt: `${DATE}T09:30:00.000Z`, actualDurationSec: null }] } as never);
  const noSamples = attendanceRecord({ serviceKey: keys[3] });
  delete noSamples.samples;
  await attendanceStore.upsert(noSamples as never);
  // A power cut left a row without its newline, and the next append glued onto
  // it; a Rebuild before readableStamp copied the glued stamp into the item's
  // start, and boxes still hold records it wrote that way.
  await splHistoryStore.upsert(
    splRecord({ serviceKey: keys[4], items: [it("i1", `${DATE}T09:00:00.000Z`), it("i2", "2026-11-01T15:00:02026-12-13T05:18:43.368Z")] }) as never,
  );

  const expected = [
    ["service-timeline.json", keys[2], "items[0].startedAt is not a time"],
    ["spl-history.json", keys[0], "items[0] is not an object"],
    ["spl-history.json", keys[4], "items[1].startedAt is not a time"],
  ];
  for (const store of [splHistoryStore, attendanceStore, serviceTimelineStore]) store.invalidate(); // read from their files, as after a start
  const { zip, findings } = await exportArchive();
  for (const [file, key, reason] of expected) {
    const said = `${key} in ${file} is written as it is, though ${reason}.`;
    assert.ok(findings.includes(said), findings.join("\n"));
    const lines = heard.text("log", "warn", "error");
    assert.ok(lines.includes(`[archive] export: ${said}`), lines.join("\n"));
  }
  const now = async () => JSON.stringify(await Promise.all(keys.map(async (k) => [await splHistoryStore.get(k), await attendanceStore.get(k), await serviceTimelineStore.get(k)])));
  const before = await now();
  await forget(...keys);
  const res = await importArchive(zip);
  for (const k of keys) assert.ok(res.added.includes(k), k);
  // Only this test's services: an earlier test's flagged baptism session is still in the store.
  assert.deepEqual(res.recordsFlagged.filter((f) => keys.includes(f.key)).map((f) => [f.file, f.key, f.reason]).sort(), expected);
  assert.deepEqual(res.samplesLeftOut, []);
  assert.equal(await now(), before);
  await forget(...keys);
});

test("odd values imported, exported and imported again are never refused", async () => {
  const a = "st1:pRound1:t1";
  const b = "st1:pRound2:t1";
  // Two services, so the export sorts them by a serviceDate that is a number.
  const zip = zipSync({
    "manifest.json": manifest([
      { serviceKey: a, serviceDate: 20261101, dir: 7 },
      { serviceKey: b, serviceDate: 20261102, dir: null },
    ]),
    "stores/spl-history.json": strToU8(JSON.stringify({ services: {
      [a]: splRecord({ serviceKey: a, serviceDate: 20261101, items: [null] }),
      [b]: splRecord({ serviceKey: b, serviceDate: 20261102, startedAt: "around nine" }),
    } })),
    "stores/attendance-history.json": strToU8(JSON.stringify({ services: {
      [a]: attendanceRecord({ serviceKey: a, serviceDate: 20261101, samples: [{ t: "soon", attendance: "many" }] }),
    } })),
  });
  const first = await importArchive(zip);
  assert.deepEqual(first.added.sort(), [a, b]);
  const flaggedFirst = first.recordsFlagged.map((f) => [f.file, f.key]).sort();
  const { zip: again, findings } = await exportArchive();
  assert.ok(!findings.some((f) => f.includes("would refuse")), findings.join("\n"));
  await forget(a, b);
  const second = await importArchive(again);
  assert.deepEqual(second.added.sort(), [a, b]);
  assert.deepEqual(second.recordsFlagged.filter((f) => f.key === a || f.key === b).map((f) => [f.file, f.key]).sort(), flaggedFirst);
  await forget(a, b);
});

test("an archive exported by the build before these checks imports whole", async () => {
  // fixtures/archive-before-checks.zip: buildArchive at cd0e5125, from a data
  // dir holding one service of each record kind, the boot repair's odd shapes,
  // a baptism session and raw CSVs.
  const zip = new Uint8Array(await fs.readFile(path.join(import.meta.dirname, "../fixtures/archive-before-checks.zip")));
  const res = await importArchive(zip);
  assert.deepEqual(res.added, ["st1:pBeta:t1", "st1:pBetaOdd:t1"]);
  assert.deepEqual(res.recordsFlagged.map((f) => [f.file, f.key, f.reason]).sort(), [
    ["service-timeline.json", "st1:pBetaOdd:t1", "items[0].startedAt is not a time"],
    ["spl-history.json", "st1:pBetaOdd:t1", "items[0] is not an object"],
  ]);
  assert.deepEqual(res.samplesLeftOut, []);
  assert.deepEqual(res.rawFilesFailed, []);
  assert.equal(res.baptismSessionsAdded, 1);
  await forget(...res.added);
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

test("columns named __proto__, constructor and prototype go through import, Rebuild and export without touching Object.prototype", async () => {
  const key = "st1:pProto:t1";
  const { serviceDirName } = await import("./archive-paths.js");
  const { rebuildServiceRecords } = await import("../history-edit.js");
  const dir = serviceDirName(key, DATE);
  const csv = `at,itemId,item,__proto__,constructor,prototype,LAeq 10\n${DATE}T09:00:00.000Z,i1,Welcome,88,89,90,91\n`;
  const zip = zipSync({
    "manifest.json": manifest([{ serviceKey: key, serviceDate: DATE, dir }]),
    "stores/spl-history.json": strToU8(JSON.stringify({ services: { [key]: splRecord({ serviceKey: key }) } })),
    [`archive/${dir}/spl.csv`]: strToU8(csv),
    // An entry named for the prototype chain, too: the import keys its files by name.
    [`archive/${dir}/__proto__`]: strToU8("x"),
  });
  const untouched = () => {
    for (const f of ["max", "count", "leq", "avg"]) assert.equal((Object.prototype as Record<string, unknown>)[f], undefined, `Object.prototype gained ${f}`);
    assert.equal(({}).constructor, Object);
    assert.equal((Object as unknown as Record<string, unknown>).max, undefined, "Object gained max");
  };
  try {
    assert.ok((await importArchive(zip)).added.includes(key));
    untouched();
    await rebuildServiceRecords(key);
    untouched();
    const metrics = (await splHistoryStore.get(key))!.items[0]!.metrics;
    assert.deepEqual(Object.keys(metrics).sort(), ["LAeq 10", "prototype"]);
    assert.equal(metrics.prototype!.max, 90);

    // The box's export of it imports back, the prototype metric with it.
    const { zip: again, findings } = await exportArchive();
    untouched();
    assert.ok(!findings.some((f) => f.includes(key)), findings.join("\n"));
    await forget(key);
    const res = await importArchive(again);
    assert.ok(res.added.includes(key));
    assert.equal((await splHistoryStore.get(key))!.items[0]!.metrics.prototype!.max, 90);
    untouched();
  } finally {
    for (const f of ["max", "count", "leq", "avg"]) {
      delete (Object.prototype as Record<string, unknown>)[f];
      delete (Object as unknown as Record<string, unknown>)[f];
    }
    await forget(key);
    await fs.rm(path.join(dataDir, "archive", dir), { recursive: true, force: true });
  }
});

test("a CSV column named __proto__ or constructor is read as a column, on a row with no prototype", async () => {
  const dir = path.join(dataDir, "proto-rows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "spl.csv"), "at,__proto__,constructor,prototype,db\n2026-11-01T09:00:00.000Z,x,y,z,90\n");
  const rows = (await readArchiveRows(dir, "spl"))!;
  assert.equal(rows.length, 1);
  assert.equal(Object.getPrototypeOf(rows[0]), null);
  assert.deepEqual(Object.entries(rows[0]), [
    ["at", "2026-11-01T09:00:00.000Z"],
    ["__proto__", "x"],
    ["constructor", "y"],
    ["prototype", "z"],
    ["db", "90"],
  ]);
  assert.equal(({} as Record<string, unknown>).constructor, Object, "Object.prototype untouched");
});

test("a history merge keeps a column named __proto__ in the file it rewrites", async () => {
  // Left out when the rows were read, the column was gone from the target's
  // rewritten file, and the source holding it was deleted after.
  const { sampleArchive } = await import("./sample-archive.js");
  const { serviceDirPath } = await import("./archive-paths.js");
  const src = { serviceKey: "st1:pMergeProto:9am", serviceDate: DATE };
  const tgt = { serviceKey: "st1:pMergeProto:11am", serviceDate: DATE };
  const write = async (c: typeof src, text: string) => {
    await fs.mkdir(serviceDirPath(c.serviceKey, c.serviceDate), { recursive: true });
    await fs.writeFile(path.join(serviceDirPath(c.serviceKey, c.serviceDate), "spl.csv"), text);
  };
  try {
    await write(src, `at,itemId,item,__proto__,db\n${DATE}T09:00:00.000Z,i1,Welcome,77,90\n`);
    await write(tgt, `at,itemId,item,db\n${DATE}T11:00:00.000Z,i2,Sermon,88\n`);
    await sampleArchive.mergeInto(src, tgt);
    assert.equal(
      await fs.readFile(path.join(serviceDirPath(tgt.serviceKey, tgt.serviceDate), "spl.csv"), "utf8"),
      `at,itemId,item,__proto__,db\n${DATE}T09:00:00.000Z,i1,Welcome,77,90\n${DATE}T11:00:00.000Z,i2,Sermon,,88\n`,
    );
  } finally {
    for (const c of [src, tgt]) await fs.rm(serviceDirPath(c.serviceKey, c.serviceDate), { recursive: true, force: true });
  }
});
