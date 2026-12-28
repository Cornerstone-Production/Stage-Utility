// An archive export or import and atomicWrite's scratch file.
//
// A recorder writes its manifest through atomicWrite: a `.manifest.json.<pid>.<n>.tmp`
// beside it, then a rename, 10-25 ms apart. An export that listed the folder in that
// window read the scratch file after the rename took it away (ENOENT, a 503 on
// Download archive, `[backup] failed` on a scheduled one), or, when the rename came
// later, put the scratch file into the zip. It is never part of the archive, and an
// archive that carries one (an export from before this) must not write it back.
//
// A real file that vanishes mid-export is still a failure: only the scratch name is
// skipped.

import { strict as assert } from "node:assert";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { strToU8, unzipSync, zipSync } from "fflate";
import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-write-temp-");

const { ARCHIVE_KIND, exportArchive, importArchive } = await import("./archive-bundle.js");
const { archiveRoot, serviceDirPath } = await import("./archive-paths.js");
const { stageWrite } = await import("../write-queue.js");
const { StoreReadError } = await import("../data-store.js");

// readFile as archive-bundle calls it: through the CommonJS module object, which
// syncBuiltinESMExports republishes to the ES namespace.
const cjsFs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const SPL = "at,laeq\n2026-10-18T14:00:00.000Z,90\n";

async function serviceDir(name: string): Promise<string> {
  const dir = path.join(archiveRoot(), name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "spl.csv"), SPL);
  return dir;
}

/** Run `fn` with readFile of a path matching `when` first running `before`, once. */
async function withReadHook<T>(when: (file: string) => boolean, before: (file: string) => Promise<void>, fn: () => Promise<T>): Promise<{ result: T; fired: string[] }> {
  const real = cjsFs.promises.readFile;
  const fired: string[] = [];
  cjsFs.promises.readFile = (async (file: unknown, ...rest: unknown[]) => {
    if (typeof file === "string" && when(file) && fired.length === 0) {
      fired.push(file);
      await before(file);
    }
    return (real as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
  }) as typeof real;
  syncBuiltinESMExports();
  try {
    return { result: await fn(), fired };
  } finally {
    cjsFs.promises.readFile = real;
    syncBuiltinESMExports();
  }
}

test("an export racing a recorder's manifest rename resolves, with no scratch file in the zip", async () => {
  const dir = await serviceDir("2026-10-18_75953-plan-1-occ-a");
  const staged = await stageWrite(path.join(dir, "manifest.json"), '{"version":1}');
  // The recorder's rename lands the moment the export would read the scratch file.
  const { result, fired } = await withReadHook(
    (f) => f.endsWith(".tmp"),
    () => staged.commit(),
    () => exportArchive(),
  );
  assert.deepEqual(fired, [], "the export tried to read the scratch file");
  await staged.commit(); // the recorder's rename, after the export
  const names = Object.keys(unzipSync(result.zip)).filter((n) => n.includes("plan-1"));
  assert.deepEqual(names, ["archive/2026-10-18_75953-plan-1-occ-a/spl.csv"]);
});

test("a scratch file no rename ever takes is not shipped either", async () => {
  const dir = await serviceDir("2026-10-18_75953-plan-2-occ-a");
  const staged = await stageWrite(path.join(dir, "manifest.json"), '{"version":1}');
  try {
    const names = Object.keys(unzipSync((await exportArchive()).zip)).filter((n) => n.includes("plan-2"));
    assert.deepEqual(names, ["archive/2026-10-18_75953-plan-2-occ-a/spl.csv"]);
  } finally {
    await staged.discard();
  }
});

test("a real file that disappears mid-export still fails the export", async () => {
  const dir = await serviceDir("2026-10-18_75953-plan-3-occ-a");
  const spl = path.join(dir, "spl.csv");
  await assert.rejects(
    withReadHook(
      (f) => f === spl,
      () => fs.rm(spl),
      () => exportArchive(),
    ),
    (err: Error & { cause?: { code?: string } }) => {
      assert.ok(err instanceof StoreReadError, `not a StoreReadError: ${String(err)}`);
      assert.equal(err.cause?.code, "ENOENT");
      assert.match(err.message, /^spl\.csv in archive folder 2026-10-18_75953-plan-3-occ-a could not be read \(ENOENT\)$/);
      return true;
    },
  );
});

test("an import of an archive carrying a scratch file writes the service's files and not that one", async (t) => {
  const said = recordConsole(t);
  const lines = () => said.text("log", "warn", "error");
  const key = "st1:pT:t1";
  const date = "2026-11-01";
  const zip = zipSync({
    "manifest.json": strToU8(
      JSON.stringify({
        kind: ARCHIVE_KIND,
        version: 1,
        appVersion: "0",
        createdAt: `${date}T00:00:00.000Z`,
        services: [{ serviceKey: key, serviceDate: date, dir: "r" }],
      }),
    ),
    "archive/r/spl.csv": strToU8(SPL),
    "archive/r/.manifest.json.4242.7.tmp": strToU8('{"version":1}'),
  });
  await importArchive(zip);
  const written = (await fs.readdir(serviceDirPath(key, date))).sort();
  assert.deepEqual(written, ["spl.csv"]);
  assert.ok(lines().some((l) => l.startsWith("[archive] skipped a bundle entry that is an unfinished write:")), lines().join("\n"));
});
