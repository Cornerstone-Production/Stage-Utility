// The operator's dates worth marking on the Trends chart.
//
// The rule that matters is what happens to an entry whose date cannot be drawn.
// It is SKIPPED and LOGGED, not deleted: the row stays in the file where the
// operator put it, and `/log` says which one could not be read. A store that
// quietly dropped it would leave somebody looking for a mark that never appears
// with nothing to read at 9am on a Sunday.

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// For the whole file, above the dynamic imports. Each test reads the part it needs.
const said = recordConsole();

const DATA = tempDataDir("history-milestones-");

// Written BEFORE the module loads: init() reads it, which is the path a bad
// date actually arrives on — a hand-edited file or a restored backup.
fs.writeFileSync(
  path.join(DATA, "history-milestones.json"),
  JSON.stringify([
    { id: "a", date: "2026-03-01", label: "New building", serviceTypeId: null },
    // Parses in JavaScript and lands on 2 or 3 March. The round trip is what
    // catches it.
    { id: "b", date: "2026-02-31", label: "Two services", serviceTypeId: null },
    { id: "c", date: "sometime in the spring", label: "Kickoff", serviceTypeId: "gathering" },
    // Not an object at all. Kept in the file like the others, and — this is the
    // fix — NAMED in the log rather than skipped in silence.
    "just a string",
    null,
    { id: "d", date: "2026-05-10", label: "Summer\nseries", serviceTypeId: "weekend" },
  ]),
);

said.lines.length = 0;
const loaded = await import("./history-milestones-store.js");
await loaded.historyMilestonesStore.init();
const logged = said.text("log");
// The checks that something was NOT logged read every level, not only the log the old capture took.
const loggedAtAnyLevel = said.text();
// And the check that no entry's content was logged reads every Error's stack too.
const loggedWithStacks = said.everything();
const { historyMilestonesStore, partitionMilestones, MAX_LABEL_LENGTH } = loaded;
const { isCalendarDate } = await import("./calendar-date.js");

describe("reading the list", () => {
  test("an entry with a date that cannot be drawn is skipped", () => {
    assert.deepEqual(
      historyMilestonesStore.all().map((m) => m.id).sort(),
      ["a", "d"],
      "only the entries with real calendar dates are drawable",
    );
  });

  test("each skipped entry is logged, by label, on the [history] tag", () => {
    const lines = logged.filter((l) => l.startsWith("[history] milestone")).sort();
    assert.deepEqual(
      lines,
      [
        '[history] milestone "Kickoff" has no valid date, skipped',
        '[history] milestone "Two services" has no valid date, skipped',
      ],
      "an operator looking for a mark that never appeared must have something to read",
    );
  });

  test("a row that is not an entry is not quoted as a label named after its value", () => {
    // A null and a string row: neither has a label, and what a row holds is never shown.
    const lines = logged.filter((l) => l.startsWith("[history] a milestone entry"));
    assert.deepEqual(lines, ["[history] a milestone entry with no label has no valid date, skipped", "[history] a milestone entry with no label has no valid date, skipped"]);
    assert.equal(loggedWithStacks.includes("just a string"), false);
    assert.equal(loggedAtAnyLevel.filter((l) => l.includes('milestone "null"')).length, 0);
  });

  test("a label is scrubbed before it reaches the log", () => {
    // `/log` is one record per line and a label is operator input. A newline in
    // one forges an entry indistinguishable from the server's own.
    const { skipped } = partitionMilestones([{ id: "x", date: "nope", label: "Two\nservices" }]);
    assert.deepEqual(skipped, ["Two\nservices"], "the RAW label comes back — scrubbing is the logger's job");
    // And the store's own log line carried no raw newline, for the entry above
    // whose label has one. (That entry has a valid date, so it is drawn; this
    // asserts the logger is the only place scrubbing has to happen.)
    assert.equal(loggedAtAnyLevel.filter((l) => l.includes("Summer\nseries")).length, 0);
  });

  test("a row with no id is given the same id on every read, so it can be deleted after a restart", () => {
    // A fresh random id on every init meant a page holding the list from
    // before a restart deleted by an id that was gone, and got a 404.
    const file = [
      { date: "2026-08-02", label: "No id" },
      { date: "2026-08-02", label: "No id" },
      { id: "kept", date: "2026-08-09", label: "Has one" },
    ];
    const first = partitionMilestones(structuredClone(file)).valid.map((m) => m.id);
    const again = partitionMilestones(structuredClone(file)).valid.map((m) => m.id);
    assert.deepEqual(again, first, "a row with no id was given a different one on the next read");
    assert.equal(new Set(first).size, 3, "two identical rows share an id, so deleting one deletes both");
    assert.equal(first[2], "kept");
  });

  test("the newest milestone is first", () => {
    assert.deepEqual(historyMilestonesStore.all().map((m) => m.date), ["2026-05-10", "2026-03-01"]);
  });
});

