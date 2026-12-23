// An archive import reports an item time correction as dropped only when it
// should have applied and did not. A correction the import kept, because it is
// the same one this box already carries (re-importing this box's own archive),
// is not dropped, and neither is one a later correction for the same run
// superseded. The merge's own cases live in merge-records.test.ts.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { captureConsole } from "../fixtures/capture-console.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-item-time-dropped-");

const { buildArchive, importArchive } = await import("./archive-bundle.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");

const DATE = "2026-11-08";
const at = (hm: string) => `${DATE}T${hm}:00.000Z`;

type Edit = { itemId: string; sequence: number; endedAt: string; editedAt: string };
const edit = (itemId: string, sequence: number, end: string, editedAt = "e"): Edit => ({ itemId, sequence, endedAt: at(end), editedAt });

function timeline(key: string, itemTimeEdits: Edit[], planTitle = "Plan", itemId = "song") {
  return {
    serviceKey: key,
    serviceTypeId: "st1",
    planId: "p1",
    planTitle,
    seriesTitle: null,
    serviceDate: DATE,
    serviceTimeId: key.split(":")[2]!,
    serviceTimeStartsAt: null,
    startedAt: at("09:00"),
    endedAt: at("10:00"),
    items: [{ itemId, sequence: 0, title: "Song", startedAt: at("09:10"), endedAt: at("09:30") }],
    itemTimeEdits,
  };
}

/** The archive carries `theirs`; this box then holds `mine`, a different record of the same service. */
async function importOver(key: string, theirs: Edit[], mine: Edit[], itemId = "song") {
  await serviceTimelineStore.upsert(timeline(key, theirs, "Plan", itemId) as never);
  const zip = await buildArchive();
  await serviceTimelineStore.upsert(timeline(key, mine, "Edited here", itemId) as never);
  return zip;
}

const droppedLines = (lines: string[]) => lines.filter((l) => l.includes("item time correction(s)"));

test("re-importing this box's own archive keeps the correction and reports nothing dropped", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:own";
  const zip = await importOver(key, [edit("song", 0, "09:25")], [edit("song", 0, "09:25")]);
  const res = await importArchive(zip, { mode: "merge" });
  assert.deepEqual(res.merged, [key], "precondition: the import merged this service");
  const kept = (await serviceTimelineStore.get(key))!.itemTimeEdits;
  assert.deepEqual(kept?.map((e) => e.endedAt), [at("09:25")], "the correction is kept");
  assert.deepEqual(res.itemTimeEditsDropped, []);
  assert.deepEqual(droppedLines(lines), []);
});

test("a correction that lost to this box's different one for the run is reported once, with its count and label", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:differ";
  // A newline in an id from the archive must not break the log line in two.
  const id = "so\nng";
  const zip = await importOver(key, [edit(id, 0, "09:25", "theirs")], [edit(id, 0, "09:20", "mine")], id);
  const res = await importArchive(zip, { mode: "merge" });
  assert.deepEqual(res.itemTimeEditsDropped, [{ serviceKey: key, runs: [`${id}#0`] }]);
  const logged = droppedLines(lines);
  assert.equal(logged.length, 1, lines.join("\n"));
  assert.ok(
    logged[0]!.includes("1 item time correction(s) were not applied (so\\nng#0): the run was gone after the merge, the correction did not fit the run it would land on, or this machine has its own correction for it."),
    logged[0],
  );
  assert.ok(!logged[0]!.includes("\n"), "the label from the archive is scrubbed");
  assert.deepEqual((await serviceTimelineStore.get(key))!.itemTimeEdits?.map((e) => e.endedAt), [at("09:20")], "local wins");
});

test("a correction whose run exists on neither side is reported dropped", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:norun";
  const zip = await importOver(key, [edit("song", 7, "09:25")], [edit("song", 0, "09:25")]);
  const res = await importArchive(zip, { mode: "merge" });
  assert.deepEqual(res.itemTimeEditsDropped, [{ serviceKey: key, runs: ["song#7"] }]);
  assert.equal(droppedLines(lines).length, 1, lines.join("\n"));
  assert.ok(droppedLines(lines)[0]!.includes("(song#7)"), lines.join("\n"));
});

