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
import { recordConsole } from "./fixtures/console-record.js";
import { attendanceRecord, timelineItem, timelineRecord } from "./fixtures/history-records.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-history-merge-corrections-", { home: true });

const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { attendanceStore } = await import("./attendance-store.js");
const { correctionFits, correctionInWindow } = await import("./archive/merge-records.js");
const { mergeServiceRecords } = await import("./history-edit.js");
const { overlaidTimeline } = await import("./history-item-times.js");
const { clockOf, setAppTimeZone } = await import("./app-timezone.js");

const T = Date.parse("2026-10-04T14:00:00.000Z");
const iso = (sec: number) => new Date(T + sec * 1000).toISOString();
const SRC = "mc-src";
const TGT = "mc-tgt";

// `preService` is left unset, as on a record older than the field: whether a run counts
// is then worked out from the scheduled start, which two of these are about.
const run = (itemId: string, sequence: number, fromSec: number, toSec: number) =>
  timelineItem({ itemId, title: itemId, sequence, startedAt: iso(fromSec), endedAt: iso(toSec), actualDurationSec: toSec - fromSec, preService: undefined });

const timeline = (key: string, items: ServiceTimelineItem[], edits?: ServiceItemTimeEdit[]) =>
  // The date is the one T is on: a log line leaves the day out of a time on that day.
  timelineRecord({ serviceKey: key, serviceDate: "2026-10-04", startedAt: iso(0), endedAt: iso(3600), items, ...(edits ? { itemTimeEdits: edits } : {}) });

/** A time as a log line shows it: the app zone's clock. */
const clock = (sec: number) => clockOf(T + sec * 1000);

const edit = (itemId: string, sequence: number, over: Partial<ServiceItemTimeEdit>): ServiceItemTimeEdit => ({
  itemId, sequence, editedAt: iso(4000), ...over,
});

