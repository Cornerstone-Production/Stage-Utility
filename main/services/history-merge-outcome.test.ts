// What a History merge answers when it cannot do what was asked: a merge of a
// recording into itself, into one that is not there, or one whose writes fail
// part-way. Each must say so; none may answer success having done nothing, or
// fail without saying which records already merged.

import assert from "node:assert/strict";
import { describe, it, beforeEach, type TestContext } from "node:test";

import type { SplItemHistory } from "../types/stage.js";
import { recordConsole } from "./fixtures/console-record.js";
import { attendanceRecord, splItem, splRecord, timelineItem, timelineRecord } from "./fixtures/history-records.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-history-merge-outcome-", { home: true });

const { attendanceStore } = await import("./attendance-store.js");
const { baptismStore } = await import("./baptism-store.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { splHistoryStore } = await import("./spl-history-store.js");
const { mergeServiceRecords } = await import("./history-edit.js");
const { replyStatus } = await import("./reply-error.js");

const T = Date.parse("2026-09-20T14:00:00.000Z");
const iso = (offsetMs: number) => new Date(T + offsetMs).toISOString();

const span = (key: string) => ({ serviceKey: key, serviceDate: "2026-09-20", startedAt: iso(0), endedAt: iso(60 * 60_000) });

const timeline = (key: string, items: { itemId: string; sequence: number; at: number }[]) =>
  timelineRecord({ ...span(key), items: items.map(({ itemId, sequence, at }) => timelineItem({ itemId, sequence, startedAt: iso(at), endedAt: iso(at + 300_000) })) });

const attendance = (key: string) =>
  attendanceRecord({ ...span(key), serviceStartedAt: iso(0), samples: [{ t: iso(0), attendance: 0, occupancy: 10 }], attendanceBaseline: 10, totalAttendance: 10 });

beforeEach(async () => {
  for (const k of ["m-src", "m-tgt"]) {
    await serviceTimelineStore.delete(k);
    await attendanceStore.delete(k);
    await splHistoryStore.delete(k);
  }
});

const status = (want: number) => (err: unknown) => (err as { status?: number }).status === want;

describe("a merge that cannot be done is refused", () => {
  it("a recording merged into itself answers 400, not success", async () => {
    await serviceTimelineStore.upsert(timeline("m-tgt", [{ itemId: "a", sequence: 0, at: 0 }]));
    await assert.rejects(() => mergeServiceRecords("m-tgt", "m-tgt"), status(400));
  });

  it("an empty key answers 400", async () => {
    await assert.rejects(() => mergeServiceRecords("", "m-tgt"), status(400));
    await assert.rejects(() => mergeServiceRecords("m-src", ""), status(400));
  });

  it("a source with nothing to merge answers 404, not success", async () => {
    await serviceTimelineStore.upsert(timeline("m-tgt", [{ itemId: "a", sequence: 0, at: 0 }]));
    await assert.rejects(() => mergeServiceRecords("m-src", "m-tgt"), status(404));
    assert.ok(await serviceTimelineStore.get("m-tgt"), "the target must still be there");
  });

  it("a target with no recording answers 404, and the source is untouched", async () => {
    await serviceTimelineStore.upsert(timeline("m-src", [{ itemId: "a", sequence: 0, at: 0 }]));
    await assert.rejects(() => mergeServiceRecords("m-src", "m-tgt"), status(404));
    assert.ok(await serviceTimelineStore.get("m-src"), "the source must still be there");
  });
});

describe("item time corrections a merge cannot keep", () => {
  it("a source correction that differs from the target's own for the run, or names no run, is logged, not dropped silently", async (t) => {
    const logged = recordConsole(t);
    const tgt = timeline("m-tgt", [{ itemId: "song", sequence: 0, at: 0 }]);
    tgt.itemTimeEdits = [{ itemId: "song", sequence: 0, startedAt: iso(30_000), editedAt: iso(0) }];
    await serviceTimelineStore.upsert(tgt);
    const src = timeline("m-src", [{ itemId: "song", sequence: 0, at: 60_000 }]);
    src.itemTimeEdits = [
      { itemId: "song", sequence: 0, startedAt: iso(90_000), editedAt: iso(0) },
      // An edit whose run is not in its own record has nothing to follow either.
      { itemId: "ghost", sequence: 3, endedAt: iso(90_000), editedAt: iso(0) },
    ];
    await serviceTimelineStore.upsert(src);

    await mergeServiceRecords("m-src", "m-tgt");

    const lines = logged.text("warn");
    const said = lines.filter((l) => l.startsWith("[history] merge of m-src into m-tgt: 2 item time correction(s) were not applied"));
    assert.equal(said.length, 1, lines.join("\n"));
    assert.match(said[0], /song#0/);
    assert.match(said[0], /ghost#3/);
    assert.deepEqual((await serviceTimelineStore.get("m-tgt"))?.itemTimeEdits?.map((e) => e.startedAt), [iso(30_000)], "the target keeps its own");
  });

  it("a merge that keeps every correction says nothing about them", async (t) => {
    const logged = recordConsole(t);
    await serviceTimelineStore.upsert(timeline("m-tgt", [{ itemId: "doors", sequence: 0, at: 0 }]));
    const src = timeline("m-src", [{ itemId: "song", sequence: 0, at: 600_000 }]);
    src.itemTimeEdits = [{ itemId: "song", sequence: 0, endedAt: iso(700_000), editedAt: iso(0) }];
    await serviceTimelineStore.upsert(src);

    await mergeServiceRecords("m-src", "m-tgt");

    // A check that nothing was said, so it reads every level, not only the warn the old capture took.
    const lines = logged.text();
    assert.deepEqual(lines.filter((l) => l.includes("item time correction")), [], lines.join("\n"));
  });
});

describe("a merge that fails part-way says what already merged", () => {
  it("names the leg that failed and the ones that landed, on the error and in the log", async (t) => {
    const logged = recordConsole(t);
    await serviceTimelineStore.upsert(timeline("m-tgt", [{ itemId: "a", sequence: 0, at: 0 }]));
    await serviceTimelineStore.upsert(timeline("m-src", [{ itemId: "b", sequence: 0, at: 600_000 }]));
    await attendanceStore.upsert(attendance("m-tgt"));
    await attendanceStore.upsert(attendance("m-src"));
    await splHistoryStore.upsert(splRecord({ ...span("m-tgt"), items: [] }));
    await splHistoryStore.upsert(splRecord({ ...span("m-src"), items: [] }));
    t.mock.method(attendanceStore, "upsert", async () => {
      throw new Error("disk full");
    });

    await assert.rejects(
      () => mergeServiceRecords("m-src", "m-tgt"),
      (err: unknown) => {
        const e = err as Error & { failed?: string; outcome?: { merged: string[]; moved: string[] } };
        assert.equal(e.failed, "attendance");
        assert.deepEqual(e.outcome?.merged, ["spl"]);
        assert.deepEqual(e.outcome?.moved, []);
        assert.match(e.message, /spl had already merged/);
        assert.match(e.message, /attendance/);
        assert.match(e.message, /disk full/, "the cause, as a reply may tell it");
        assert.equal(replyStatus(e), 500);
        return true;
      },
    );
    const lines = logged.text("log", "warn", "error");
    assert.equal(
      lines.filter((l) => l.startsWith("[history-edit] merge m-src -> m-tgt: could not write the attendance record")).length,
      1,
      lines.join("\n"),
    );
    assert.ok(await attendanceStore.get("m-src"), "a leg that failed leaves its source in place");
  });

  // The page lists a recording, and offers Merge on it, by its timeline record.
  for (const [leg, stop] of [
    ["spl", (t: TestContext, fail: () => Promise<never>) => t.mock.method(splHistoryStore, "upsert", fail)],
    ["attendance", (t: TestContext, fail: () => Promise<never>) => t.mock.method(attendanceStore, "upsert", fail)],
    ["baptism sessions", (t: TestContext, fail: () => Promise<never>) => t.mock.method(baptismStore, "rekeyServiceKey", fail)],
  ] as const) {
    it(`stopped at the ${leg} leg, the source can still be merged from the page, and the next press finishes`, async (t) => {
      recordConsole(t);
      for (const k of ["m-tgt", "m-src"]) {
        await serviceTimelineStore.upsert(timeline(k, [{ itemId: k, sequence: 0, at: 0 }]));
        await attendanceStore.upsert(attendance(k));
        await splHistoryStore.upsert(splRecord({ ...span(k), items: [] }));
      }
      const failing = stop(t, async () => {
        throw new Error("disk full");
      });
      await assert.rejects(() => mergeServiceRecords("m-src", "m-tgt"), (e: unknown) => (e as { failed?: string }).failed === leg);
      assert.ok(await serviceTimelineStore.get("m-src"), "the source left the page's list with records of it not merged");

      failing.mock.restore();
      await mergeServiceRecords("m-src", "m-tgt");
      for (const store of [splHistoryStore, attendanceStore, serviceTimelineStore]) assert.ok(!(await store.get("m-src")), "the source is still there");
      assert.deepEqual((await serviceTimelineStore.get("m-tgt"))!.items.map((i) => i.itemId).sort(), ["m-src", "m-tgt"]);
    });
  }

  it("a failure on the first leg says nothing had merged", async (t) => {
    recordConsole(t);
    await serviceTimelineStore.upsert(timeline("m-tgt", [{ itemId: "a", sequence: 0, at: 0 }]));
    await serviceTimelineStore.upsert(timeline("m-src", [{ itemId: "b", sequence: 0, at: 600_000 }]));
    t.mock.method(serviceTimelineStore, "upsert", async () => {
      throw new Error("disk full");
    });
    await assert.rejects(
      () => mergeServiceRecords("m-src", "m-tgt"),
      (err: unknown) => {
        const e = err as Error & { failed?: string; outcome?: { merged: string[] } };
        assert.equal(e.failed, "timeline");
        assert.deepEqual(e.outcome?.merged, []);
        assert.match(e.message, /nothing/i);
        return true;
      },
    );
  });
});

describe("two recordings with different primary readings", () => {
  // An item's maxSpl is its record's metricKey reading, and History reads it as
  // that metric where `metrics` lacks it. A source recorded under Peak merged
  // into a target under LAeq showed the source's Peak as LAeq.
  it("puts the source's runs in the target's reading, and keeps the source's own by name", async (t) => {
    const logged = recordConsole(t);
    const spl = (key: string, metricKey: string, items: SplItemHistory[]) => splRecord({ ...span(key), metricKey, items });
    await splHistoryStore.upsert(spl("m-tgt", "LAeq", [
      splItem({ itemId: "a", sequence: 0, metrics: { LAeq: { max: 85, avg: null, leq: 80, count: 6 } }, maxSpl: 85, leqSpl: 80, sampleCount: 6, startedAt: iso(0), endedAt: iso(300_000) }),
    ]));
    await splHistoryStore.upsert(spl("m-src", "Peak", [
      splItem({ itemId: "b", sequence: 0, metrics: { Peak: { max: 110, avg: null, leq: 99, count: 3 }, LAeq: { max: 88, avg: null, leq: 82, count: 3 } }, maxSpl: 110, leqSpl: 99, sampleCount: 3, startedAt: iso(600_000), endedAt: iso(900_000) }),
      splItem({ itemId: "c", sequence: 1, metrics: {}, maxSpl: 112, leqSpl: 100, sampleCount: 2, startedAt: iso(900_000), endedAt: iso(1_200_000) }),
    ]));
    await mergeServiceRecords("m-src", "m-tgt");
    const items = (await splHistoryStore.get("m-tgt"))!.items;
    assert.deepEqual(items.map((i) => [i.itemId, i.sequence, i.maxSpl, i.leqSpl, i.sampleCount]), [
      ["a", 0, 85, 80, 6],
      ["b", 1, 88, 82, 3],
      ["c", 2, null, null, 0],
    ]);
    assert.equal(items[2]!.metrics.Peak!.max, 112);
    const lines = logged.text("log", "warn");
    assert.ok(lines.some((l) => /\[history-edit\] merge m-src -> m-tgt: 1 item\(s\) from the source never read LAeq/.test(l)), lines.join("\n"));
  });
});

// A reader told of rows the merge held (the Baptisms lane's push) that throws
// once made the merge fail after the archive had moved. The merge is done by
// then: it completes, and its reply names the reader that was not told, for the
// History page to say a page may be out of date.
describe("a reader that cannot be told of rows the merge held", () => {
  it("does not fail the merge; the reply names it and the log says so", async (t) => {
    const logged = recordConsole(t);
    await serviceTimelineStore.upsert(timeline("m-tgt", [{ itemId: "a", sequence: 0, at: 0 }]));
    await serviceTimelineStore.upsert(timeline("m-src", [{ itemId: "b", sequence: 0, at: 600_000 }]));
    const { sampleArchive } = await import("./archive/sample-archive.js");
    const off = sampleArchive.onHeldRowsWritten(() => {
      throw new Error("a reader that fails on purpose");
    });
    t.after(off);
    // A row recorded for the target while the merge holds its folder.
    const real = sampleArchive.mergeInto.bind(sampleArchive);
    t.mock.method(sampleArchive, "mergeInto", (source: Parameters<typeof real>[0], target: Parameters<typeof real>[1]) => {
      sampleArchive.recordAttendance({ serviceKey: "m-tgt", serviceDate: "2026-09-20" }, { attendance: 1 });
      return real(source, target);
    });

    const outcome = await mergeServiceRecords("m-src", "m-tgt");

    assert.deepEqual(outcome.readersNotTold, ["2026-09-20_m-tgt (attendance)"], logged.text("log", "warn", "error").join("\n"));
    assert.deepEqual(outcome.merged, ["timeline"]);
    assert.ok(!(await serviceTimelineStore.get("m-src")), "the merge finished: the source is gone");
    const lines = logged.text("log", "warn", "error");
    assert.match(lines.join("\n"), /\[archive\] 2026-09-20_m-tgt: telling a reader that rows a hold kept back were written failed: a reader that fails on purpose/);
  });
});
