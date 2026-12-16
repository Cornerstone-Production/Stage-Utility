// What a History merge answers when it cannot do what was asked: a merge of a
// recording into itself, into one that is not there, or one whose writes fail
// part-way. Each must say so; none may answer success having done nothing, or
// fail without saying which records already merged.

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";

import type { ServiceTimeline } from "../types/stage.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-history-merge-outcome-", { home: true });

const { attendanceStore } = await import("./attendance-store.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { splHistoryStore } = await import("./spl-history-store.js");
const { mergeServiceRecords } = await import("./history-edit.js");

const T = Date.parse("2026-09-20T14:00:00.000Z");
const iso = (offsetMs: number) => new Date(T + offsetMs).toISOString();

const identity = (key: string) => ({
  serviceKey: key,
  serviceTypeId: "st1",
  serviceTypeName: null,
  planId: "p1",
  planTitle: "Sunday",
  seriesTitle: null,
  serviceDate: "2026-09-20",
  serviceTimeId: key,
  serviceTimeStartsAt: iso(0),
  startedAt: iso(0),
  endedAt: iso(60 * 60_000),
});

function timeline(key: string, items: { itemId: string; sequence: number; at: number }[]): ServiceTimeline {
  return {
    ...identity(key),
    items: items.map(({ itemId, sequence, at }) => ({
      itemId,
      title: itemId,
      sequence,
      plannedLengthSec: 300,
      startedAt: iso(at),
      endedAt: iso(at + 300_000),
      actualDurationSec: 300,
    })),
  } as unknown as ServiceTimeline;
}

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

  it("a target with no recording answers 404, and the source is untouched", async () => {
    await serviceTimelineStore.upsert(timeline("m-src", [{ itemId: "a", sequence: 0, at: 0 }]));
    await assert.rejects(() => mergeServiceRecords("m-src", "m-tgt"), status(404));
    assert.ok(await serviceTimelineStore.get("m-src"), "the source must still be there");
  });
});

describe("item time corrections a merge cannot keep", () => {
  it("a source correction on a run the target already has is logged, not dropped silently", async (t) => {
    const lines = captureConsole(t, "warn");
    await serviceTimelineStore.upsert(timeline("m-tgt", [{ itemId: "song", sequence: 0, at: 0 }]));
    const src = timeline("m-src", [{ itemId: "song", sequence: 0, at: 60_000 }]);
    src.itemTimeEdits = [
      { itemId: "song", sequence: 0, startedAt: iso(90_000), editedAt: iso(0) },
      // An edit whose run is not in its own record has nothing to follow either.
      { itemId: "ghost", sequence: 3, endedAt: iso(90_000), editedAt: iso(0) },
    ];
    await serviceTimelineStore.upsert(src);

    await mergeServiceRecords("m-src", "m-tgt");

    const said = lines.filter((l) => l.startsWith("[history] m-tgt: a merge left 2 item time correction"));
    assert.equal(said.length, 1, lines.join("\n"));
    assert.match(said[0], /song#0/);
    assert.match(said[0], /ghost#3/);
  });

  it("a merge that keeps every correction says nothing about them", async (t) => {
    const lines = captureConsole(t, "warn");
    await serviceTimelineStore.upsert(timeline("m-tgt", [{ itemId: "doors", sequence: 0, at: 0 }]));
    const src = timeline("m-src", [{ itemId: "song", sequence: 0, at: 600_000 }]);
    src.itemTimeEdits = [{ itemId: "song", sequence: 0, endedAt: iso(700_000), editedAt: iso(0) }];
    await serviceTimelineStore.upsert(src);

    await mergeServiceRecords("m-src", "m-tgt");

    assert.deepEqual(lines.filter((l) => l.includes("item time correction")), [], lines.join("\n"));
  });
});
