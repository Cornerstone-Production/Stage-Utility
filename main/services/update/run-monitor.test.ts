import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { getUserDataPath } from "../app-paths.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { ApplyWatchdog, isThisRunsResult, RunMonitor, STALL_TIMEOUT_MS } from "./run-monitor.js";

// The bug: an apply that dies without writing a result file leaves the UI on
// "Downloading update… 20%" indefinitely. Watched happen on a real box — the
// script's working directory was deleted underneath it, every remaining command
// failed, and nothing reported. A reload did not help: the phase itself still
// said an update was running.

const T0 = 1_700_000_000_000;
const MIN = 60_000;

describe("ApplyWatchdog", () => {
  it("says nothing is wrong before an apply starts", () => {
    const w = new ApplyWatchdog();
    // Never begun: an idle server must not declare a stall it is not having.
    assert.equal(w.stalled(T0 + 10 * STALL_TIMEOUT_MS), false);
  });

  it("declares a silent run dead once the timeout passes", () => {
    const w = new ApplyWatchdog();
    w.touch(T0);
    assert.equal(w.stalled(T0 + STALL_TIMEOUT_MS - 1), false, "not one millisecond early");
    assert.equal(w.stalled(T0 + STALL_TIMEOUT_MS), true);
  });

  it("a slow but LIVE update is never declared dead", () => {
    // A church DSL line downloading 128 MB is not a failure. Only silence is.
    const w = new ApplyWatchdog();
    w.touch(T0);
    let now = T0;
    for (let i = 0; i < 12; i++) {
      now += 9 * MIN; // just inside the window, repeatedly
      assert.equal(w.stalled(now), false, `still writing at minute ${(now - T0) / MIN}`);
      w.touch(now);
    }
    // Over an hour and a half of real work, never falsely killed.
    assert.ok(now - T0 > 90 * MIN);
  });

  it("the clock runs from the last sign of life, not from the start", () => {
    const w = new ApplyWatchdog();
    w.touch(T0);
    w.touch(T0 + 30 * MIN);
    assert.equal(w.stalled(T0 + 35 * MIN), false, "5 minutes of silence is not a stall");
    assert.equal(w.stalled(T0 + 41 * MIN), true, "11 minutes after the last write is");
  });

  it("stops watching once the run ends, so a finished apply cannot stall later", () => {
    const w = new ApplyWatchdog();
    w.touch(T0);
    w.end();
    assert.equal(w.stalled(T0 + 10 * STALL_TIMEOUT_MS), false);
  });

  it("reports the silence in minutes, for the operator-facing message", () => {
    const w = new ApplyWatchdog();
    w.touch(T0);
    assert.equal(w.silentFor(T0 + 1 * MIN), "1 minute");
    assert.equal(w.silentFor(T0 + 12 * MIN), "12 minutes");
  });
});

// Windows PowerShell 5.1's `Set-Content -Encoding utf8` writes a UTF-8 byte-order
// mark (PowerShell 7 does not), and JSON.parse throws on the leading U+FEFF. The
// server then never read the result of an update that had finished, and waited
// out the ten-minute stall timeout. Only a unit test reproduces it: pwsh 7, which
// CI and dev machines run, never writes the mark.
describe("RunMonitor reading files PowerShell wrote", () => {
  const dir = tempDataDir("run-monitor-bom-");
  const monitor = new RunMonitor({
    run: () => ({ phase: "idle", step: null }),
    set: () => {},
    broadcast: () => {},
    restartPending: () => false,
  });
  const BOM = "\uFEFF";

  it("reads a result file that starts with a byte-order mark", () => {
    const body = JSON.stringify({ ok: true, finishedAt: "2026-01-01T00:00:00.0000000Z", log: "done" });
    fs.writeFileSync(path.join(dir, "update-result.json"), BOM + body, "utf8");
    assert.deepEqual(monitor.readResult(), {
      ok: true,
      finishedAt: "2026-01-01T00:00:00.0000000Z",
      log: "done",
    });
  });

  it("reads a progress file that starts with a byte-order mark", () => {
    fs.writeFileSync(
      path.join(dir, "update-progress.json"),
      BOM + JSON.stringify({ step: "build", at: "2026-01-01T00:00:00Z" }),
      "utf8",
    );
    const m = monitor as unknown as { readProgressStep(): string | null };
    assert.equal(m.readProgressStep(), "build");
    fs.writeFileSync(path.join(dir, "update-progress.json"), '{"step":"pages"}');
    assert.equal(m.readProgressStep(), "pages");
    fs.writeFileSync(path.join(dir, "update-progress.json"), '{"step":"a later version\'s step"}');
    assert.equal(m.readProgressStep(), null, "one this server does not know moves nothing");
  });
});