// ── A correction only the archive has ──

type Run = { itemId: string; sequence: number; title: string; startedAt: string; endedAt: string };
const run = (itemId: string, sequence: number, from: string, to: string): Run => ({ itemId, sequence, title: itemId, startedAt: at(from), endedAt: at(to) });
type AnyEdit = { itemId: string; sequence: number; startedAt?: string; endedAt?: string; editedAt: string };

async function importRuns(key: string, theirs: { items: Run[]; edits: AnyEdit[] }, mine: { items: Run[]; edits: AnyEdit[] }) {
  await serviceTimelineStore.upsert({ ...timeline(key, [], "Plan"), items: theirs.items, itemTimeEdits: theirs.edits } as never);
  const zip = await buildArchive();
  await serviceTimelineStore.upsert({ ...timeline(key, [], "Edited here"), items: mine.items, itemTimeEdits: mine.edits } as never);
  return importArchive(zip, { mode: "merge" });
}

test("a correction only the archive has, of a run this box recorded at the same moment, is kept and not reported", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:onesided";
  const res = await importRuns(
    key,
    { items: [run("song", 0, "09:10", "09:30")], edits: [{ itemId: "song", sequence: 0, endedAt: at("09:25"), editedAt: "theirs" }] },
    { items: [run("song", 0, "09:10", "09:30")], edits: [] },
  );
  assert.deepEqual(res.merged, [key], "precondition: the import merged this service");
  assert.deepEqual((await serviceTimelineStore.get(key))!.itemTimeEdits?.map((e) => e.endedAt), [at("09:25")]);
  assert.deepEqual(res.itemTimeEditsDropped, []);
  assert.deepEqual(droppedLines(lines), []);
});

test("the same correction made on two machines at different moments is one copy, and nothing is reported", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:twice";
  const res = await importRuns(
    key,
    { items: [run("song", 0, "09:10", "09:30")], edits: [{ itemId: "song", sequence: 0, endedAt: at("09:25"), editedAt: "2026-11-09T10:00:00.000Z" }] },
    { items: [run("song", 0, "09:10", "09:30")], edits: [{ itemId: "song", sequence: 0, endedAt: at("09:25"), editedAt: "2026-11-08T12:00:00.000Z" }] },
  );
  assert.deepEqual((await serviceTimelineStore.get(key))!.itemTimeEdits, [{ itemId: "song", sequence: 0, endedAt: at("09:25"), editedAt: "2026-11-08T12:00:00.000Z" }]);
  assert.deepEqual(res.itemTimeEditsDropped, []);
  assert.deepEqual(droppedLines(lines), []);
});

test("the archive's correction of a reprise this box recorded only as the item's first run is not carried, and is reported", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:reprise";
  const res = await importRuns(
    key,
    { items: [run("song", 0, "09:40", "09:45")], edits: [{ itemId: "song", sequence: 0, endedAt: at("09:44"), editedAt: "theirs" }] },
    { items: [run("song", 0, "09:10", "09:15")], edits: [] },
  );
  assert.equal((await serviceTimelineStore.get(key))!.itemTimeEdits, undefined, "this box's Song keeps its own times");
  assert.deepEqual(res.itemTimeEditsDropped, [{ serviceKey: key, runs: ["song#0"] }]);
  assert.equal(droppedLines(lines).length, 1, lines.join("\n"));
});

test("the archive's correction that would leave this box's run ending before it starts is not carried, and is reported", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const key = "st1:p1:inverted";
  const res = await importRuns(
    key,
    { items: [run("song", 0, "09:12", "09:40")], edits: [{ itemId: "song", sequence: 0, startedAt: at("09:35"), editedAt: "theirs" }] },
    { items: [run("song", 0, "09:10", "09:30")], edits: [] },
  );
  assert.equal((await serviceTimelineStore.get(key))!.itemTimeEdits, undefined);
  assert.deepEqual(res.itemTimeEditsDropped, [{ serviceKey: key, runs: ["song#0"] }]);
  assert.equal(droppedLines(lines).length, 1, lines.join("\n"));
});
