// A History merge's journal (merge.json, sample-archive.ts MERGE_JOURNAL) never
// crosses a data archive, either way.
//
// The journal is true of the files of the box that wrote it. An entry it calls
// landed makes a retry skip reading that source file and then delete it with the
// source. Imported over a source folder that holds other rows (a merge-mode
// import unions them in), it deleted those rows on the receiver's next merge.
//
// Each journal here is written by a real merge with one real fs step failing,
// not by hand: a made-up hash could never match a target, and every test that
// relied on one would pass with the journal imported.

import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test, beforeEach, type TestContext } from "node:test";

import { unzipSync, zipSync } from "fflate";
import { captureConsoleDuringAsync } from "../fixtures/capture-console.js";
import { failOnce } from "../fixtures/fail-once.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-journal-");

const { buildArchive, importArchive } = await import("./archive-bundle.js");
const { sampleArchive, MERGE_JOURNAL } = await import("./sample-archive.js");
const { archiveRoot, serviceDirName, serviceDirPath } = await import("./archive-paths.js");
const { readArchiveRows } = await import("./archive-rows.js");
const { splHistoryStore } = await import("../spl-history-store.js");

const DATE = "2026-07-26";
const SRC = { serviceKey: "st1:plan:9am", serviceDate: DATE };
const TGT = { serviceKey: "st1:plan:11am", serviceDate: DATE };
const SRC_DIR = serviceDirName(SRC.serviceKey, SRC.serviceDate);
const BAPTISM = "at,event,mode,phase,personNumber,baptismIndex,segmentMs,itemId,item,detail";
const dir = (c: typeof SRC) => serviceDirPath(c.serviceKey, c.serviceDate);
const journalPath = path.join(dir(SRC), MERGE_JOURNAL);

function record(c: typeof SRC, planTitle = "Plan") {
  return {
    serviceKey: c.serviceKey,
    serviceTypeId: "st1",
    serviceTypeName: "Sunday",
    planId: "plan",
    planTitle,
    seriesTitle: null,
    serviceDate: c.serviceDate,
    serviceTimeId: null,
    serviceTimeStartsAt: null,
    meterId: null,
    metricKey: null,
    startedAt: `${c.serviceDate}T09:00:00.000Z`,
    endedAt: `${c.serviceDate}T12:15:00.000Z`,
    items: [],
  } as never;
}

async function writeCsv(c: typeof SRC, name: string, header: string, rows: string[]) {
  await fs.mkdir(dir(c), { recursive: true });
  await fs.writeFile(path.join(dir(c), name), [header, ...rows].join("\n") + "\n", "utf8");
}

const exists = (p: string) => fs.stat(p).then(() => true, () => false);

/** An empty box: no records, no raw files. */
async function emptyBox() {
  for (const c of [SRC, TGT]) await splHistoryStore.delete(c.serviceKey);
  await fs.rm(archiveRoot(), { recursive: true, force: true });
}

/** Both recordings, with raw rows, and a merge of SRC into TGT stopped where `stop` says. */
async function stoppedMerge(t: TestContext, stop: "finished" | "half") {
  await splHistoryStore.upsert(record(SRC));
  await splHistoryStore.upsert(record(TGT));
  await writeCsv(SRC, "spl.csv", "at,itemId,item,dbA", ["2026-07-26T11:00:00.000Z,item-a,Worship,95"]);
  await writeCsv(SRC, "baptism.csv", BAPTISM, ["2026-07-26T11:00:00.000Z,start,grouped,testimony,1,0,0,,,"]);
  await writeCsv(TGT, "spl.csv", "at,itemId,item,dbA", ["2026-07-26T11:30:00.000Z,item-b,Sermon,88"]);
  // finished: every row landed and every source file went, the folder itself
  // (holding only the journal) did not. half: spl landed, baptism did not.
  const restore =
    stop === "finished"
      ? failOnce(t, "rm", (p) => p === dir(SRC))
      : failOnce(t, "rename", (p) => p === path.join(dir(TGT), "baptism.csv"));
  await assert.rejects(sampleArchive.mergeInto(SRC, TGT), /injected/);
  restore();
  assert.ok(await exists(journalPath), "the stopped merge left its journal");
  if (stop === "finished") assert.deepEqual(await fs.readdir(dir(SRC)), [MERGE_JOURNAL]);
  else assert.ok(await exists(path.join(dir(SRC), "spl.csv")), "the source's rows are still there");
}

/** The bundle an older build of this branch exported: the journal in it, and
 *  the source's manifest entry pointing at its folder. */
