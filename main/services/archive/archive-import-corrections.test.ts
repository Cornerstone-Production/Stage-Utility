// An import stores no item time correction the edit route would refuse on the
// record it writes, whatever the mode and whatever it does to the record after
// writing it (closing one the archive held open). What it leaves out is named,
// item and times, in the report and on an [archive] line, and the rest of the
// service is written as it would have been.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { timelineItem, timelineRecord } from "../fixtures/history-records.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import type { ServiceTimelineItem } from "../../types/stage.js";

tempDataDir("archive-import-corrections-");

const { buildArchive, importArchive } = await import("./archive-bundle.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { correctionFits, correctionInWindow } = await import("./merge-records.js");
const { clockOf } = await import("../app-timezone.js");

const DATE = "2026-11-08";
const at = (hm: string) => `${DATE}T${hm}:00.000Z`;

type Edit = { itemId: string; sequence: number; startedAt?: string; endedAt?: string; editedAt: string };
const run = (itemId: string, sequence: number, from: string, to: string | null) =>
  timelineItem({
    itemId, sequence, title: itemId === "song" ? "Great Are You Lord" : itemId, startedAt: at(from), endedAt: to == null ? null : at(to),
    actualDurationSec: to == null ? null : (Date.parse(at(to)) - Date.parse(at(from))) / 1000,
  });
const record = (key: string, items: ServiceTimelineItem[], edits: Edit[], endedAt: string | null = at("10:00"), planTitle = "Plan") =>
  timelineRecord({
    serviceKey: key, planTitle, serviceDate: DATE, serviceTimeId: key.split(":")[2]!, serviceTimeStartsAt: null, startedAt: at("09:00"), endedAt, items,
    ...(edits.length ? { itemTimeEdits: edits } : {}),
  });
const archiveLines = (lines: string[]) => lines.filter((l) => l.startsWith("[archive]") && l.includes("item time correction(s)"));

/** Every correction on the stored record is one the edit route would take on it. */
async function everyCorrectionTaken(key: string): Promise<void> {
  const rec = (await serviceTimelineStore.get(key))!;
  for (const e of rec.itemTimeEdits ?? []) {
    const r = rec.items.find((i) => i.itemId === e.itemId && i.sequence === e.sequence);
    assert.ok(r && correctionFits(r, e) && correctionInWindow(rec, r, e), `${key}: stored ${JSON.stringify(e)}`);
  }
}

/** Every timeline record handed to the store from here on, as it was handed:
 *  no write, not even one a later step fixes, may carry a correction the edit
 *  route refuses. */
function watchWrites(t: import("node:test").TestContext): () => void {
  const written: import("../../types/stage.js").ServiceTimeline[] = [];
  const real = serviceTimelineStore.upsert.bind(serviceTimelineStore);
  t.mock.method(serviceTimelineStore, "upsert", async (r: Parameters<typeof real>[0]) => {
    written.push(structuredClone(r));
    return real(r);
  });
  return () => {
    for (const rec of written) {
      for (const e of rec.itemTimeEdits ?? []) {
        const r = rec.items.find((i) => i.itemId === e.itemId && i.sequence === e.sequence);
        assert.ok(r && correctionFits(r, e) && correctionInWindow(rec, r, e), `${rec.serviceKey}: a write carried ${JSON.stringify(e)}`);
      }
    }
  };
}

/** An archive holding `theirs`, imported into a machine that holds `mine` (or nothing). */
async function importOver(theirs: ReturnType<typeof record>, mine: ReturnType<typeof record> | null, mode: "merge" | "replace") {
  await serviceTimelineStore.upsert(theirs);
  const zip = await buildArchive();
  if (mine) await serviceTimelineStore.upsert(mine);
  else await serviceTimelineStore.delete(theirs.serviceKey);
  return importArchive(zip, { mode });
}

// A correction ending before its run began (what a Rebuild from raw can leave)
// and one naming a run the record does not have.
const badEdits = (): Edit[] => [
  { itemId: "song", sequence: 0, endedAt: at("09:05"), editedAt: "t" },
  { itemId: "ghost", sequence: 9, endedAt: at("09:40"), editedAt: "t" },
];

for (const mode of ["merge", "replace"] as const) {
  test(`a service this machine does not have, imported with ${mode}, is written whole and keeps no correction the edit route refuses`, async (t) => {
    const said = recordConsole(t);
    const key = `st1:p1:new-${mode}`;
    await serviceTimelineStore.upsert(record(key, [run("song", 0, "09:10", "09:30"), run("talk", 1, "09:30", "09:50")], badEdits()));
    const zip = await buildArchive();
    await serviceTimelineStore.delete(key);
    const checkWrites = watchWrites(t);
    const res = await importArchive(zip, { mode });
    checkWrites();

    assert.deepEqual(res.added, [key], "the service is brought in, not refused or skipped");
    const rec = (await serviceTimelineStore.get(key))!;
    assert.deepEqual(rec.items.map((i) => i.itemId), ["song", "talk"], "every run comes in");
    assert.equal(rec.itemTimeEdits, undefined, "neither correction is stored");
    assert.deepEqual(res.itemTimeEditsDropped, [{
      serviceKey: key, runs: ["song#0", "ghost#9"],
      corrections: [{ run: "song#0", item: "Great Are You Lord", endedAt: at("09:05") }, { run: "ghost#9", item: "ghost", endedAt: at("09:40") }],
    }]);
    // Its own reason: nothing was merged, so the merge's reasons would not be true.
    assert.deepEqual(archiveLines(said.text("log", "warn", "error")), [
      `[archive] import into ${key}: 2 item time correction(s) were not applied ("Great Are You Lord" song#0: end ${clockOf(Date.parse(at("09:05")))}; ` +
        `"ghost" ghost#9: end ${clockOf(Date.parse(at("09:40")))}): the correction does not fit the record as it was imported.`,
    ]);
  });
}

test("a replaced service keeps no correction the edit route refuses", async (t) => {
  const said = recordConsole(t);
  const lines = () => said.text("log", "warn", "error");
  const key = "st1:p1:replaced";
  const res = await importOver(
    record(key, [run("song", 0, "09:10", "09:30")], badEdits()),
    record(key, [run("song", 0, "09:11", "09:31")], [], at("10:00"), "Edited here"),
    "replace",
  );
  assert.deepEqual(res.replaced, [key]);
  assert.equal((await serviceTimelineStore.get(key))!.itemTimeEdits, undefined);
  assert.deepEqual(res.itemTimeEditsDropped.map((d) => d.runs), [["song#0", "ghost#9"]]);
  assert.equal(archiveLines(lines()).length, 1, lines().join("\n"));
});

test("a merge of two open records, closed by the import, keeps no correction past the end it was closed at", async (t) => {
  const said = recordConsole(t);
  const lines = () => said.text("log", "warn", "error");
  const key = "st1:p1:both-open";
  // Both machines' records were still open when exported and imported, so the
  // window had no end when the correction was judged; the import then closes
  // the record at the latest stamp it holds.
  const res = await importOver(
    record(key, [run("song", 0, "09:10", "09:30")], [{ itemId: "song", sequence: 0, endedAt: at("11:00"), editedAt: "theirs" }], null),
    record(key, [run("song", 0, "09:10", "09:30")], [], null, "Edited here"),
    "merge",
  );
  const rec = (await serviceTimelineStore.get(key))!;
  assert.notEqual(rec.endedAt, null, "precondition: the import closed the record");
  assert.equal(rec.itemTimeEdits, undefined, "a correction ending after the record now ends is not kept");
  assert.deepEqual(res.itemTimeEditsDropped, [{ serviceKey: key, runs: ["song#0"], corrections: [{ run: "song#0", item: "Great Are You Lord", endedAt: at("11:00") }] }]);
  assert.equal(archiveLines(lines()).length, 1, lines().join("\n"));
  await everyCorrectionTaken(key);
});

test("this machine's own correction the import's record no longer takes is named as this machine's", async (t) => {
  const said = recordConsole(t);
  const lines = () => said.text("log", "warn", "error");
  const key = "st1:p1:own";
  // This machine's record was open; the archive's end fills it, at 09:40.
  const res = await importOver(
    record(key, [run("song", 0, "09:10", "09:30")], [], at("09:40")),
    record(key, [run("song", 0, "09:10", "09:30")], [{ itemId: "song", sequence: 0, endedAt: at("09:50"), editedAt: "mine" }], null, "Edited here"),
    "merge",
  );
  assert.deepEqual(res.itemTimeEditsDropped, [], "not the archive's");
  assert.deepEqual(res.ownItemTimeEditsDropped, [{ serviceKey: key, runs: ["song#0"], corrections: [{ run: "song#0", item: "Great Are You Lord", endedAt: at("09:50") }] }]);
  const own = archiveLines(lines()).filter((l) => l.includes("of this machine's own"));
  assert.equal(own.length, 1, lines().join("\n"));
  assert.ok(
    own[0]!.endsWith(`no longer fit the imported record and were removed ("Great Are You Lord" song#0: end ${clockOf(Date.parse(at("09:50")))}); re-enter them in Edit times if they still apply.`),
    own[0],
  );
});

// ── What an archive check lets through, flagged ──
//
// An item or a correction that is null is stored as it came and flagged
// (archive-check). The check of corrections must not throw on it: the service
// is written whole, flagged as before, and a correction that is not one is
// named by its position.

for (const mode of ["merge", "replace"] as const) {
  test(`a flagged record with a null item and a null correction (${mode}, a service this machine lacks) imports whole`, async (t) => {
    const said = recordConsole(t);
    const lines = () => said.text("log", "warn", "error");
    const key = `st1:p1:flagged-${mode}`;
    const res = await importOver(
      { ...record(key, [], []), items: [null, run("song", 1, "09:10", "09:30")], itemTimeEdits: [null, { itemId: "song", sequence: 1, endedAt: at("09:20"), editedAt: "t" }] } as never,
      null,
      mode,
    );
    assert.deepEqual(res.added, [key], "the service is brought in");
    assert.ok(res.recordsFlagged.length >= 1, "flagged as before");
    const rec = (await serviceTimelineStore.get(key))!;
    assert.deepEqual(rec.itemTimeEdits?.map((e) => e.endedAt), [at("09:20")], "the real correction is kept");
    assert.deepEqual(res.itemTimeEditsDropped, [{ serviceKey: key, runs: ["(not a correction)#0"], corrections: [{ run: "(not a correction)#0", item: "(not a correction)" }] }]);
    assert.equal(archiveLines(lines()).length, 1, lines().join("\n"));
  });
}

test("a replaced service whose archive record holds only a null correction imports, and names it", async (t) => {
  recordConsole(t);
  const key = "st1:p1:flagged-replace-over";
  const res = await importOver(
    { ...record(key, [run("song", 0, "09:10", "09:30")], []), itemTimeEdits: [null] } as never,
    record(key, [run("song", 0, "09:11", "09:31")], [], at("10:00"), "Edited here"),
    "replace",
  );
  assert.deepEqual(res.replaced, [key]);
  assert.equal((await serviceTimelineStore.get(key))!.itemTimeEdits, undefined);
  assert.deepEqual(res.itemTimeEditsDropped.map((d) => d.runs), [["(not a correction)#0"]]);
});

// The same flagged shapes, imported with Merge over a service this machine has:
// a value that is not an object is no run, so the union keeps it unpaired and
// the archive's runs pair with this machine's by the runs that are.
for (const [name, theirsItems, mineItems, edit, onto] of [
  ["[null, song]", [null, run("song", 1, "09:10", "09:30")], [run("song", 0, "09:10", "09:30")], { itemId: "song", sequence: 1, endedAt: at("09:25"), editedAt: "t" }, at("09:10")],
  [
    "[song, null, song]",
    [run("song", 0, "09:10", "09:15"), null, run("song", 2, "09:40", "09:45")],
    [run("song", 0, "09:10", "09:15"), run("song", 1, "09:40", "09:45")],
    { itemId: "song", sequence: 2, endedAt: at("09:44"), editedAt: "t" },
    at("09:40"),
  ],
] as const) {
  test(`a flagged archive record holding ${name}, merged over this machine's, keeps the correction on its run`, async (t) => {
    recordConsole(t);
    const key = `st1:p1:flagged-over-${name.length}`;
    const res = await importOver(
      { ...record(key, [], []), items: theirsItems, itemTimeEdits: [edit] } as never,
      record(key, mineItems as never, [], at("10:00"), "Edited here"),
      "merge",
    );
    assert.deepEqual(res.merged, [key], "the service merges");
    assert.ok(res.recordsFlagged.length >= 1, "flagged as before");
    const rec = (await serviceTimelineStore.get(key))!;
    const kept = rec.itemTimeEdits ?? [];
    assert.equal(kept.length, 1, "the correction is kept");
    const runOf = rec.items.find((i) => i !== null && typeof i === "object" && i.itemId === kept[0]!.itemId && i.sequence === kept[0]!.sequence);
    assert.equal(runOf?.startedAt, onto, "on the run it was made on");
    assert.equal(kept[0]!.endedAt, edit.endedAt);
  });
}
