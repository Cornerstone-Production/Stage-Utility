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
//   next                      what server.ts does on start, then Merge again

export {};

const { WRITES, ctx, errno, marksOnDisk, merge, onFsCall, recorded, rowsIn } = await import("./merge-pair.js");
const { sampleArchive, exitLimits } = await import("../archive/sample-archive.js");
const { sayPartWayMerges } = await import("../archive/merge-marks.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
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

  async next() {
    const start = async () => {
      const recovered = await sampleArchive.recoverExitRows();
      await sayPartWayMerges().catch(() => undefined);
      return recovered;
    };
    const recovered = await start();
    const mid = await rows();
    const here = (await serviceTimelineStore.get("a")) !== null; // gone, the merge had finished but for its mark
    const answer = here ? await merge("a", "t") : { status: 200 };
    await sampleArchive.flush();
    say({ recovered, mid, answer, rows: await rows(), marks: await marksOnDisk() });
  },
};

const [mode, ...args] = process.argv.slice(2);
await (modes[mode as keyof typeof modes] as (...a: string[]) => Promise<void>)(...args);
