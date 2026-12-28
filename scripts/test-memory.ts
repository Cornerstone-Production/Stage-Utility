// test-memory.ts — stops a test file whose process passes 3 GB of memory, and names it.
//
// scripts/test-reads.ts starts it in every test file's process. A test that runs away blocks
// its own thread, so no timer there fires, and most of what it takes can sit outside the heap
// that --max-old-space-size caps. So a thread beside it reads what the whole process holds,
// four times a second. Past the limit it writes the reason where scripts/run-tests.ts looks
// for what test-reads.ts found, which fails the run, and ends the process.
// STAGE_UTILITY_TEST_MEMORY_MB sets another limit.

import * as path from "node:path";
import { Worker } from "node:worker_threads";

/** The hungriest test file, build-inputs.test.ts, takes 1.3 GB in a full run. */
const LIMIT_MB = Number(process.env["STAGE_UTILITY_TEST_MEMORY_MB"]) || 3072;

const WATCH = `
const { workerData: w } = require("node:worker_threads");
setInterval(() => {
  if (process.memoryUsage.rss() < w.limitMb * 1048576) return;
  // Ended even if the report cannot be written: the runner still fails a file whose process was killed.
  try {
    require("node:fs").writeFileSync(w.file, w.test + " passed " + w.limitMb + " MB of memory and was stopped\\n");
  } finally {
    process.kill(process.pid, "SIGKILL");
  }
}, 250);
`;

/** Watch this process, which runs `test`, reporting into the directory `out`. */
export function limitMemory(test: string, out: string): void {
  // None of the process's own flags: they would load the test preloads into the thread.
  const watcher = new Worker(WATCH, {
    eval: true,
    execArgv: [],
    workerData: { test, limitMb: LIMIT_MB, file: path.join(out, `${process.pid}-memory.txt`) },
  });
  // It never keeps a finished test file's process running.
  watcher.unref();
}
