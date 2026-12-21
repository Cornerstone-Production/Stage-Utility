// Merging two recordings has to move the raw rows, or it undoes itself.
//
// The archive is the source of truth, not a copy: forget(targetKey) — which the
// merge calls so the recorder cannot write its stale copy back — is precisely
// what makes the next SPL resume rebuild the record from the raw CSVs. That
// rebuild read the target's own directory, which had never heard of the items
// merged in from the source, so the operator watched the merge succeed and the
// next restart silently put it back.
//
// Two fixes landing on separate branches, each correct alone: the merge learned
// to forget() (#216) and SPL learned to rebuild on resume (#219). Nothing
// exercised the pair until they were both on beta.

import assert from "node:assert/strict";
import { describe, it, beforeEach, type TestContext } from "node:test";
import { syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-arcmerge-", { home: true });

const { sampleArchive } = await import("./sample-archive.js");
const { serviceDirPath } = await import("./archive-paths.js");
const { rebuildSplItems } = await import("./rebuild.js");
const { readArchiveRows } = await import("./archive-rows.js");
const fsDefault = (await import("node:fs/promises")).default;

const DATE = "2026-07-26";
const SRC = { serviceKey: "st1:plan:9am", serviceDate: DATE };
const TGT = { serviceKey: "st1:plan:11am", serviceDate: DATE };

/** Write a spl.csv by hand — the appender's own path is covered elsewhere, and
 *  fixing the bytes makes the assertions about what survived unambiguous. */
async function writeSpl(ctx: { serviceKey: string; serviceDate: string }, header: string, rows: string[]) {
  const dir = serviceDirPath(ctx.serviceKey, ctx.serviceDate);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "spl.csv"), [header, ...rows].join("\n") + "\n", "utf8");
}

