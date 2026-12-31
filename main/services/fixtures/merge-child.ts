// merge-child.ts: one start of a server, as far as a History merge is concerned, for the
// tests that end it part-way (archive-merge-exit) or damage its marks file between two
// starts (archive-merge-marks). mergeChild() in merge-child-run.ts runs it and reads what
// it says.
//
//   record                    t, a and b recorded, and rows of theirs on disk
//   merge <call> <how>        merge a into t; the call that reads <call> is failed ("fail"),
//                             never made ("hang"), or made and never answered ("acted").
//                             Then rows are recorded for both, it says READY, and what the
//                             merge answers when a signal ends it is its last line.
//   next [unreadable]         what server.ts does on start, then Merge again; unreadable:
//                             the marks file cannot be read, and every other change is asked too

import fsp from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

const { MARKS, WRITES, ctx, errno, filesIn, marksOnDisk, merge, onFsCall, recorded, rowsIn } = await import("./merge-pair.js");
const { sampleArchive, exitLimits } = await import("../archive/sample-archive.js");
const { sayPartWayMerges } = await import("../archive/merge-marks.js");
const { exportArchive, importArchive } = await import("../archive/archive-bundle.js");
const { deleteServiceRecords, rebuildServiceBaptisms, rebuildServiceRecords } = await import("../history-edit.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { splRecorder } = await import("../spl-recorder.js");
const { exitOnSignals } = await import("../shutdown.js");

const say = (answer: Record<string, unknown>) => console.log(JSON.stringify(answer));
const rows = async () => ({ a: await rowsIn("a"), t: await rowsIn("t") });

/** Rows for both recordings, under ids that say when: `during` while the merge holds them. */
const record = (when: string) => {
  for (const key of ["a", "t"]) {
    sampleArchive.recordSpl(ctx(key), `${when}-${key}`, "x", { dbA: 1 });
    sampleArchive.recordSpl(ctx(key), `${when}-${key}`, "x", { [`db${key}`]: 1 }); // columns no file has
    sampleArchive.recordEvent(ctx(key), "pco", "note", `${when}-${key}`);
  }
};

const modes = {
  async record() {
    await recorded("t", 0);
    await recorded("a", 20);
    await recorded("b", 40);
    record("before");
    await sampleArchive.flush();
    say({ rows: await rows() });
  },

  async merge(call: string, how: string) {
    let hit = false;
    if (how !== "fail") {
      exitLimits.holdWaitMs = 200;
      exitOnSignals(async () => {});
      setInterval(() => {}, 1000); // ended by the signal
    }
    const answer = await onFsCall(WRITES, ["a", "t"], async (c) => {
      if (hit || c.text !== call) return c.act();
      hit = true;
      if (how === "fail") throw errno("EIO");
      if (how === "acted") await c.act().then((r) => (r as { close?: () => Promise<void> } | undefined)?.close?.());
      record("during");
      console.log("READY");
      return new Promise(() => {});
    }, () => merge("a", "t"));
    say({ hit, answer });
  },

  async next(marks?: string) {
    const start = async () => {
      const recovered = await sampleArchive.recoverExitRows();
      await sayPartWayMerges().catch(() => undefined);
      return recovered;
    };
    if (marks !== "unreadable") {
      const recovered = await start();
      const mid = await rows();
      const here = (await serviceTimelineStore.get("a")) !== null; // gone, the merge had finished but for its mark
      const answer = here ? await merge("a", "t") : { status: 200 };
      await sampleArchive.flush();
      return say({ recovered, mid, answer, rows: await rows(), marks: await marksOnDisk() });
    }
    let zip = new Uint8Array();
    const asked = async () => {
      const said = (work: Promise<unknown>) => work.then(() => "done", (err: Error & { status?: number }) => `${err.status} ${err.message}`);
      return {
        merge: await merge("b", "t").then((r) => `${r.status} ${r.message}`),
        "merge again": await merge("a", "t").then((r) => `${r.status} ${r.message}`),
        delete: await said(deleteServiceRecords("t")),
        rebuild: await said(rebuildServiceRecords("t")),
        "baptism rebuild": await said(rebuildServiceBaptisms("t")),
        "import, keep mine": await said(importArchive(zip, { mode: "skip" })),
        "import, merge": await said(importArchive(zip, { mode: "merge" })),
        "import, replace": await said(importArchive(zip, { mode: "replace" })),
      };
    };
    const before = JSON.stringify([await filesIn("a", "t", "b"), await fsp.readFile(MARKS, "utf8")]);
    const refused = await onFsCall(["readFile"], [], () => Promise.reject(errno("EIO")), async () => {
      await start();
      const taken = await exportArchive();
      zip = new Uint8Array(taken.zip);
      const stored = await splHistoryStore.get("t");
      const resumed = await (splRecorder as unknown as { resumeRecord(r: unknown): Promise<unknown> }).resumeRecord(stored);
      return { ...(await asked()), findings: taken.findings, resumedAsStored: isDeepStrictEqual(resumed, stored) };
    });
    // The file reads again. A save to it is still refused, so nothing changes until a restart.
    const after = await asked();
    say({ refused, after, unchanged: before === JSON.stringify([await filesIn("a", "t", "b"), await fsp.readFile(MARKS, "utf8")]) });
  },
};

const [mode, ...args] = process.argv.slice(2);
await (modes[mode as keyof typeof modes] as (...a: string[]) => Promise<void>)(...args);