describe("a calendar date", () => {
  test("is a real day, not merely something Date can parse", () => {
    // One case per line, so two branches adding different cases merge cleanly.
    assert.deepEqual(
      ["2026-03-01", "2026-02-29", "2024-02-29", "2026-02-31", "2026-13-01", "2026-3-1", "March 1", ""].map(
        (d) => [d, isCalendarDate(d)],
      ),
      [
        ["2026-03-01", true],
        // 2026 is not a leap year; 2024 is.
        ["2026-02-29", false],
        ["2024-02-29", true],
        ["2026-02-31", false],
        ["2026-13-01", false],
        // A shape the chart's date arithmetic cannot use, however readable.
        ["2026-3-1", false],
        ["March 1", false],
        ["", false],
      ],
    );
  });
});

describe("writing one", () => {
  test("a date that cannot be drawn is REFUSED, not stored and logged later", async () => {
    // The log line above is for a file that already contains one. A form that
    // accepted a bad date would leave the operator with a row they can see in
    // Settings and a mark that never appears on the chart.
    await assert.rejects(
      () => historyMilestonesStore.save({ date: "2026-02-31", label: "Two services", serviceTypeId: null }),
      /not a date/,
    );
    assert.equal(historyMilestonesStore.all().some((m) => m.label === "Two services"), false);
  });

  test("saving with an existing id replaces that entry rather than adding a second", async () => {
    await historyMilestonesStore.save({ id: "a", date: "2026-03-08", label: "New building", serviceTypeId: null });
    const a = historyMilestonesStore.all().filter((m) => m.id === "a");
    assert.equal(a.length, 1);
    assert.equal(a[0].date, "2026-03-08");
  });

  test("a saved entry survives a restart", async () => {
    await historyMilestonesStore.save({ date: "2026-06-07", label: "Camp", serviceTypeId: null });
    const fresh = await import(`./history-milestones-store.js?restart=${Date.now()}`);
    await fresh.historyMilestonesStore.init();
    assert.ok(fresh.historyMilestonesStore.all().some((m: { label: string }) => m.label === "Camp"));
  });

  test(
    "a change whose save fails is not kept, and says so on the [history] tag",
    { skip: process.getuid?.() === 0 && "mode bits do not stop root" },
    async (t) => {
      // The list used to change before the write, so a save the disk refused
      // answered an error while every later read showed the change as saved,
      // until a restart dropped it.
      await historyMilestonesStore.save({ id: "keep", date: "2026-04-05", label: "Easter", serviceTypeId: null });
      const before = structuredClone(historyMilestonesStore.all());
      fs.chmodSync(DATA, 0o500);
      t.after(() => fs.chmodSync(DATA, 0o700));

      said.lines.length = 0;
      await assert.rejects(
        () => historyMilestonesStore.save({ date: "2026-04-12", label: "Not saved", serviceTypeId: null }),
        /EACCES/,
      );
      await assert.rejects(() => historyMilestonesStore.remove("keep"), /EACCES/);
      const logged = said.text("error");
      assert.deepEqual(historyMilestonesStore.all(), before);
      assert.equal(logged.filter((l) => /^\[history\] milestones could not be saved, so the change was not kept: .*EACCES/.test(l)).length, 2);
    },
  );

  test("two saves at once both keep their entry", async () => {
    // Each change is built from the list as the last one left it, one at a
    // time: two built from the same list each saved without the other's.
    await Promise.all([
      historyMilestonesStore.save({ date: "2026-05-03", label: "Both A", serviceTypeId: null }),
      historyMilestonesStore.save({ date: "2026-05-17", label: "Both B", serviceTypeId: null }),
    ]);
    const fresh = await import(`./history-milestones-store.js?both=${Date.now()}`);
    await fresh.historyMilestonesStore.init();
    for (const list of [historyMilestonesStore.all(), fresh.historyMilestonesStore.all()]) {
      assert.deepEqual(list.filter((m: { label: string }) => m.label.startsWith("Both")).map((m: { label: string }) => m.label).sort(), ["Both A", "Both B"]);
    }
  });

  test("removing one leaves the rest", async () => {
    const before = historyMilestonesStore.all().length;
    const after = await historyMilestonesStore.remove("a");
    assert.ok(after, "removing an id that IS there must answer the list, not null");
    assert.equal(after.length, before - 1);
    assert.equal(after.some((m) => m.id === "a"), false);
  });
});

