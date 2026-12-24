// shutdown-child.ts — run by shutdown.test.ts as its own process, with
// STAGE_UTILITY_DATA set to an empty temp dir. Records a row, then holds the
// service's folder as a merge would, forever, records three rows into it,
// registers the shutdown server.ts registers, and says READY. The test then
// sends SIGTERM.
//
// Set by the test, each optional:
//   CHILD_HOLD          "beside" (default): the merge is replacing attendance.csv;
//                       "open": it is still reading, before its first write.
//   CHILD_HOLD_WAIT_MS  exitLimits.holdWaitMs; the real one when unset. The
//                       write limits are never changed here.
//   CHILD_APPEND_MS     each append from READY on takes this long; "never": an
//                       append never returns, a disk that does not answer.
//   CHILD_STOP          "hang": the services' stop() never returns; "throw": it
//                       throws. Either way it prints STOP CALLED first.
//   CHILD_LAUNCHCTL     the stand-in launchctl a restart's kick runs, and
//   CHILD_HELPER_PID_FILE where it writes the kick's pid (launchctl-stub.ts).
//   CHILD_EXIT          what SIGUSR2 does: "restart", exitForRestart as the
//                       updater calls it; "crash", an uncaught exception
//                       with exitOnCrash registered as server.ts registers it.
//   CHILD_LATE_MS       stop() records a fifth row this many ms after it is
//                       called, as a baptism press during the way out would.
//   CHILD_BREAK         something in the archive's own way out throws:
//                       "listener", a reader told of written held rows;
//                       "settle", settleForExit itself; "wayout", the way
//                       out's last line, so wayOut() itself rejects.

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const { sampleArchive, exitLimits } = await import("../archive/sample-archive.js");
const { serviceDirName, serviceDirPath } = await import("../archive/archive-paths.js");
const { exitOnSignals } = await import("../shutdown.js");
const { exitForRestart, exitOnCrash } = await import("../update/relaunch.js");
const path = await import("node:path");

const env = process.env;
if (env.CHILD_HOLD_WAIT_MS) exitLimits.holdWaitMs = Number(env.CHILD_HOLD_WAIT_MS);

const ctx = { serviceKey: "shutdown-child", serviceDate: "2026-12-20" };
sampleArchive.recordAttendance(ctx, { attendance: 1 });
await sampleArchive.flush();

if (env.CHILD_APPEND_MS) {
  const real = fsp.appendFile;
  const ms = env.CHILD_APPEND_MS;
  (fsp as { appendFile: unknown }).appendFile = async (...args: Parameters<typeof real>) => {
    if (ms === "never") return new Promise<void>(() => {});
    await new Promise((resolve) => setTimeout(resolve, Number(ms)));
    return real(...args);
  };
  syncBuiltinESMExports();
}

// A merge that never comes back: stuck replacing attendance.csv, or still reading.
void sampleArchive
  .withHold([serviceDirName(ctx.serviceKey, ctx.serviceDate)], async () => {
    if (env.CHILD_HOLD !== "open") sampleArchive.beginWrite(path.join(serviceDirPath(ctx.serviceKey, ctx.serviceDate), "attendance.csv"));
    await new Promise(() => {});
  })
  .catch(() => undefined);
for (let n = 2; n <= 4; n++) sampleArchive.recordAttendance(ctx, { attendance: n });

if (env.CHILD_BREAK === "listener") {
  sampleArchive.onHeldRowsWritten(() => {
    throw new Error("a listener that fails on purpose");
  });
}
if (env.CHILD_BREAK === "settle") {
  sampleArchive.settleForExit = () => {
    throw new Error("a settle that fails on purpose");
  };
}
if (env.CHILD_BREAK === "wayout") {
  const log = console.log.bind(console);
  console.log = (...a: unknown[]) => {
    if (String(a[0]).startsWith("[server] shutdown complete")) throw new Error("a way out that fails on purpose");
    log(...a);
  };
}
// As server.ts registers it, so a rejection is not what ends the process.
process.on("unhandledRejection", (reason) => console.error("[server] unhandled rejection (kept running):", String(reason)));

exitOnCrash();
exitOnSignals(async () => {
  console.log("STOP CALLED");
  if (env.CHILD_LATE_MS) setTimeout(() => sampleArchive.recordAttendance(ctx, { attendance: 5 }), Number(env.CHILD_LATE_MS));
  if (env.CHILD_STOP === "hang") await new Promise(() => {});
  if (env.CHILD_STOP === "throw") throw new Error("a stop that fails on purpose");
});
process.on("SIGUSR2", () => {
  // CHILD_LAUNCHCTL: the stand-in launchctl the kick runs (fixtures/launchctl-stub.ts),
  // and CHILD_HELPER_PID_FILE where the kick's pid goes, so the test can wait for it.
  if (env.CHILD_EXIT === "restart") {
    exitForRestart(600, 0, env.CHILD_LAUNCHCTL
      ? {
          launchctl: env.CHILD_LAUNCHCTL,
          spawn: (command, args, options) => {
            const helper = spawn(command, args, options);
            if (env.CHILD_HELPER_PID_FILE) writeFileSync(env.CHILD_HELPER_PID_FILE, String(helper.pid));
            return helper;
          },
        }
      : {});
  }
  if (env.CHILD_EXIT === "crash") {
    setTimeout(() => {
      throw new Error("a crash on purpose");
    });
  }
});
console.log("READY");
setInterval(() => {}, 60_000);
