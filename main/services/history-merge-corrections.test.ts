// A History merge keeps an item time correction that only one of the two
// services has.
//
// Where both recordings ran the same item, the merge keeps the target's run and
// drops the source's. A correction the operator made on the source's run was
// dropped with it and named on a `[history]` line, and the source record was
// then deleted, so nothing could bring it back. These run the real merge, on
// real stores in a temporary data dir, the way the History page's Merge does.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { ServiceItemTimeEdit, ServiceTimeline, ServiceTimelineItem } from "../types/stage.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-history-merge-corrections-", { home: true });

const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { mergeServiceRecords } = await import("./history-edit.js");
const { overlaidTimeline } = await import("./history-item-times.js");

const T = Date.parse("2026-10-04T14:00:00.000Z");
const iso = (sec: number) => new Date(T + sec * 1000).toISOString();
const SRC = "mc-src";
const TGT = "mc-tgt";

function run(itemId: string, sequence: number, fromSec: number, toSec: number): ServiceTimelineItem {
  return {
    itemId, title: itemId, sequence, plannedLengthSec: 300,
    startedAt: iso(fromSec), endedAt: iso(toSec), actualDurationSec: toSec - fromSec,
  };
}

function timeline(key: string, items: ServiceTimelineItem[], edits?: ServiceItemTimeEdit[]): ServiceTimeline {
  return {
    serviceKey: key, serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "Sunday",
    seriesTitle: null, serviceDate: "2026-10-04", serviceTimeId: key, serviceTimeStartsAt: iso(0),
    startedAt: iso(0), endedAt: iso(3600), items,
    ...(edits ? { itemTimeEdits: edits } : {}),
  };
}

const edit = (itemId: string, sequence: number, over: Partial<ServiceItemTimeEdit>): ServiceItemTimeEdit => ({
  itemId, sequence, editedAt: iso(4000), ...over,
});

/** The `[history]` lines that say a correction was not applied. */
const notApplied = (lines: string[]) => lines.filter((l) => l.includes("item time correction(s) with no run to apply to"));

async function seed(target: ServiceTimeline, source: ServiceTimeline): Promise<void> {
  await serviceTimelineStore.upsert(target);
  await serviceTimelineStore.upsert(source);
}

beforeEach(async () => {
  await serviceTimelineStore.delete(SRC);
  await serviceTimelineStore.delete(TGT);
});

// The target recorded Welcome and the Song; the source, a fragment numbered
// from 0, recorded the Song again and the Outro. The Song is the run both have.
const target = (edits?: ServiceItemTimeEdit[]) => timeline(TGT, [run("welcome", 0, 0, 300), run("song", 1, 600, 900)], edits);
const source = (edits?: ServiceItemTimeEdit[]) => timeline(SRC, [run("song", 0, 605, 900), run("outro", 1, 1000, 1200)], edits);

