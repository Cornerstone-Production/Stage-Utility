// Packing an export: off the main thread, and into a zip every reader takes.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { Unzip } from "fflate";
import { recordConsole } from "../fixtures/console-record.js";
import { splRecord } from "../fixtures/history-records.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { unzipToMemory } from "../zip-bounded.js";

recordConsole();
tempDataDir("archive-zip-");

const { packZip } = await import("./archive-zip.js");
const { exportArchive, importArchive } = await import("./archive-bundle.js");
const { archiveRoot, serviceDirPath } = await import("./archive-paths.js");
const { ARCHIVE_UNZIP_LIMITS } = await import("./archive-unzip.js");
const { splHistoryStore } = await import("../spl-history-store.js");

const text = (s: string) => new TextEncoder().encode(s);
/** Rows that pack about as a sound level file does. */
const rows = (bytes: number) => Buffer.from(randomBytes(bytes / 4).toString("hex").replace(/(.{20})/g, "2026-10-04T14:00:00,$1\n"));

test("packing does its work off the main thread", async () => {
  // CPU time, not the clock: a busy machine makes everything slower and moves no work
  // between threads. One file, so taking a turn between files is not enough.
  const files = new Map([["archive/a/spl.csv", rows(24 * 1024 * 1024)]]);
  const [main, all] = [process.threadCpuUsage(), process.cpuUsage()];
  await packZip(files);
  const [onMain, inAll] = [process.threadCpuUsage(main), process.cpuUsage(all)].map((u) => u.user + u.system);
  assert.ok(onMain! * 4 < inAll!, `the main thread did ${onMain} of ${inAll} microseconds of the packing`);
});

test("an unpacked file is let go once it is in the zip", async () => {
  const files = new Map([["a", text("1")], ["b", text("2")]]);
  await packZip(files);
  assert.equal(files.size, 0);
});

test("packed data that holds a zip marker is read back whole by an import's reader", async () => {
  // Random bytes do not pack, so deflate stores them as they are, markers and all. A
  // reader that has to look for the entry's end stops at the first of these.
  const body = randomBytes(60_000);
  for (const [i, marker] of [0x04034b50, 0x08074b50, 0x02014b50].entries()) body.writeUInt32LE(marker, 9_000 * (i + 1));
  const got = unzipToMemory(await packZip(new Map<string, Uint8Array>([["archive/a/x.csv", body], ["after", text("next")]])), ARCHIVE_UNZIP_LIMITS);
  assert.deepEqual([...got.keys()], ["archive/a/x.csv", "after"]);
  assert.ok(body.equals(got.get("archive/a/x.csv")!), "the marked file did not come back as it went in");
});

test("each entry follows the one before with no gap, its sizes in its header", async () => {
  // A gap is what macOS's own unzip refuses; a size left out is what a reader has to guess at.
  const zip = Buffer.from(await packZip(new Map([["a", rows(4096)], ["empty", new Uint8Array(0)], ["b", text("2")]])));
  const names: string[] = [];
  let at = 0;
  for (; zip.readUInt32LE(at) === 0x04034b50; at += 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28) + zip.readUInt32LE(at + 18)) {
    names.push(zip.toString("utf8", at + 30, at + 30 + zip.readUInt16LE(at + 26)));
  }
  assert.deepEqual(names, ["a", "empty", "b"]);
  assert.equal(zip.readUInt32LE(at), 0x02014b50, "the directory does not follow the last entry");

  const sizes: (number | undefined)[] = [];
  new Unzip((f) => sizes.push(f.originalSize)).push(zip, true);
  assert.deepEqual(sizes.map((s) => typeof s), ["number", "number", "number"]);
});

test("a file that cannot be packed fails the pack, and the next one is not affected", async () => {
  await assert.rejects(packZip(new Map([["a", text("1")], ["b", null as never]])), TypeError);
  assert.equal(unzipToMemory(await packZip(new Map([["a", text("1")]])), ARCHIVE_UNZIP_LIMITS).size, 1);
});

test("an export imports back with every name and byte: __proto__, non-ASCII, empty and many files", async () => {
  await splHistoryStore.upsert(splRecord({ serviceKey: "st1:p1:t1", serviceDate: "2026-10-04" }));
  const dir = serviceDirPath("st1:p1:t1", "2026-10-04");
  const wrote = new Map<string, string>([
    ["__proto__", "at,db\n1,90\n"],
    ["constructor", "at,db\n1,91\n"],
    ["empty.csv", ""],
    ["été 🎵.csv", "at,item\n1,Où\n"],
    ["spl.csv", rows(400_000).toString()],
    ...Array.from({ length: 120 }, (_, i): [string, string] => [`rolled-${i}.csv`, `at,db\n${i},90\n`]),
  ]);
  await fs.mkdir(dir, { recursive: true });
  for (const [name, body] of wrote) await fs.writeFile(path.join(dir, name), body);

  const { zip, findings } = await exportArchive();
  assert.deepEqual(findings, []);
  await fs.rm(archiveRoot(), { recursive: true });
  await splHistoryStore.delete("st1:p1:t1");
  const result = await importArchive(zip);

  assert.deepEqual([result.added, result.rawFilesFailed], [["st1:p1:t1"], []]);
  assert.deepEqual((await fs.readdir(dir)).sort(), [...wrote.keys()].sort());
  for (const [name, body] of wrote) assert.ok((await fs.readFile(path.join(dir, name), "utf8")) === body, `${name} did not come back as it went in`);
});

test("a second export reads nothing until the first is packed", async (t) => {
  // Each holds every file it read. Two that overlapped would hold both.
  const dir = path.join(archiveRoot(), "2026-10-11_two");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "spl.csv"), rows(4 * 1024 * 1024));
  const order: string[] = [];
  const cjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const real = cjs.promises.readFile;
  cjs.promises.readFile = ((file: unknown, ...rest: unknown[]) => {
    if (String(file).includes("2026-10-11_two")) order.push("read");
    return (real as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
  }) as typeof real;
  syncBuiltinESMExports();
  t.after(() => {
    cjs.promises.readFile = real;
    syncBuiltinESMExports();
  });
  await Promise.all([1, 2].map((n) => exportArchive().then(() => order.push(`${n} packed`))));
  assert.deepEqual(order, ["read", "1 packed", "read", "2 packed"]);
});
