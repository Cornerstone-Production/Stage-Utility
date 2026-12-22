import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import { test } from "node:test";
import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("update-log-");

const { logUpdateEvent, readUpdateLogTail, updateLogPath } = await import("./update-log.js");

test("an update line that cannot be written is reported once per outage, then recovered", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 8, 20, 15) });
  const lines = captureConsole(t, "error", "log");
  // A directory where the file should be: the append fails with EISDIR.
  fs.rmSync(updateLogPath(), { force: true });
  fs.mkdirSync(updateLogPath());
  try {
    logUpdateEvent("one");
    logUpdateEvent("two");
    logUpdateEvent("three");
  } finally {
    fs.rmdirSync(updateLogPath());
  }
  const said = lines.filter((l) => l.includes("[update-log] could not write update.log:"));
  assert.equal(said.length, 1, `once per outage: ${lines.join(" | ")}`);
  assert.match(said[0]!, /EISDIR/, "the cause is named");

  t.mock.timers.tick(3 * 60_000);
  logUpdateEvent("four");
  assert.match(readUpdateLogTail().join("\n"), /four/, "writes resume");
  assert.equal(
    lines.filter((l) => l.includes("[update-log] could not write update.log: recovered")).length,
    1,
    `no recovery line: ${lines.join(" | ")}`,
  );
});
