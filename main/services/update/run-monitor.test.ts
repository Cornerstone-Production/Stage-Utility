import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ApplyWatchdog, isThisRunsResult, STALL_TIMEOUT_MS } from "./run-monitor.js";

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