describe("a History merge and the item time corrections on the two services", () => {
  it("(a) keeps the source's correction of a run the target has uncorrected", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    await seed(target(), source([edit("song", 0, { startedAt: iso(620) })]));

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(
      tl.itemTimeEdits,
      [{ itemId: "song", sequence: 1, startedAt: iso(620), editedAt: iso(4000) }],
      "the source's correction must land on the target's run of the Song",
    );
    const song = overlaidTimeline(tl).items.find((i) => i.itemId === "song")!;
    assert.equal(song.startedAt, iso(620), "the merged record reads the corrected start");
    assert.equal(song.editedFrom?.startedAt, iso(600), "over the target's own recorded start");
    assert.equal(await serviceTimelineStore.get(SRC), null, "the source record is gone");
    assert.deepEqual(notApplied(lines), [], lines.join("\n"));
  });

  it("(b) keeps the target's correction when the source has none", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    await seed(target([edit("song", 1, { endedAt: iso(850) })]), source());

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "song", sequence: 1, endedAt: iso(850), editedAt: iso(4000) }]);
    assert.deepEqual(notApplied(lines), [], lines.join("\n"));
  });

  it("(c) keeps one copy when both have the same correction, made at different moments", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    await seed(
      target([edit("song", 1, { startedAt: iso(620), editedAt: iso(4000) })]),
      source([edit("song", 0, { startedAt: iso(620), editedAt: iso(4100) })]),
    );

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "song", sequence: 1, startedAt: iso(620), editedAt: iso(4000) }]);
    assert.deepEqual(notApplied(lines), [], "the same correction is not one the merge failed to apply");
  });

  it("(d) keeps the target's when the two differ, and says the source's was not applied", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    await seed(target([edit("song", 1, { startedAt: iso(620) })]), source([edit("song", 0, { startedAt: iso(640) })]));

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "song", sequence: 1, startedAt: iso(620), editedAt: iso(4000) }]);
    assert.deepEqual(
      notApplied(lines),
      [`[history] ${TGT}: a merge left 1 item time correction(s) with no run to apply to (song#0) — dropped.`],
      lines.join("\n"),
    );
  });

  it("(e) reports a correction whose run is in neither record", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    await seed(target(), source([edit("ghost", 4, { endedAt: iso(700) })]));

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.equal(tl.itemTimeEdits, undefined);
    assert.deepEqual(
      notApplied(lines),
      [`[history] ${TGT}: a merge left 1 item time correction(s) with no run to apply to (ghost#4) — dropped.`],
      lines.join("\n"),
    );
  });

  it("(f) carries the later of two corrections of one run on the source, and reports neither", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    await seed(
      target(),
      source([edit("song", 0, { startedAt: iso(610), editedAt: iso(4000) }), edit("song", 0, { startedAt: iso(630), editedAt: iso(4200) })]),
    );

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(
      tl.itemTimeEdits,
      [{ itemId: "song", sequence: 1, startedAt: iso(630), editedAt: iso(4200) }],
      "the later correction supersedes the earlier one, which is not carried",
    );
    assert.deepEqual(notApplied(lines), [], "a superseded correction is not a dropped one");
  });

  it("(g) carries a correction of the second run of an item that ran twice onto the target's second run", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    await seed(
      timeline(TGT, [run("song", 0, 600, 900), run("welcome", 1, 900, 1200), run("song", 2, 1200, 1500)]),
      // Numbered from 3: the fragment's sequences are not its run indexes.
      timeline(SRC, [run("song", 3, 601, 900), run("song", 4, 1205, 1500)], [edit("song", 4, { endedAt: iso(1400) })]),
    );

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "song", sequence: 2, endedAt: iso(1400), editedAt: iso(4000) }]);
    const songs = overlaidTimeline(tl).items.filter((i) => i.itemId === "song");
    assert.equal(songs[0]!.editedFrom, undefined, "the first run is untouched");
    assert.equal(songs[1]!.endedAt, iso(1400), "the second run reads the corrected end");
    assert.deepEqual(notApplied(lines), [], lines.join("\n"));
  });

  it("carries a correction of a source run the target never had along with that run", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    await seed(target(), source([edit("outro", 1, { endedAt: iso(1150) })]));

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "outro", sequence: 2, endedAt: iso(1150), editedAt: iso(4000) }]);
    assert.deepEqual(notApplied(lines), [], lines.join("\n"));
  });

  it("carries a start-only correction even where it falls after the target run's own end", async () => {
    // Made against the source's run, it lands on the target's recorded stamps.
    // Kept rather than dropped: the source record is deleted after the merge,
    // and Reset on the row puts the target's recording back.
    await seed(target(), source([edit("song", 0, { startedAt: iso(950) })]));

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "song", sequence: 1, startedAt: iso(950), editedAt: iso(4000) }]);
  });
});