async function bundleWithJournal(): Promise<Uint8Array> {
  const journal = new Uint8Array(await fs.readFile(journalPath));
  const files = unzipSync(await buildArchive());
  files[`archive/${SRC_DIR}/${MERGE_JOURNAL}`] = journal;
  const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]!));
  for (const s of manifest.services) if (s.serviceKey === SRC.serviceKey) s.dir = SRC_DIR;
  files["manifest.json"] = new TextEncoder().encode(JSON.stringify(manifest));
  return zipSync(files);
}

beforeEach(emptyBox);

for (const stop of ["finished", "half"] as const) {
  test(`export leaves out a ${stop} merge's journal, and keeps it on disk`, async (t) => {
    await stoppedMerge(t, stop);
    let zip!: Uint8Array;
    const lines = await captureConsoleDuringAsync(["warn"], async () => {
      zip = await buildArchive();
    });
    const files = unzipSync(zip);
    const names = Object.keys(files);
    assert.ok(names.includes(`archive/${serviceDirName(TGT.serviceKey, DATE)}/spl.csv`), names.join());
    assert.deepEqual(names.filter((n) => n.endsWith(`/${MERGE_JOURNAL}`)), [], names.join());
    assert.ok(await exists(journalPath), "the journal stays here for the merge's retry");
    assert.ok(lines.some((l) => l.startsWith("[archive] export:") && l.includes(MERGE_JOURNAL)), lines.join("\n"));

    const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]!));
    const src = manifest.services.find((s: { serviceKey: string }) => s.serviceKey === SRC.serviceKey);
    // A folder holding only the journal has no raw files to offer.
    assert.equal(src.dir, stop === "finished" ? null : SRC_DIR);
  });

  test(`importing a ${stop} merge's journal writes everything else and not the journal`, async (t) => {
    await stoppedMerge(t, stop);
    const zip = await bundleWithJournal();
    const bundled = unzipSync(zip);
    await emptyBox();

    let res!: Awaited<ReturnType<typeof importArchive>>;
    const lines = await captureConsoleDuringAsync(["warn"], async () => {
      res = await importArchive(zip);
    });
    assert.deepEqual([...res.added].sort(), [TGT.serviceKey, SRC.serviceKey].sort());
    assert.deepEqual(res.rawFilesFailed, []);
    assert.equal(await exists(journalPath), false, "the exporting server's journal landed here");
    assert.ok(lines.some((l) => l.startsWith("[archive] import:") && l.includes(MERGE_JOURNAL)), lines.join("\n"));

    // Every raw file came across as it was, once: nothing doubled, dropped or
    // merged on the way in.
    for (const [name, bytes] of Object.entries(bundled)) {
      if (!name.startsWith("archive/") || name.endsWith(`/${MERGE_JOURNAL}`)) continue;
      assert.deepEqual(new Uint8Array(await fs.readFile(path.join(archiveRoot(), name.slice("archive/".length)))), bytes, name);
    }
    if (stop === "half") assert.equal((await readArchiveRows(dir(SRC), "baptism"))?.length, 1);
    assert.equal((await readArchiveRows(dir(TGT), "spl"))?.length, 2);
  });
}

test("a merge-mode import's journal cannot delete this server's own source rows on its next merge", async (t) => {
  await stoppedMerge(t, "half");
  const zip = await bundleWithJournal();
  await emptyBox();

  // Here: the source recording only, with a row of its own the exporter never had.
  const OWN = "2026-07-26T10:45:00.000Z,item-z,Welcome,77";
  await splHistoryStore.upsert(record(SRC, "Plan, as recorded here"));
  await writeCsv(SRC, "spl.csv", "at,itemId,item,dbA", [OWN]);

  await captureConsoleDuringAsync(["warn", "log"], () => importArchive(zip, { mode: "merge" }));
  assert.ok(await exists(path.join(dir(TGT), "spl.csv")), "the target came across");
  assert.equal((await readArchiveRows(dir(SRC), "spl"))?.length, 2, "the import unioned the source's rows");

  await captureConsoleDuringAsync(["warn", "log"], () => sampleArchive.mergeInto(SRC, TGT));
  const rows = (await readArchiveRows(dir(TGT), "spl")) ?? [];
  assert.ok(
    rows.some((r) => r.itemId === "item-z"),
    `this server's own row was deleted with the source: ${JSON.stringify(rows)}`,
  );
  assert.equal(await exists(dir(SRC)), false, "the merge finished");
});