describe("sampleArchive.mergeInto", () => {
  beforeEach(async () => {
    for (const c of [SRC, TGT]) {
      await fs.rm(serviceDirPath(c.serviceKey, c.serviceDate), { recursive: true, force: true });
    }
  });

  it("a rebuild after the merge still holds the source's items", async () => {
    // THE bug. Without the row move, rebuilding the target discards item-a
    // entirely — the merge is gone and nothing reported a failure.
    await writeSpl(TGT, "at,itemId,item,dbA", [
      "2026-07-26T11:10:00.000Z,item-b,Sermon,88",
      "2026-07-26T11:11:00.000Z,item-b,Sermon,90",
    ]);
    await writeSpl(SRC, "at,itemId,item,dbA", [
      "2026-07-26T11:00:00.000Z,item-a,Worship,95",
      "2026-07-26T11:01:00.000Z,item-a,Worship,97",
    ]);

    await sampleArchive.mergeInto(SRC, TGT);

    const items = await rebuildSplItems(TGT.serviceKey, TGT.serviceDate);
    assert.ok(items, "target should still rebuild");
    const ids = items.map((i) => i.itemId).sort();
    assert.deepEqual(ids, ["item-a", "item-b"], "the merged-in item must survive the rebuild");
    const a = items.find((i) => i.itemId === "item-a")!;
    assert.equal(a.metrics.dbA?.max, 97, "the source's samples came with it");
    assert.equal(a.metrics.dbA?.count, 2);
  });

  it("orders the merged rows by time, so an earlier fragment does not land last", async () => {
    // The merge panel offers every same-day recording, so the source is as often
    // the leading fragment as the trailing tail. rebuild takes each item's LAST
    // row as its end, so appending an earlier fragment onto the end would date
    // the whole service to the wrong moment.
    await writeSpl(TGT, "at,itemId,item,dbA", ["2026-07-26T11:30:00.000Z,item-b,Sermon,88"]);
    await writeSpl(SRC, "at,itemId,item,dbA", ["2026-07-26T11:00:00.000Z,item-a,Worship,95"]);

    await sampleArchive.mergeInto(SRC, TGT);

    const rows = await readArchiveRows(serviceDirPath(TGT.serviceKey, TGT.serviceDate), "spl");
    assert.deepEqual(
      rows?.map((r) => r.at),
      ["2026-07-26T11:00:00.000Z", "2026-07-26T11:30:00.000Z"],
      "rows must come out chronological regardless of which side they came from",
    );
  });

  it("widens to the union when the two recordings carry different metrics", async () => {
    // A meter reporting a metric in one service and not the other must not leave
    // a ragged file: every row is rewritten against the union header, so the
    // cells that were never measured are empty rather than misaligned.
    await writeSpl(TGT, "at,itemId,item,dbA", ["2026-07-26T11:30:00.000Z,item-b,Sermon,88"]);
    await writeSpl(SRC, "at,itemId,item,dbC", ["2026-07-26T11:00:00.000Z,item-a,Worship,95"]);

    await sampleArchive.mergeInto(SRC, TGT);

    const rows = await readArchiveRows(serviceDirPath(TGT.serviceKey, TGT.serviceDate), "spl");
    assert.equal(rows?.length, 2);
    const [first, second] = rows!;
    assert.equal(first.dbC, "95", "the source's own metric survived");
    assert.equal(first.dbA, "", "and the column it never measured is empty, not shifted");
    assert.equal(second.dbA, "88");
    assert.equal(second.dbC, "");

    // And the rebuild reads it back as two separate metrics, not one smeared one.
    const items = await rebuildSplItems(TGT.serviceKey, TGT.serviceDate);
    assert.equal(items?.find((i) => i.itemId === "item-a")!.metrics.dbC?.max, 95);
    assert.equal(items?.find((i) => i.itemId === "item-b")!.metrics.dbA?.max, 88);
  });

  it("removes the source directory and restates the target's manifest", async () => {
    await writeSpl(TGT, "at,itemId,item,dbA", ["2026-07-26T11:30:00.000Z,item-b,Sermon,88"]);
    await writeSpl(SRC, "at,itemId,item,dbA", ["2026-07-26T11:00:00.000Z,item-a,Worship,95"]);

    await sampleArchive.mergeInto(SRC, TGT);

    await assert.rejects(
      () => fs.stat(serviceDirPath(SRC.serviceKey, SRC.serviceDate)),
      "the source archive must not outlive the record it belonged to",
    );
    const manifest = JSON.parse(
      await fs.readFile(path.join(serviceDirPath(TGT.serviceKey, TGT.serviceDate), "manifest.json"), "utf8"),
    );
    assert.deepEqual(manifest.files, ["spl.csv"]);
    assert.equal(manifest.serviceKey, TGT.serviceKey);
  });

  it("does nothing when the source never recorded anything", async () => {
    await writeSpl(TGT, "at,itemId,item,dbA", ["2026-07-26T11:30:00.000Z,item-b,Sermon,88"]);
    const moved = await sampleArchive.mergeInto(SRC, TGT);
    assert.deepEqual(moved, {}, "nothing to move");
    const rows = await readArchiveRows(serviceDirPath(TGT.serviceKey, TGT.serviceDate), "spl");
    assert.equal(rows?.length, 1, "the target is untouched");
  });

  it("drops the target's rolled files, so their rows are not read back twice", async () => {
    // The union rewrite puts every row in `spl.csv`. A leftover `spl.2.csv` would
    // be walked by the reader on top of it and each of its rows counted again.
    const dir = serviceDirPath(TGT.serviceKey, TGT.serviceDate);
    await writeSpl(TGT, "at,itemId,item,dbA", ["2026-07-26T11:30:00.000Z,item-b,Sermon,88"]);
    await fs.writeFile(
      path.join(dir, "spl.2.csv"),
      "at,itemId,item,dbC\n2026-07-26T11:31:00.000Z,item-b,Sermon,70\n",
      "utf8",
    );
    await writeSpl(SRC, "at,itemId,item,dbA", ["2026-07-26T11:00:00.000Z,item-a,Worship,95"]);

    await sampleArchive.mergeInto(SRC, TGT);

    const names = await fs.readdir(dir);
    assert.ok(!names.includes("spl.2.csv"), "the rolled file must be gone, not left to double-count");
    const rows = await readArchiveRows(dir, "spl");
    assert.equal(rows?.length, 3, "all three rows, once each");
  });
});