describe("(h) a History merge that fails part-way over the corrections", () => {
  it("writes the correction with the target's record or not at all", async (t) => {
    await seed(target(), source([edit("song", 0, { startedAt: iso(620) })]));
    const before = await serviceTimelineStore.get(TGT);
    const save = t.mock.method(serviceTimelineStore, "upsert", async () => {
      throw new Error("disk full");
    });

    await assert.rejects(() => mergeServiceRecords(SRC, TGT), /timeline/);
    save.mock.restore();

    assert.deepEqual(await serviceTimelineStore.get(TGT), before, "the target is as it was");
    assert.deepEqual(
      (await serviceTimelineStore.get(SRC))!.itemTimeEdits,
      [{ itemId: "song", sequence: 0, startedAt: iso(620), editedAt: iso(4000) }],
      "the source still holds its correction",
    );
  });

  it("finished by pressing Merge again after the source's delete failed, holds one copy and reports nothing", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    await seed(target(), source([edit("song", 0, { startedAt: iso(620) })]));
    const remove = t.mock.method(serviceTimelineStore, "delete", async () => {
      throw new Error("disk full");
    });

    await assert.rejects(() => mergeServiceRecords(SRC, TGT), /timeline/);
    remove.mock.restore();
    assert.notEqual(await serviceTimelineStore.get(SRC), null, "precondition: the source is still there");

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "song", sequence: 1, startedAt: iso(620), editedAt: iso(4000) }]);
    assert.equal(await serviceTimelineStore.get(SRC), null);
    assert.deepEqual(notApplied(lines), [], lines.join("\n"));
  });
});

// The operator's include/exclude ("counted") is the other thing an operator
// sets on a recorded item, and it rode on the run the same way: where both
// recordings ran the item, the source's run was dropped and its override with
// it. It is a statement about the plan item (setItemCounted sets every run, and
// a rebuild carries it onto every run), so it is kept on every run of the item.
// The recorder's own `counted: false` observes one run on one machine and is
// never carried onto another's.
describe("a History merge and the operator's counted override", () => {
  const counted = (tl: ServiceTimeline, itemId: string) =>
    tl.items.filter((i) => i.itemId === itemId).map((i) => [i.counted, i.countedByOperator]);

  it("keeps the source's override of an item both recorded, on every run of it", async () => {
    await seed(
      timeline(TGT, [run("welcome", 0, 0, 300), run("song", 1, 600, 900)]),
      timeline(SRC, [
        { ...run("song", 0, 605, 900), counted: false, countedByOperator: true },
        { ...run("song", 1, 1205, 1500), counted: false, countedByOperator: true },
      ]),
    );

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(counted(tl, "song"), [[false, true], [false, true]], "the operator excluded the Song, every run of it");
    assert.deepEqual(counted(tl, "welcome"), [[undefined, undefined]], "an item the override does not name is untouched");
  });

  it("keeps the target's override on a run of the item the source adds", async () => {
    await seed(
      timeline(TGT, [{ ...run("song", 0, 600, 900), counted: false, countedByOperator: true }]),
      timeline(SRC, [run("song", 0, 605, 900), run("song", 1, 1205, 1500)]),
    );

    await mergeServiceRecords(SRC, TGT);

    assert.deepEqual(counted((await serviceTimelineStore.get(TGT))!, "song"), [[false, true], [false, true]]);
  });

  it("leaves each run's own override where the two set different ones", async () => {
    // Which one the item should follow is not the merge's to decide: each run
    // keeps what its own service said, as before.
    await seed(
      timeline(TGT, [{ ...run("song", 0, 600, 900), counted: true, countedByOperator: true }]),
      timeline(SRC, [
        { ...run("song", 0, 605, 900), counted: false, countedByOperator: true },
        { ...run("song", 1, 1205, 1500), counted: false, countedByOperator: true },
      ]),
    );

    await mergeServiceRecords(SRC, TGT);

    assert.deepEqual(counted((await serviceTimelineStore.get(TGT))!, "song"), [[true, true], [false, true]]);
  });

  it("keeps the target's own override where both set one", async () => {
    await seed(
      timeline(TGT, [{ ...run("song", 0, 600, 900), counted: true, countedByOperator: true }]),
      timeline(SRC, [{ ...run("song", 0, 605, 900), counted: false, countedByOperator: true }]),
    );

    await mergeServiceRecords(SRC, TGT);

    assert.deepEqual(counted((await serviceTimelineStore.get(TGT))!, "song"), [[true, true]]);
  });

  it("does not carry the recorder's own counted: false onto the target's run", async () => {
    await seed(
      timeline(TGT, [run("song", 0, 600, 900)]),
      timeline(SRC, [{ ...run("song", 0, 605, 900), counted: false }]),
    );

    await mergeServiceRecords(SRC, TGT);

    assert.deepEqual(counted((await serviceTimelineStore.get(TGT))!, "song"), [[undefined, undefined]]);
  });
});
