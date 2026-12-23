// shutdown-child.ts — run by shutdown.test.ts as its own process, with
// STAGE_UTILITY_DATA set to an empty temp dir. Holds a service's folder as a
// merge replacing its file would, forever, records rows into it, registers the
// shutdown server.ts registers, and says READY. The test then sends SIGTERM.

const { sampleArchive, exitLimits } = await import("../archive/sample-archive.js");
const { serviceDirName, serviceDirPath } = await import("../archive/archive-paths.js");
const { exitOnSignals } = await import("../shutdown.js");
const path = await import("node:path");

exitLimits.waitMs = 200; // each step of the way out; the default is 3 s

const ctx = { serviceKey: "shutdown-child", serviceDate: "2026-12-20" };
sampleArchive.recordAttendance(ctx, { attendance: 1 });
await sampleArchive.flush();
// A merge stuck replacing attendance.csv: it never comes back.
void sampleArchive
  .withHold([serviceDirName(ctx.serviceKey, ctx.serviceDate)], async () => {
    sampleArchive.beginWrite(path.join(serviceDirPath(ctx.serviceKey, ctx.serviceDate), "attendance.csv"));
    await new Promise(() => {});
  })
  .catch(() => undefined);
for (let n = 2; n <= 4; n++) sampleArchive.recordAttendance(ctx, { attendance: n });

exitOnSignals(async () => {});
console.log("READY");
setInterval(() => {}, 60_000);