describe("a row this module cannot read", () => {
  test("survives an unrelated save", async () => {
    // The store's own header says a bad row is "SKIPPED rather than dropped from
    // the file", and it was not: the next save wrote the cache, which never held
    // it, so adding one good milestone silently deleted the operator's
    // unreadable one and the log line naming it stopped appearing. Deleting an
    // operator's data to tidy something up is not a thing this repo does.
    const file = path.join(DATA, "history-milestones.json");
    const before = JSON.parse(fs.readFileSync(file, "utf8")) as ({ id?: string; date?: string } | null)[];
    assert.deepEqual(
      before.filter((r) => r?.date === "2026-02-31" || r?.date === "sometime in the spring").length,
      2,
      "the fixture's two unreadable rows are not in the file to begin with",
    );

    await historyMilestonesStore.save({ date: "2026-07-04", label: "Independence", serviceTypeId: null });

    const after = JSON.parse(fs.readFileSync(file, "utf8")) as ({ id?: string; date?: string; label?: string } | null)[];
    assert.ok(Array.isArray(after));
    assert.deepEqual(
      after.filter((r) => r?.date === "2026-02-31" || r?.date === "sometime in the spring").map((r) => r?.label).sort(),
      ["Kickoff", "Two services"],
      "an unreadable row was dropped from the file by a save that had nothing to do with it",
    );
    assert.ok(after.some((r) => r?.label === "Independence"), "the new one did not land");
    // And it is still skipped on the way back IN, so it does not start drawing.
    assert.equal(historyMilestonesStore.all().some((m) => m.label === "Two services"), false);
  });
});

describe("what a milestone may say", () => {
  test("a blank label is refused — a mark with no words is a mark with no reason", async () => {
    await assert.rejects(
      () => historyMilestonesStore.save({ date: "2026-08-02", label: "   ", serviceTypeId: null }),
      /needs a label/,
    );
  });

  test("a label longer than the field is refused, and says by how much", async () => {
    // It is drawn under a chart axis where the room between two marks is tens
    // of pixels; past this it is a paragraph only ever read in Settings.
    await assert.rejects(
      () => historyMilestonesStore.save({ date: "2026-08-02", label: "x".repeat(MAX_LABEL_LENGTH + 1), serviceTypeId: null }),
      new RegExp(`at most ${MAX_LABEL_LENGTH} characters \\(this one is ${MAX_LABEL_LENGTH + 1}\\)`),
    );
    const ok = await historyMilestonesStore.save({
      date: "2026-08-02",
      label: "y".repeat(MAX_LABEL_LENGTH),
      serviceTypeId: null,
    });
    assert.ok(ok.some((m) => m.label.length === MAX_LABEL_LENGTH), "exactly the cap must be accepted");
  });

  test("the label is stored trimmed", async () => {
    const list = await historyMilestonesStore.save({ date: "2026-08-09", label: "  Camp  ", serviceTypeId: null });
    assert.ok(list.some((m) => m.label === "Camp"));
  });

  test("a service type nothing has recorded is refused", async () => {
    // A mark scoped to a type that does not exist draws on no line at all and
    // is silently invisible — the operator sees their row in Settings and no
    // mark on the chart, with nothing to read.
    await assert.rejects(
      () => historyMilestonesStore.save({ date: "2026-08-16", label: "Youth", serviceTypeId: "nope" }, ["weekend"]),
      /no service type "nope" has a recorded service to mark/,
    );
    const ok = await historyMilestonesStore.save({ date: "2026-08-16", label: "Youth", serviceTypeId: "weekend" }, ["weekend"]);
    assert.ok(ok.some((m) => m.serviceTypeId === "weekend"));
    // No list to check against = any id passes; the route always passes one.
    const anywhere = await historyMilestonesStore.save({ date: "2026-08-23", label: "Free", serviceTypeId: "whatever" });
    assert.ok(anywhere.some((m) => m.serviceTypeId === "whatever"));
  });
});

describe("removing one", () => {
  test("an id that is not there answers null, not a list", async () => {
    // The route turns this into a 404. A 200 said the deletion happened, so a
    // client working from a stale list was told it had removed something that
    // was never there.
    assert.equal(await historyMilestonesStore.remove("no-such-id"), null);
  });

  test("an id that IS there answers what is left", async () => {
    const added = await historyMilestonesStore.save({ date: "2026-09-27", label: "Gone soon", serviceTypeId: null });
    const id = added.find((m) => m.label === "Gone soon")!.id;
    const left = await historyMilestonesStore.remove(id);
    assert.ok(left);
    assert.equal(left.some((m) => m.id === id), false);
  });
});