// A merge that fails after its first write leaves rows in two places: the
// source still there beside a target already holding its rows, or a rolled
// file beside the union that holds its rows. The operator's retry read both,
// and a baptism service went from 2 rows to 4. Each case below makes one real
// step of the merge fail once (fs is mocked, so the merge's own journal is on
// disk as a real failure leaves it), then runs the merge again: the target
// must come out byte for byte as one clean run leaves it.
describe("sampleArchive.mergeInto run again after it failed part-way", () => {
  const dir = (c: { serviceKey: string; serviceDate: string }) => serviceDirPath(c.serviceKey, c.serviceDate);

  async function writeCsv(ctx: typeof SRC, name: string, header: string, rows: string[]) {
    await fs.mkdir(dir(ctx), { recursive: true });
    await fs.writeFile(path.join(dir(ctx), name), [header, ...rows].join("\n") + "\n", "utf8");
  }
  const BAPTISM = "at,event,mode,phase,personNumber,baptismIndex,segmentMs,itemId,item,detail";
  const read = (ctx: typeof SRC, name: string) => fs.readFile(path.join(dir(ctx), name), "utf8");
  const OTHER = { serviceKey: "st1:plan:5pm", serviceDate: DATE };

  /** Make `method` reject once, for the first call whose path `matches`. */
  function failOnce(t: TestContext, method: "rm" | "rename", matches: (p: string) => boolean) {
    const real = fsDefault[method] as (...a: unknown[]) => Promise<unknown>;
    let failed = false;
    t.mock.method(fsDefault, method, (async (...args: unknown[]) => {
      const p = String(args[method === "rename" ? 1 : 0]);
      if (!failed && matches(p)) {
        failed = true;
        throw Object.assign(new Error("injected"), { code: "EIO" });
      }
      return real(...args);
    }) as never);
    syncBuiltinESMExports();
    return () => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      assert.ok(failed, "the injected failure never fired");
    };
  }

  /** The target after one clean merge of the same files, to compare against. */
  async function cleanRun(seed: () => Promise<void>, names: string[]) {
    await seed();
    await sampleArchive.mergeInto(SRC, TGT);
    const out: Record<string, string> = {};
    for (const n of names) out[n] = await read(TGT, n);
    for (const d of [dir(SRC), dir(TGT)]) await fs.rm(d, { recursive: true, force: true });
    return out;
  }

  beforeEach(async () => {
    for (const d of [dir(SRC), dir(TGT), dir(OTHER)]) await fs.rm(d, { recursive: true, force: true });
  });

  it("does not double the rows when the source's removal failed", async (t) => {
    const seed = async () => {
      await writeCsv(TGT, "baptism.csv", BAPTISM, ["2026-07-26T11:30:00.000Z,start,grouped,testimony,1,0,0,,,"]);
      await writeCsv(SRC, "baptism.csv", BAPTISM, [
        "2026-07-26T11:00:00.000Z,start,grouped,testimony,1,0,0,,,",
        "2026-07-26T11:05:00.000Z,finish,grouped,idle,1,0,0,,,people=1",
      ]);
      await writeCsv(TGT, "spl.csv", "at,itemId,item,dbA", ["2026-07-26T11:30:00.000Z,item-b,Sermon,88"]);
      await writeCsv(SRC, "spl.csv", "at,itemId,item,dbC", ["2026-07-26T11:00:00.000Z,item-a,Worship,95"]);
    };
    const clean = await cleanRun(seed, ["baptism.csv", "spl.csv"]);
    assert.equal(clean["baptism.csv"].trim().split("\n").length, 4, "header and three rows");
    await seed();

    // Part-way through: baptism.csv is gone, spl.csv is not.
    const restore = failOnce(t, "rm", (p) => p === path.join(dir(SRC), "spl.csv"));
    await assert.rejects(sampleArchive.mergeInto(SRC, TGT), /injected/);
    restore();
    await fs.stat(path.join(dir(SRC), "spl.csv")); // beside a target holding its rows

    const again = await sampleArchive.mergeInto(SRC, TGT);
    assert.equal(await read(TGT, "baptism.csv"), clean["baptism.csv"]);
    assert.equal(await read(TGT, "spl.csv"), clean["spl.csv"]);
    assert.deepEqual(again, { spl: 0, baptism: 0 }, "nothing new to move");
    await assert.rejects(fs.stat(dir(SRC)), "the retry finishes the job and removes the source");
  });

  it("does not double the rows when one source landed and the next did not", async (t) => {
    const seed = async () => {
      await writeCsv(SRC, "spl.csv", "at,itemId,item,dbA", ["2026-07-26T11:00:00.000Z,item-a,Worship,95"]);
      await writeCsv(SRC, "baptism.csv", BAPTISM, ["2026-07-26T11:00:00.000Z,start,grouped,testimony,1,0,0,,,"]);
      await writeCsv(TGT, "spl.csv", "at,itemId,item,dbA", ["2026-07-26T11:30:00.000Z,item-b,Sermon,88"]);
    };
    const clean = await cleanRun(seed, ["baptism.csv", "spl.csv"]);
    await seed();

    // The spl write lands; the baptism write fails.
    const restore = failOnce(t, "rename", (p) => p === path.join(dir(TGT), "baptism.csv"));
    await assert.rejects(sampleArchive.mergeInto(SRC, TGT), /injected/);
    restore();
    await assert.rejects(fs.stat(path.join(dir(TGT), "baptism.csv")), "the baptism write did not land");

    const again = await sampleArchive.mergeInto(SRC, TGT);
    assert.equal(await read(TGT, "spl.csv"), clean["spl.csv"]);
    assert.equal(await read(TGT, "baptism.csv"), clean["baptism.csv"]);
    assert.deepEqual(again, { spl: 0, baptism: 1 });
  });

  it("does not double the target's own rows when dropping a rolled file failed", async (t) => {
    const seed = async () => {
      await writeCsv(TGT, "spl.csv", "at,itemId,item,dbA", ["2026-07-26T11:30:00.000Z,item-b,Sermon,88"]);
      await writeCsv(TGT, "spl.2.csv", "at,itemId,item,dbC", ["2026-07-26T11:31:00.000Z,item-b,Sermon,70"]);
      await writeCsv(SRC, "spl.csv", "at,itemId,item,dbA", ["2026-07-26T11:00:00.000Z,item-a,Worship,95"]);
    };
    const clean = await cleanRun(seed, ["spl.csv"]);
    await seed();

    const restore = failOnce(t, "rm", (p) => p === path.join(dir(TGT), "spl.2.csv"));
    await assert.rejects(sampleArchive.mergeInto(SRC, TGT), /injected/);
    restore();
    await fs.stat(path.join(dir(TGT), "spl.2.csv")); // the rolled file is still beside the union

    await sampleArchive.mergeInto(SRC, TGT);
    assert.equal(await read(TGT, "spl.csv"), clean["spl.csv"]);
    assert.equal((await readArchiveRows(dir(TGT), "spl"))?.length, 3, "all three rows, once each");
    await assert.rejects(fs.stat(path.join(dir(TGT), "spl.2.csv")), "the retry drops the rolled file");
  });

  it("refuses to finish into a different recording than the one it stopped part-way into", async (t) => {
    await writeCsv(SRC, "spl.csv", "at,itemId,item,dbA", ["2026-07-26T11:00:00.000Z,item-a,Worship,95"]);
    const restore = failOnce(t, "rm", (p) => p.startsWith(dir(SRC)));
    await assert.rejects(sampleArchive.mergeInto(SRC, TGT), /injected/);
    restore();
    await assert.rejects(sampleArchive.mergeInto(SRC, OTHER), /stopped part-way/);
  });

  it("merges into another recording once the one it stopped part-way into is gone", async (t) => {
    await writeCsv(SRC, "spl.csv", "at,itemId,item,dbA", ["2026-07-26T11:00:00.000Z,item-a,Worship,95"]);
    const restore = failOnce(t, "rm", (p) => p.startsWith(dir(SRC)));
    await assert.rejects(sampleArchive.mergeInto(SRC, TGT), /injected/);
    restore();
    await fs.rm(dir(TGT), { recursive: true, force: true }); // deleted from History since
    assert.deepEqual(await sampleArchive.mergeInto(SRC, OTHER), { spl: 1 });
    assert.equal((await readArchiveRows(dir(OTHER), "spl"))?.length, 1);
    await assert.rejects(fs.stat(dir(SRC)), "the source is removed");
  });
});