/** The `[history]` lines that say a correction was not applied. */
const notApplied = (lines: string[]) => lines.filter((l) => l.startsWith("[history]") && l.includes("item time correction(s)"));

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
    const wrote = recordConsole(t);
    await seed(target(), source([edit("song", 0, { startedAt: iso(620) })]));

    const outcome = await mergeServiceRecords(SRC, TGT);
    assert.deepEqual(outcome.itemTimeEditsDropped, [], "nothing to report");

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
    const lines = wrote.text("log", "warn");
    assert.deepEqual(notApplied(lines), [], lines.join("\n"));
  });

  it("(b) keeps the target's correction when the source has none", async (t) => {
    const wrote = recordConsole(t);
    await seed(target([edit("song", 1, { endedAt: iso(850) })]), source());

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "song", sequence: 1, endedAt: iso(850), editedAt: iso(4000) }]);
    const lines = wrote.text("log", "warn");
    assert.deepEqual(notApplied(lines), [], lines.join("\n"));
  });

  it("(c) keeps one copy when both have the same correction, made at different moments", async (t) => {
    const wrote = recordConsole(t);
    await seed(
      target([edit("song", 1, { startedAt: iso(620), editedAt: iso(4000) })]),
      source([edit("song", 0, { startedAt: iso(620), editedAt: iso(4100) })]),
    );

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "song", sequence: 1, startedAt: iso(620), editedAt: iso(4000) }]);
    const lines = wrote.text("log", "warn");
    assert.deepEqual(notApplied(lines), [], "the same correction is not one the merge failed to apply");
  });

  it("(d) keeps the target's when the two differ, and says the source's was not applied", async (t) => {
    const wrote = recordConsole(t);
    await seed(target([edit("song", 1, { startedAt: iso(620) })]), source([edit("song", 0, { startedAt: iso(640) })]));

    const outcome = await mergeServiceRecords(SRC, TGT);
    assert.deepEqual(
      outcome.itemTimeEditsDropped,
      [{ serviceKey: TGT, runs: ["song#0"], corrections: [{ run: "song#0", item: "song", startedAt: iso(640) }] }],
      "the reply names it with its item and the times it set, so it can be put back",
    );

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "song", sequence: 1, startedAt: iso(620), editedAt: iso(4000) }]);
    const lines = wrote.text("log", "warn");
    assert.deepEqual(
      notApplied(lines),
      [`[history] merge of ${SRC} into ${TGT}: 1 item time correction(s) were not applied ("song" song#0: start ${clock(640)}): the run was gone after the merge, the correction did not fit the run it would land on, or the target has its own correction for it.`],
      lines.join("\n"),
    );
  });

  it("(e) reports a correction whose run is in neither record", async (t) => {
    const wrote = recordConsole(t);
    await seed(target(), source([edit("ghost", 4, { endedAt: iso(700) })]));

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.equal(tl.itemTimeEdits, undefined);
    const lines = wrote.text("log", "warn");
    assert.deepEqual(
      notApplied(lines),
      [`[history] merge of ${SRC} into ${TGT}: 1 item time correction(s) were not applied ("ghost" ghost#4: end ${clock(700)}): the run was gone after the merge, the correction did not fit the run it would land on, or the target has its own correction for it.`],
      lines.join("\n"),
    );
  });

  it("(f) carries the later of two corrections of one run on the source, and reports neither", async (t) => {
    const wrote = recordConsole(t);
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
    const lines = wrote.text("log", "warn");
    assert.deepEqual(notApplied(lines), [], "a superseded correction is not a dropped one");
  });

  it("(g) carries a correction of the second run of an item that ran twice onto the target's second run", async (t) => {
    const wrote = recordConsole(t);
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
    const lines = wrote.text("log", "warn");
    assert.deepEqual(notApplied(lines), [], lines.join("\n"));
  });

  it("carries a correction of a source run the target never had along with that run", async (t) => {
    const wrote = recordConsole(t);
    await seed(target(), source([edit("outro", 1, { endedAt: iso(1150) })]));

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(tl.itemTimeEdits, [{ itemId: "outro", sequence: 2, endedAt: iso(1150), editedAt: iso(4000) }]);
    const lines = wrote.text("log", "warn");
    assert.deepEqual(notApplied(lines), [], lines.join("\n"));
  });

  it("does not carry a correction made on the source's reprise onto the target's first run of the item", async (t) => {
    // The target recorded the Song and, after the talk, its reprise; the source
    // (the tail of a mis-split service) recorded only the reprise and corrected
    // its end. Its nth run is the reprise, the target's nth is the FIRST Song:
    // carried there, the first Song would read 10:00 to 47:30 and run over the
    // talk and the reprise.
    const wrote = recordConsole(t);
    await seed(
      timeline(TGT, [run("song", 0, 600, 900), run("talk", 1, 900, 2000), run("song", 2, 2000, 2300)]),
      timeline(SRC, [run("song", 0, 2005, 2300), run("outro", 1, 2300, 2500)], [edit("song", 0, { endedAt: iso(2250) })]),
    );

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.equal(tl.itemTimeEdits, undefined, "the correction belongs to a run that is not the same moment as the one it would land on");
    const first = overlaidTimeline(tl).items[0]!;
    assert.deepEqual([first.startedAt, first.endedAt], [iso(600), iso(900)], "the first Song keeps its own times");
    const lines = wrote.text("log", "warn");
    assert.equal(notApplied(lines).length, 1, lines.join("\n"));
    assert.match(notApplied(lines)[0]!, /song#0/);
  });

  it("does not carry a correction that would leave the target's run ending before it starts", async (t) => {
    // Valid on the source's run (605 to 1000), a start at 950 is after the
    // target's run of it ends (900). The edit route refuses that span; a merge
    // must not write it by the back door.
    const wrote = recordConsole(t);
    await seed(
      timeline(TGT, [run("welcome", 0, 0, 300), run("song", 1, 600, 900), run("talk", 2, 900, 1500)]),
      timeline(SRC, [run("song", 0, 605, 1000)], [edit("song", 0, { startedAt: iso(950) })]),
    );

    await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.equal(tl.itemTimeEdits, undefined);
    const song = overlaidTimeline(tl).items.find((i) => i.itemId === "song")!;
    assert.deepEqual([song.startedAt, song.endedAt, song.actualDurationSec], [iso(600), iso(900), 300]);
    const lines = wrote.text("log", "warn");
    assert.equal(notApplied(lines).length, 1, lines.join("\n"));
    assert.match(notApplied(lines)[0]!, /song#0/);
  });
});