// The result reaches every client in GET /api/update/status and each update:status
// broadcast. Its log is the tail of git's and npm's output, which names files on the
// server, and a field of the wrong type (a hand-edited or damaged file) threw in the
// Advanced page's render, which splits the log by line.
describe("RunMonitor reading a result for the status", () => {
  const monitor = new RunMonitor({
    run: () => ({ phase: "idle", step: null }),
    set: () => {},
    broadcast: () => {},
    restartPending: () => false,
  });
  // The data dir the first read fixed for this process (the describe above sets it).
  const dir = () => getUserDataPath();
  const read = (body: unknown) => {
    fs.writeFileSync(path.join(dir(), "update-result.json"), JSON.stringify(body));
    return monitor.readResult();
  };

  it("takes each field only as its own type", () => {
    assert.deepEqual(read({ ok: false, finishedAt: 7, log: 5 }), { ok: false, finishedAt: "", log: null });
    assert.deepEqual(read({ ok: false, finishedAt: "2026-12-21T15:00:07Z", log: ["a"] }), { ok: false, finishedAt: "2026-12-21T15:00:07Z", log: null });
    assert.equal(read({ ok: "false", log: "x" }), null, "no verdict, no result");
    assert.equal(read(["ok", true]), null);
  });

  it("names no file on the server, and keeps the lines the page shows", () => {
    const log = [
      "[update] npm ci --include=dev",
      "npm error path /home/pi/stage-utility/node_modules/sharp",
      `npm error A complete log of this run can be found in: ${path.join(dir(), "npm-debug.log")}`,
      "[update] npm ci failed",
    ].join("\n");
    const got = read({ ok: false, finishedAt: "2026-12-21T15:00:07Z", log })?.log ?? "";
    assert.doesNotMatch(got, /\/home\/pi/);
    assert.ok(!got.includes(dir()), got);
    assert.equal(got.split("\n").length, 4, "one line each, as the page reads them");
    assert.equal(got.split("\n").at(-1), "[update] npm ci failed");
  });
});

describe("isThisRunsResult", () => {
  // The shell writers stamp whole seconds. A download refused at once fails
  // inside the second the run started in, so its stamp is before the start to
  // the millisecond; read that way, the verdict was discarded and the operator
  // waited out the ten-minute stall for a run that had already said why.
  const started = Date.parse("2026-12-21T15:00:07.640Z");

  it("takes a result stamped in the second the run started", () => {
    assert.equal(isThisRunsResult("2026-12-21T15:00:07Z", started), true);
  });

  it("takes a later one", () => {
    assert.equal(isThisRunsResult("2026-12-21T15:00:08Z", started), true);
    assert.equal(isThisRunsResult("2026-12-21T15:00:07.900Z", started), true);
  });

  it("refuses one from an earlier second, and one with no stamp", () => {
    assert.equal(isThisRunsResult("2026-12-21T15:00:06Z", started), false);
    assert.equal(isThisRunsResult("", started), false);
    assert.equal(isThisRunsResult("not a date", started), false);
  });
});