// Two real observations can match in every cell, stamp to the millisecond
// included: two presses that join one cue press each log the same `skipped`
// automation row when it settles (automation-engine.ts joinPress), in one tick.
// Read as one row, a merge dropped one of them on its first run.
describe("sampleArchive.mergeInto keeps rows that are alike", () => {
  const dir = (c: { serviceKey: string; serviceDate: string }) => serviceDirPath(c.serviceKey, c.serviceDate);
  const EVENTS = "at,source,kind,detail,itemId,plannedLengthSec,preService";
  const SKIPPED = "2026-07-26T11:00:00.000Z,automation,skipped,lights: already on (just pressed),,,";

  beforeEach(async () => {
    for (const d of [dir(SRC), dir(TGT)]) await fs.rm(d, { recursive: true, force: true });
  });

  it("moves a source row alike to one the target already holds", async () => {
    for (const c of [SRC, TGT]) {
      await fs.mkdir(dir(c), { recursive: true });
      await fs.writeFile(path.join(dir(c), "events.csv"), `${EVENTS}\n${SKIPPED}\n`, "utf8");
    }
    assert.deepEqual(await sampleArchive.mergeInto(SRC, TGT), { events: 1 });
    assert.equal((await readArchiveRows(dir(TGT), "events"))?.length, 2);
  });

  it("keeps both of two alike rows in one file", async () => {
    await fs.mkdir(dir(TGT), { recursive: true });
    await fs.writeFile(path.join(dir(TGT), "events.csv"), `${EVENTS}\n${SKIPPED}\n${SKIPPED}\n`, "utf8");
    await fs.mkdir(dir(SRC), { recursive: true });
    await fs.writeFile(path.join(dir(SRC), "events.csv"), `${EVENTS}\n2026-07-26T10:00:00.000Z,pco,item,Welcome,i1,60,false\n`, "utf8");
    assert.deepEqual(await sampleArchive.mergeInto(SRC, TGT), { events: 1 });
    assert.equal((await readArchiveRows(dir(TGT), "events"))?.length, 3);
  });
});