describe("a History merge never writes a correction the edit route would refuse", () => {
  it("does not carry a correction that falls outside the merged record's window", async (t) => {
    // The source began ten minutes before the target; the merged record keeps
    // the target's start, so a start the source's operator set inside the
    // source's own window is outside the merged one. Editing Started to it on
    // the merged record is refused, so the merge must not write it either.
    const wrote = recordConsole(t);
    await seed(
      timeline(TGT, [run("a", 0, 60, 600)]),
      { ...timeline(SRC, [run("a", 0, 60, 600)], [edit("a", 0, { startedAt: iso(-300) })]), startedAt: iso(-600) },
    );

    const outcome = await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.equal(tl.itemTimeEdits, undefined, "a start before the merged record begins is not carried");
    assert.deepEqual(outcome.itemTimeEditsDropped, [{ serviceKey: TGT, runs: ["a#0"], corrections: [{ run: "a#0", item: "a", startedAt: iso(-300) }] }]);
    const lines = wrote.text("log", "warn");
    assert.equal(notApplied(lines).length, 1, lines.join("\n"));
  });

  it("does not carry a correction of a run left open in a closed record onto a later run of the item", async (t) => {
    // The source closed at 20:00 with the item still open from 01:00: it ran at
    // most until the record closed, not for ever. The target caught only the
    // reprise at 40:00, which is not the same moment.
    const wrote = recordConsole(t);
    const open = { ...run("a", 0, 60, 0), endedAt: null, actualDurationSec: null };
    await seed(
      timeline(TGT, [run("a", 0, 2400, 2700)]),
      { ...timeline(SRC, [open], [edit("a", 0, { startedAt: iso(120) })]), endedAt: iso(1200) },
    );

    const outcome = await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.equal(tl.itemTimeEdits, undefined, "the reprise keeps its own times");
    assert.deepEqual(outcome.itemTimeEditsDropped, [{ serviceKey: TGT, runs: ["a#0"], corrections: [{ run: "a#0", item: "a", startedAt: iso(120) }] }]);
    const lines = wrote.text("log", "warn");
    assert.equal(notApplied(lines).length, 1, lines.join("\n"));
  });

  it("does not carry a correction on a run only the source has when it falls outside the merged window", async (t) => {
    // The source began ten minutes earlier. Its run of b the target never had
    // comes across, but a start the source set before the merged record begins
    // is one the edit route refuses on it.
    const wrote = recordConsole(t);
    await seed(
      timeline(TGT, [run("a", 0, 60, 600)]),
      { ...timeline(SRC, [run("b", 0, 720, 1200)], [edit("b", 0, { startedAt: iso(-300) })]), startedAt: iso(-600) },
    );

    const outcome = await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.equal(tl.itemTimeEdits, undefined, "a start before the merged record begins is not written");
    assert.equal(tl.items.length, 2, "the run itself still comes across");
    assert.deepEqual(outcome.itemTimeEditsDropped, [{ serviceKey: TGT, runs: ["b#0"], corrections: [{ run: "b#0", item: "b", startedAt: iso(-300) }] }]);
    const lines = wrote.text("log", "warn");
    assert.equal(notApplied(lines).length, 1, lines.join("\n"));
  });

  it("removes the target's own correction that no longer fits once the merge closes its record, and says so as this service's", async (t) => {
    // The target was left open (not live); the source closed at 30:00. The
    // merged record ends at 30:00, so the target's own end at 45:00 is past it.
    const wrote = recordConsole(t);
    await seed(
      { ...timeline(TGT, [run("a", 0, 60, 600)], [edit("a", 0, { endedAt: iso(2700) })]), endedAt: null },
      { ...timeline(SRC, [run("c", 0, 1000, 1200)]), endedAt: iso(1800) },
    );

    const outcome = await mergeServiceRecords(SRC, TGT);

    const tl = (await serviceTimelineStore.get(TGT))!;
    assert.equal(tl.endedAt, iso(1800), "precondition: the merge closed the record at the source's end");
    assert.equal(tl.itemTimeEdits, undefined, "a correction past the merged record's end is not written");
    assert.deepEqual(outcome.ownItemTimeEditsDropped, [{ serviceKey: TGT, runs: ["a#0"], corrections: [{ run: "a#0", item: "a", endedAt: iso(2700) }] }]);
    assert.deepEqual(outcome.itemTimeEditsDropped, [], "it is not the source's");
    const lines = wrote.text("log", "warn");
    assert.deepEqual(
      lines.filter((l) => l.includes("of this service's own")),
      [`[history] merge of ${SRC} into ${TGT}: 1 of this service's own item time correction(s) no longer fit the merged record and were removed ("a" a#0: end ${clock(2700)}); re-enter them in Edit times if they still apply.`],
      lines.join("\n"),
    );
  });

  it("does not name the target's own correction with no run as one from the source", async (t) => {
    // As before this branch: the target's correction that names no run is left
    // out of the merged record and logged, but the reply (and the toast it
    // drives) is about the source's corrections only.
    const wrote = recordConsole(t);
    await seed(target([edit("ghost", 7, { endedAt: iso(700) })]), source());

    const outcome = await mergeServiceRecords(SRC, TGT);

    assert.deepEqual(outcome.itemTimeEditsDropped, [], "it did not come from the source");
    assert.equal((await serviceTimelineStore.get(TGT))!.itemTimeEdits, undefined);
    assert.deepEqual(outcome.ownItemTimeEditsDropped, [{ serviceKey: TGT, runs: ["ghost#7"], corrections: [{ run: "ghost#7", item: "ghost", endedAt: iso(700) }] }]);
    const lines = wrote.text("log", "warn");
    assert.deepEqual(
      lines.filter((l) => l.includes("ghost#7")),
      [`[history] merge of ${SRC} into ${TGT}: 1 of this service's own item time correction(s) no longer fit the merged record and were removed ("ghost" ghost#7: end ${clock(700)}); re-enter them in Edit times if they still apply.`],
    );
  });
});

