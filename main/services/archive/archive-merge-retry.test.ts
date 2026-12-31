// A History merge that stops part-way, then run again (press Merge again, as
// docs/data-archive.md tells the operator to): is each recorded row in the
// target once, more than once, or gone?
//
// Driven from the POST /api/history/merge route, through the real stores and the real
// files in a temp data dir. fs is patched only to make one call fail, before it acts or
// after. A stop that ends the process is archive-merge-exit.test.ts, and what changes
// between a stop and the retry archive-merge-between.test.ts.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";

import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-merge-retry-", { home: true });

const { WRITES, ctx, dirOf, errno, filesIn, marksOnDisk, merge, onFsCall, recorded, recordsOf, rowsIn } = await import("../fixtures/merge-pair.js");
const { sampleArchive } = await import("./sample-archive.js");
const { archiveRoot, exitRowsFile } = await import("./archive-paths.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { splHistoryStore } = await import("../spl-history-store.js");

const RECORDS = ["attendance", "sound", "timeline"];
const names = async (key: string) => Object.keys(await filesIn(key)).map((f) => f.slice(key.length + 1));
const T_AFTER = [
  "attendance.101.csv", "attendance.csv", "baptism.101.csv", "baptism.csv", "events.101.csv", "events.csv",
  "manifest.json", "spl.101.csv", "spl.102.csv", "spl.2.csv", "spl.csv",
];

test("a merge with no failure: each file of A is in T under a new number, byte for byte, and every row once", async (t) => {
  const said = recordConsole(t);
  await recorded("t", 0);
  await recorded("a", 20);
  const want = await rowsIn("a", "t");
  const [a, before] = [await filesIn("a"), await filesIn("t")];
  assert.equal((await merge("a", "t")).status, 200);
  const after = await filesIn("t");
  assert.deepEqual(Object.keys(after), T_AFTER.map((n) => `t/${n}`));
  for (const [name, text] of Object.entries(before)) assert.equal(after[name], text, `${name} was rewritten`);
  assert.deepEqual(
    ["spl.101.csv", "spl.102.csv", "attendance.101.csv", "events.101.csv", "baptism.101.csv"].map((n) => after[`t/${n}`]),
    ["spl.csv", "spl.2.csv", "attendance.csv", "events.csv", "baptism.csv"].map((n) => a[`a/${n}`]),
  );
  assert.deepEqual(JSON.parse(after["t/manifest.json"]!).files, T_AFTER.filter((n) => n !== "manifest.json"));
  assert.deepEqual(await rowsIn("t"), want);
  assert.deepEqual(await fsp.readdir(archiveRoot()), [path.basename(dirOf("t"))]);
  assert.deepEqual([await recordsOf("a"), await marksOnDisk()], [[], ["a into t: finished"]]);
  assert.deepEqual(said.matching("[archive] merge a -> t: moved"), [
    "[archive] merge a -> t: moved spl.csv to spl.101.csv, spl.2.csv to spl.102.csv, attendance.csv to attendance.101.csv, events.csv to events.101.csv, baptism.csv to baptism.101.csv",
  ]);
  // The timeline goes last: it is what the page offers a merge by.
  assert.deepEqual((await serviceTimelineStore.get("t"))?.items.map((i) => i.itemId), ["t0", "a0"]);
  assert.deepEqual((await splHistoryStore.get("t"))?.items.map((i) => i.itemId), ["t0", "a0"]);
  assert.equal((await attendanceStore.get("t"))?.samples.length, 2);

  assert.deepEqual(await merge("a", "t"), { status: 404, message: '"a" has already been merged into "Sunday".' });
  assert.deepEqual(await rowsIn("t"), want, "a second press changed the rows");
});

interface Stop {
  name: string;
  /** The first press, with what makes it stop. */
  first: (a: string, t: string) => ReturnType<typeof merge>;
  /** What it answers; `A` and `T` stand for the two keys. */
  says: string;
  /** The kinds it says moved and not, for a stop among the raw files; undefined for one at the records. */
  kinds?: { moved: string[]; notMoved: string[] };
  aLeft: string[];
  recordsLeft: string[];
}

/** The first press with the call that reads `text` failing. */
const failing = (text: string, code: string, land = false) => async (a: string, t: string) => {
  let fired = 0;
  const answer = await onFsCall(WRITES, [a, t], async (call) => {
    if (call.text !== text.replaceAll("A/", `${a}/`).replaceAll("T/", `${t}/`).replace(/A$/, a).replace(/T$/, t)) return call.act();
    fired++;
    if (land) await call.act();
    throw errno(code);
  }, () => merge(a, t));
  assert.equal(fired, 1, "the hook never fired");
  return answer;
};
/** The first press with one call to the attendance store failing. */
const recordFails = (method: "upsert" | "delete", code: string) => async (a: string, t: string) => {
  const real = (attendanceStore[method] as (arg: unknown) => Promise<unknown>).bind(attendanceStore);
  let fired = 0;
  const m = mock.method(attendanceStore, method, async (arg: unknown) => {
    if ((method === "upsert" ? (arg as { serviceKey: string }).serviceKey : arg) !== (method === "upsert" ? t : a)) return real(arg);
    fired++;
    throw errno(code);
  });
  try {
    return await merge(a, t);
  } finally {
    m.mock.restore();
    assert.equal(fired, 1, "the hook never fired");
  }
};

const ALL = ["spl", "attendance", "events", "baptism"];
const FOLDER = "in archive folder 2026-09-20_A could not be moved";
const DISK = "The server could not read or write its data folder. The log page has the cause.";
const STOPS: Stop[] = [
  {
    name: "A's second sound file cannot be moved",
    first: failing("rename A/spl.2.csv -> T/spl.102.csv", "EIO"),
    says: `The merge of "A" into "T" stopped part-way. Not all moved yet: the sound levels, the attendance counts, the item timings and the baptism timings. Press Merge again to finish it. spl.2.csv ${FOLDER} (EIO).`,
    kinds: { moved: [], notMoved: ALL },
    aLeft: ["attendance.csv", "baptism.csv", "events.csv", "spl.2.csv"], recordsLeft: RECORDS,
  },
  {
    name: "A's item timings cannot be moved",
    first: failing("rename A/events.csv -> T/events.101.csv", "EBUSY"),
    says: `The merge of "A" into "T" stopped part-way. Moved to "T": the sound levels and the attendance counts. Not all moved yet: the item timings and the baptism timings. Press Merge again to finish it. events.csv ${FOLDER} (EBUSY).`,
    kinds: { moved: ["spl", "attendance"], notMoved: ["events", "baptism"] },
    aLeft: ["baptism.csv", "events.csv"], recordsLeft: RECORDS,
  },
  {
    // The disk is asked what is left, so a file that moved is not said to be there still.
    name: "the last move lands and answers with an error",
    first: failing("rename A/baptism.csv -> T/baptism.101.csv", "EIO", true),
    says: `The merge of "A" into "T" stopped before it finished: everything recorded had moved to "T". Press Merge again to finish it. baptism.csv ${FOLDER} (EIO).`,
    kinds: { moved: ALL, notMoved: [] },
    aLeft: [], recordsLeft: RECORDS,
  },
  {
    name: "A's emptied folder cannot be removed",
    first: failing("rmdir A", "EBUSY"),
    says: `The merge of "A" into "T" stopped before it finished: everything recorded had moved to "T". Press Merge again to finish it. ${DISK}`,
    kinds: { moved: ALL, notMoved: [] },
    aLeft: [], recordsLeft: RECORDS,
  },
  {
    name: "T's attendance record cannot be saved",
    first: recordFails("upsert", "ENOSPC"),
    says: "The merge stopped at the attendance record, which may be part-written: spl had already merged, and the raw samples had moved to the target. The server's disk is full. The log page has the cause.",
    aLeft: [], recordsLeft: ["attendance", "timeline"],
  },
  {
    name: "A's attendance record cannot be deleted after T's saved",
    first: recordFails("delete", "EBUSY"),
    says: `The merge stopped at the attendance record, which may be part-written: spl had already merged, and the raw samples had moved to the target. ${DISK}`,
    aLeft: [], recordsLeft: ["attendance", "timeline"],
  },
];

for (const [i, stop] of STOPS.entries()) {
  test(`${stop.name}: what the stop answers and leaves, and the retry finishes it`, async (t) => {
    const said = recordConsole(t);
    const [a, into] = [`s${i}a`, `s${i}t`];
    await recorded(into, 0, { title: "T" });
    await recorded(a, 20, { title: "A" });
    const want = await rowsIn(a, into);
    const first = await stop.first(a, into);
    // The sentence names the two by their keys here; the page puts their titles in (history-merge-stopped-notice.test.tsx).
    const says = stop.kinds ? stop.says.replaceAll('"A"', `"${a}"`).replaceAll('"T"', `"${into}"`).replace("_A ", `_${a} `) : stop.says;
    assert.deepEqual([first.status, first.message], [500, says]);
    // `inBoth` stays in the reply, always empty, for a page loaded before the update.
    assert.deepEqual([first.moved, first.inBoth, first.notMoved], stop.kinds ? [stop.kinds.moved, [], stop.kinds.notMoved] : [undefined, undefined, undefined]);
    const { moved = [], notMoved = [] } = stop.kinds ?? {};
    const logged = `[history] merge of ${a} into ${into} stopped part-way through the raw samples: moved [${moved.join(", ") || "none"}], not all moved [${notMoved.join(", ") || "none"}]: `;
    assert.equal(said.matching(logged).length, stop.kinds ? 1 : 0, said.text().join("\n"));
    assert.deepEqual([await names(a), await recordsOf(a), await marksOnDisk().then((m) => m.at(-1))], [stop.aLeft, stop.recordsLeft, `${a} into ${into}: started`]);
    assert.deepEqual(await rowsIn(a, into), want, "after the stop");
    await assert.rejects(fsp.access(exitRowsFile()), "a failed merge left rows for the next start");

    const retry = await merge(a, into);
    assert.equal(retry.status, 200, retry.message);
    assert.equal(retry.archivesMoved, stop.aLeft.length > 0, "whether this run moved anything");
    assert.deepEqual(await rowsIn(into), want, "after the retry");
    await assert.rejects(fsp.access(dirOf(a)), { code: "ENOENT" });
    assert.deepEqual([await recordsOf(a), (await marksOnDisk()).at(-1)], [[], `${a} into ${into}: finished`]);
    assert.deepEqual([(await serviceTimelineStore.get(into))?.items.length, (await splHistoryStore.get(into))?.items.length, (await attendanceStore.get(into))?.samples.length], [2, 2, 2]);
  });
}

// What a power cut can take is the names not yet synced, so the order is the guard: T's
// own name before a file is in T, and every file's new name before its old one is gone.
for (const [how, stopAt, moves] of [
  ["a merge into a service with no folder yet", null, ["spl.csv -> spl.101.csv", "spl.2.csv -> spl.102.csv", "attendance.csv -> attendance.101.csv", "events.csv -> events.101.csv", "baptism.csv -> baptism.101.csv"]],
  ["a press after a stop among the files", "rename A/events.csv -> T/events.101.csv", ["events.csv -> events.101.csv", "baptism.csv -> baptism.101.csv"]],
  ["a press after a stop before T's folder was synced", "open archive", ["spl.csv -> spl.101.csv", "spl.2.csv -> spl.102.csv", "attendance.csv -> attendance.101.csv", "events.csv -> events.101.csv", "baptism.csv -> baptism.101.csv"]],
  ["a press after a stop with every file moved", "open T", []],
] as const) {
  test(`${how}: the archive's folder is synced before a file moves, then T's, then A's`, async (t) => {
    recordConsole(t);
    const id = `o${moves.length}${stopAt?.[0] ?? ""}`;
    const [a, into] = [`${id}a`, `${id}t`];
    await recorded(into, 0, { raw: {} });
    await recorded(a, 20);
    await fsp.rmdir(dirOf(into));
    const want = await rowsIn(a);
    if (stopAt) assert.equal((await failing(stopAt, "EIO")(a, into)).status, 500);
    const calls: string[] = [];
    const answer = await onFsCall(WRITES, [a, into], (call) => {
      calls.push(call.text.replaceAll(`${a}/`, "A/").replaceAll(`${into}/`, "T/").replace(new RegExp(`${a}$`), "A").replace(new RegExp(`${into}$`), "T"));
      return call.act();
    }, () => merge(a, into));
    assert.equal(answer.status, 200, answer.message);
    assert.deepEqual(
      calls.filter((c) => !/history-merges|manifest/.test(c)),
      [...(moves.length > 0 ? ["mkdir T", "open archive"] : []), ...moves.map((m) => `rename A/${m.replace("-> ", "-> T/")}`), "open T", "open A", "rmdir A", "open T"], // T's again for its manifest
    );
    assert.deepEqual(await rowsIn(into), want);
  });
}

// Two sound files, one in each folder after the first stop: a press after it plans only
// what is left, and what it says of the sound has to be true of both files.
test("a kind with one file moved and one not is said as not all moved by every press, and as moved once its last file has", async (t) => {
  const said = recordConsole(t);
  await recorded("ka", 20);
  await recorded("kt", 0);
  const want = await rowsIn("ka", "kt");
  const told = async (file: string, to: string) => {
    const { message, moved, notMoved } = await failing(`rename A/${file} -> T/${to}`, "EBUSY")("ka", "kt");
    return [message!.replace(/ Press Merge again.*/, ""), moved, notMoved];
  };
  const split = ['The merge of "ka" into "kt" stopped part-way. Not all moved yet: the sound levels, the attendance counts, the item timings and the baptism timings.', [], ALL];
  assert.deepEqual(await told("spl.2.csv", "spl.102.csv"), split, "the first press");
  assert.deepEqual([(await names("ka")).filter((n) => n.startsWith("spl")), (await names("kt")).includes("spl.101.csv")], [["spl.2.csv"], true], "setup: one sound file in each folder");
  assert.deepEqual(await told("spl.2.csv", "spl.102.csv"), split, "a press that moved nothing");
  assert.deepEqual(await told("attendance.csv", "attendance.101.csv"), [
    'The merge of "ka" into "kt" stopped part-way. Moved to "kt": the sound levels. Not all moved yet: the attendance counts, the item timings and the baptism timings.',
    ["spl"],
    ["attendance", "events", "baptism"],
  ], "a press that moved the last sound file");
  assert.equal(said.matching("moved [none], not all moved [spl, attendance, events, baptism]").length, 2);
  assert.equal((await merge("ka", "kt")).status, 200);
  assert.deepEqual(await rowsIn("kt"), want);
});

// Every call the merge makes to the two folders and to its marks file, failing once each,
// before it acts and after. The calls are listed, so one added to the merge is a line here
// and is stopped at too.
const CALLS = [
  "mkdir T",
  "open .history-merges.json.tmp",
  "open A",
  "open T",
  "open T/.manifest.json.tmp",
  "open archive",
  "rename .history-merges.json.tmp -> history-merges.json",
  "rename A/attendance.csv -> T/attendance.101.csv",
  "rename A/baptism.csv -> T/baptism.101.csv",
  "rename A/events.csv -> T/events.101.csv",
  "rename A/spl.2.csv -> T/spl.102.csv",
  "rename A/spl.csv -> T/spl.101.csv",
  "rename T/.manifest.json.tmp -> T/manifest.json",
  "rm A/manifest.json",
  "rmdir A",
];

/** Rows into both recordings, with the columns their files have and with new ones. */
const recordMore = (a: string, t: string) => {
  sampleArchive.recordSpl(ctx(a), "late", "x", { dbA: 90 });
  sampleArchive.recordSpl(ctx(a), "late", "x", { dbZ: 90 });
  sampleArchive.recordAttendance(ctx(a), { attendance: 8 });
  sampleArchive.recordSpl(ctx(t), "late", "x", { dbA: 90 });
  sampleArchive.recordSpl(ctx(t), "late", "x", { dbA: 90, dbC: 1 });
  sampleArchive.recordAttendance(ctx(t), { attendance: 7 });
};

for (const when of ["before", "after"] as const) {
  // Twice over: the retry straight away, and with rows recorded into both and a second stop ahead of it.
  for (const between of ["nothing", "rows recorded, and a second stop"] as const) {
    test(`a stop at every call, failing ${when} it acts, with ${between} before the retry: every row once`, { timeout: 60_000 }, async (t) => {
      recordConsole(t);
      const hit = new Set<string>();
      for (let n = 0; ; n++) {
        const id = `${when[0]}${between[0]}${n}`;
        const [a, into] = [`${id}a`, `${id}t`];
        await recorded(into, 0);
        await recorded(a, 20);
        await fsp.writeFile(path.join(dirOf(a), "manifest.json"), "{}");
        const seeded = await rowsIn(a, into);
        const stopAt = async (nth: number) => {
          let i = 0, call = "";
          const answer = await onFsCall(WRITES, [a, into], async (c) => {
            if (i++ !== nth) return c.act();
            call = c.text.replaceAll(a, "A").replaceAll(into, "T");
            if (when === "after") await c.act().then((r) => (r as { close?: () => Promise<void> } | undefined)?.close?.());
            throw errno("EIO");
          }, () => merge(a, into));
          return { answer, call };
        };
        const first = await stopAt(n);
        if (!first.call) {
          assert.equal(first.answer.status, 200, first.answer.message);
          break;
        }
        hit.add(first.call);
        const where = `stopped at ${first.call} (call ${n})`;
        assert.deepEqual(await rowsIn(a, into), seeded, where);
        let want = seeded;
        if (between !== "nothing" && first.answer.status !== 200) {
          recordMore(a, into);
          await sampleArchive.flush();
          want = await rowsIn(a, into);
          assert.equal(want.length, seeded.length + 6, `setup: ${where}, the rows recorded after it`);
          const second = await stopAt(1);
          assert.notEqual(second.call, "", "setup: the second stop never fired");
          assert.deepEqual(await rowsIn(a, into), want, `${where}, then at ${second.call}`);
        }
        const last = await merge(a, into);
        // A failure the merge does not stop for (its finished mark, a sync the disk refuses) leaves nothing to do.
        assert.ok(last.status === 200 || (last.status === 404 && (await recordsOf(a)).length === 0), `${where}: ${last.message}`);
        assert.deepEqual(await rowsIn(into), want, `${where}, after the retry`);
        assert.deepEqual([await filesIn(a), await recordsOf(a)], [{}, []], where);
        assert.deepEqual((await marksOnDisk()).filter((m) => m.startsWith(a)), [`${a} into ${into}: finished`], where);
      }
      assert.deepEqual([...hit].sort(), CALLS);
    });
  }
}

// A row recorded for A while the merge holds it, after A's sound had moved, and the merge
// then stops: the hold writes it into A's own folder (a new spl.csv), since A was never
// removed. The retry gives that file a number of its own.
test("a row recorded for A mid-merge, after its sound moved, survives the stop and is moved once", async (t) => {
  recordConsole(t);
  await recorded("mt", 0);
  await recorded("ma", 20);
  const want = await rowsIn("ma", "mt");
  const first = await onFsCall(["rename"], ["ma", "mt"], async (call) => {
    if (call.text !== "rename ma/attendance.csv -> mt/attendance.101.csv") return call.act();
    sampleArchive.recordSpl(ctx("ma"), "ma0", "x", { dbA: 99 });
    throw errno("ENOSPC");
  }, () => merge("ma", "mt"));
  assert.equal(first.status, 500);
  await sampleArchive.flush();
  assert.deepEqual(await names("ma"), ["attendance.csv", "baptism.csv", "events.csv", "spl.csv"]);
  assert.equal((await merge("ma", "mt")).status, 200);
  await sampleArchive.flush();
  const got = await rowsIn("mt");
  assert.equal(got.filter((r) => r.includes('"dbA":"99"')).length, 1, "the held row is not in the target once");
  assert.deepEqual(got.filter((r) => !r.includes('"dbA":"99"')), want);
  assert.ok((await names("mt")).includes("spl.103.csv"));
});

// The records stop first at sound, with nothing merged; and then again, with sound merged
// by the press before: "nothing had merged yet" is not true then.
test("a second press that stops at the records does not say nothing had merged", async (t) => {
  recordConsole(t);
  await recorded("nt", 0);
  await recorded("na", 20);
  const saved = attendanceStore.upsert.bind(attendanceStore);
  const splSaved = splHistoryStore.upsert.bind(splHistoryStore);
  const sound = t.mock.method(splHistoryStore, "upsert", async (r: { serviceKey: string }) => (r.serviceKey === "nt" ? Promise.reject(errno("ENOSPC")) : splSaved(r as never)));
  assert.equal(
    (await merge("na", "nt")).message,
    "The merge stopped at the spl record, which may be part-written: nothing had merged yet, and the raw samples had moved to the target. The server's disk is full. The log page has the cause.",
  );
  sound.mock.restore();
  const counts = t.mock.method(attendanceStore, "upsert", async (r: { serviceKey: string }) => (r.serviceKey === "nt" ? Promise.reject(errno("ENOSPC")) : saved(r as never)));
  assert.match(String((await merge("na", "nt")).message), /: spl had already merged, and the raw samples had moved to the target\. /);
  assert.equal(
    (await merge("na", "nt")).message,
    "The merge stopped at the attendance record, which may be part-written: nothing more had merged this time, and the raw samples had moved to the target. The server's disk is full. The log page has the cause.",
  );
  counts.mock.restore();
  assert.equal((await merge("na", "nt")).status, 200);
});
