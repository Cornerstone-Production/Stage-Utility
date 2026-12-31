// A History merge started while an archive export is reading. The export was on no
// queue: read beside the merge it had listed neither folder with the source's rows in
// it, or a file it had listed was gone. Every row is counted by identity in the zip.
// The merge is started from inside the export's own readFile, so where it lands does
// not depend on timing.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { strFromU8, unzipSync } from "fflate";

import { parseRows } from "../csv.js";
import { recordConsole } from "../fixtures/console-record.js";
import { attendanceRecord } from "../fixtures/history-records.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-export-", { home: true });

const { archiveRoot, serviceDirName, serviceDirPath } = await import("./archive-paths.js");
const { buildArchive } = await import("./archive-bundle.js");
const { attendanceStore } = await import("../attendance-store.js");
const { mergeServiceRecords } = await import("../history-edit.js");

const DATE = "2026-09-20";
const at = (min: number) => new Date(Date.parse(`${DATE}T14:00:00.000Z`) + min * 60_000).toISOString();

async function service(serviceKey: string, startMin: number, counts: number[]) {
  await attendanceStore.upsert(attendanceRecord({ serviceKey, serviceDate: DATE, startedAt: at(startMin), endedAt: at(startMin + 5) }));
  const dir = serviceDirPath(serviceKey, DATE);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, "attendance.csv"), ["at,attendance", ...counts.map((n, i) => `${at(startMin + i)},${n}`)].join("\n") + "\n");
  return dir;
}

/** The people count of every raw attendance row in `files` whose path passes `mine`, sorted. */
const counts = (files: Record<string, string>) =>
  Object.values(files).flatMap((csv) => parseRows(csv).slice(1).map((r) => r[1])).sort();

for (const { name, source, target } of [
  { name: "the source's folder", source: "a", target: "b" },
  { name: "the target's folder", source: "b", target: "a" },
]) {
  test(`a merge started while an export reads ${name} waits for it, and the archive holds every row once`, { timeout: 20_000 }, async (t) => {
    recordConsole(t);
    // The export reads the folders by name, so the one that starts with a first.
    const keys = { source: `${source}-src`, target: `${target}-tgt` };
    const srcDir = await service(keys.source, 10, [11, 12]);
    const tgtDir = await service(keys.target, 0, [21, 21, 22]);
    const first = path.join(source === "a" ? srcDir : tgtDir, "attendance.csv");

    const order: string[] = [];
    let merging: Promise<unknown> | null = null;
    const real = fsp.readFile;
    t.mock.method(fsp, "readFile", (async (...args: Parameters<typeof real>) => {
      const read = await real(...args);
      if (!merging && args[0] === first) {
        merging = mergeServiceRecords(keys.source, keys.target).then(() => order.push("merge"));
        // Long enough for a merge that does not wait to have moved everything.
        await Promise.race([merging, new Promise((resolve) => setTimeout(resolve, 300))]);
      }
      return read;
    }) as never);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    const zip = await buildArchive();
    order.push("export");
    assert.ok(merging, "the hook never fired");
    await merging;
    const mine = [keys.source, keys.target].map((k) => `archive/${serviceDirName(k, DATE)}/`);
    const packed = Object.entries(unzipSync(zip)).filter(([n]) => n.endsWith(".csv") && mine.some((folder) => n.startsWith(folder))).map(([n, bytes]) => [n, strFromU8(bytes)]);
    assert.deepEqual(counts(Object.fromEntries(packed)), ["11", "12", "21", "21", "22"]);
    assert.deepEqual(order, ["export", "merge"]);
    // And the merge went on to do its own work.
    assert.deepEqual((await fsp.readdir(archiveRoot())).filter((n) => mine[0]!.includes(n)), []);
    const merged = ["attendance.csv", "attendance.101.csv"].map(async (n) => [n, await fsp.readFile(path.join(tgtDir, n), "utf8")]);
    assert.deepEqual(counts(Object.fromEntries(await Promise.all(merged))), ["11", "12", "21", "21", "22"]);
  });
}