describe("a merge that removes many corrections", () => {
  // Real Planning Center ids are long numbers, titles are real song names, and
  // the line shows times on the app zone's clock: the shape that once cut the
  // line at its fourth correction.
  const TITLES = ["Great Are You Lord", "Build My Life", "Goodness of God", "Way Maker", "Holy Forever", "Gratitude", "Firm Foundation", "King of Kings"];
  async function mergeRemoving(n: number, title: (i: number) => string = (i) => TITLES[i]!) {
    setAppTimeZone("America/Chicago");
    const runs = Array.from({ length: n }, (_, i) => ({ ...run(`91234567${i}`, i, 700 + i * 60, 740 + i * 60), title: title(i) }));
    await seed(
      timeline(TGT, [run("a", 0, 60, 600)]),
      // Each starts before the merged record does and ends inside it: none can be written.
      { ...timeline(SRC, runs, runs.map((r, i) => edit(r.itemId, i, { startedAt: iso(-300 + i), endedAt: iso(730 + i * 60) }))), startedAt: iso(-600) },
    );
    return mergeServiceRecords(SRC, TGT);
  }
  const entry = (i: number, title = TITLES[i]!) => `"${title}" 91234567${i}#${i}: start ${clock(-300 + i)}, end ${clock(730 + i * 60)}`;

  it("names all five when five are removed, and counts none", async (t) => {
    const wrote = recordConsole(t);
    await mergeRemoving(5);
    const lines = wrote.text("log", "warn");
    const said = notApplied(lines);
    assert.equal(said.length, 1, lines.join("\n"));
    assert.ok(said[0]!.includes(`(${[0, 1, 2, 3, 4].map((i) => entry(i)).join("; ")}): `), said[0]);
  });

  it("names five and counts one more when six are removed", async (t) => {
    const wrote = recordConsole(t);
    await mergeRemoving(6);
    const lines = wrote.text("log", "warn");
    const said = notApplied(lines)[0]!;
    assert.ok(said.includes(`(${[0, 1, 2, 3, 4].map((i) => entry(i)).join("; ")}; and 1 more): `), said);
  });

  it("names five and counts three more when eight are removed; the reply carries all eight", async (t) => {
    const wrote = recordConsole(t);
    const outcome = await mergeRemoving(8);
    assert.equal(outcome.itemTimeEditsDropped[0]!.corrections.length, 8, "every one is in the reply");
    const lines = wrote.text("log", "warn");
    const said = notApplied(lines)[0]!;
    assert.ok(said.includes(`(${[0, 1, 2, 3, 4].map((i) => entry(i)).join("; ")}; and 3 more): `), said);
    assert.ok(!said.includes("912345675#5"), "the sixth is counted, not named");
  });

  it("a 10,000-character title is cut to 60, and the run and both times still show", async (t) => {
    const wrote = recordConsole(t);
    await mergeRemoving(1, () => "x".repeat(10_000));
    const lines = wrote.text("log", "warn");
    const said = notApplied(lines)[0]!;
    assert.ok(said.includes(`("${"x".repeat(60)}…" 912345670#0: start ${clock(-300)}, end ${clock(730)}): `), said);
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
    const wrote = recordConsole(t);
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
    const lines = wrote.text("log", "warn");
    assert.deepEqual(notApplied(lines), [], lines.join("\n"));
  });
});

// Until the merge dialog can ask, a History merge keeps "counted" exactly as it
// always has (the target's run wins), and says on the log which items' setting
// on the source the merged record does not hold.
describe("a History merge and the counted setting it does not keep", () => {
  const countedLines = (lines: string[]) => lines.filter((l) => l.includes("counted setting"));

  it("names an item left out of the timers on the source only", async (t) => {
    const wrote = recordConsole(t);
    await seed(
      timeline(TGT, [run("welcome", 0, 0, 300), { ...run("song", 1, 600, 900), title: "Opening Song" }]),
      timeline(SRC, [{ ...run("song", 0, 605, 900), title: "Opening Song", counted: false, countedByOperator: true }]),
    );

    await mergeServiceRecords(SRC, TGT);

    assert.equal((await serviceTimelineStore.get(TGT))!.items[1]!.counted, undefined, "counted is merged as it always was");
    const lines = wrote.text("log", "warn");
    assert.deepEqual(countedLines(lines), [
      `[history] merge of ${SRC} into ${TGT}: the merged record does not keep the source's counted setting for Opening Song; set it again in Edit times if it should apply.`,
    ]);
  });

  it("says nothing when the source counted an item the target left at its default (counted)", async (t) => {
    const wrote = recordConsole(t);
    await seed(
      timeline(TGT, [run("song", 0, 600, 900)]),
      timeline(SRC, [{ ...run("song", 0, 605, 900), counted: true, countedByOperator: true }]),
    );

    await mergeServiceRecords(SRC, TGT);

    const lines = wrote.text("log", "warn");
    assert.deepEqual(countedLines(lines), []);
  });

  it("names a pre-service item the source counted and the target left unset (unset leaves it out)", async (t) => {
    const wrote = recordConsole(t);
    await seed(
      timeline(TGT, [{ ...run("doors", 0, 0, 300), title: "Doors", preService: true }]),
      timeline(SRC, [{ ...run("doors", 0, 5, 300), title: "Doors", preService: true, counted: true, countedByOperator: true }]),
    );

    await mergeServiceRecords(SRC, TGT);

    const lines = wrote.text("log", "warn");
    assert.equal(countedLines(lines).length, 1, lines.join("\n"));
    assert.ok(countedLines(lines)[0]!.includes("for Doors;"), countedLines(lines)[0]);
  });

  it("names a BUFFER item the source counted and the target left unset", async (t) => {
    const wrote = recordConsole(t);
    await seed(
      timeline(TGT, [run("a", 0, 0, 300), { ...run("buf", 1, 3000, 3500), title: "Stream BUFFER" }]),
      timeline(SRC, [{ ...run("buf", 0, 3005, 3500), title: "Stream BUFFER", counted: true, countedByOperator: true }]),
    );

    await mergeServiceRecords(SRC, TGT);

    const lines = wrote.text("log", "warn");
    assert.equal(countedLines(lines).length, 1, lines.join("\n"));
    assert.ok(countedLines(lines)[0]!.includes("for Stream BUFFER;"), countedLines(lines)[0]);
  });

  it("says nothing when the two agree", async (t) => {
    const wrote = recordConsole(t);
    await seed(
      timeline(TGT, [{ ...run("song", 0, 600, 900), counted: false, countedByOperator: true }]),
      timeline(SRC, [{ ...run("song", 0, 605, 900), counted: false, countedByOperator: true }]),
    );

    await mergeServiceRecords(SRC, TGT);

    const lines = wrote.text("log", "warn");
    assert.deepEqual(countedLines(lines), []);
  });
});

// The one way a History merge writes corrections without the final check: a
// source that only the source has a timeline for is MOVED, not merged
// (adoptIdentity copies the target's identity onto it). Its window and runs are
// its own, unchanged, so the corrections it held were valid for it and still are.
describe("a History merge that moves a source-only timeline", () => {
  it("keeps the source's corrections as they were, each one the edit route takes on the moved record", async () => {
    await attendanceStore.delete(TGT);
    await attendanceStore.upsert(attendanceRecord({ serviceKey: TGT }));
    const edits = [edit("song", 0, { startedAt: iso(620) }), edit("outro", 1, { endedAt: iso(1150) })];
    await serviceTimelineStore.upsert(source(edits));

    const outcome = await mergeServiceRecords(SRC, TGT);

    assert.ok(outcome.moved.includes("timeline"), "precondition: the timeline was moved, not merged");
    const moved = (await serviceTimelineStore.get(TGT))!;
    assert.deepEqual(moved.itemTimeEdits, edits, "the corrections are the source's, unchanged");
    assert.deepEqual([moved.startedAt, moved.endedAt], [source().startedAt, source().endedAt], "its window is its own");
    for (const e of moved.itemTimeEdits!) {
      const r = moved.items.find((i) => i.itemId === e.itemId && i.sequence === e.sequence)!;
      assert.ok(correctionFits(r, e) && correctionInWindow(moved, r, e), JSON.stringify(e));
    }
    await attendanceStore.delete(TGT);
  });
});
