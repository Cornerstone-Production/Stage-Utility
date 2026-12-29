// A restart refused mid-update must not consume the pending-restart marker.
//
// The guard sat BELOW the removal, so pressing Restart while an update was
// running deleted the marker and then threw. No restart happened, but
// isRestartPending() answered false from then on, so the UI stopped offering the
// restart the update was still waiting for — leaving a shell as the only way to
// finish applying it.

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-updater-", { home: true });

const { updater } = await import("./updater.js");

const MARKER = path.join(TMP, "update-restart-pending");
type Probe = { status: { phase: string; step?: string | null } };
const u = updater as unknown as Probe & { restart(): unknown; getStatus(): { restartPending: boolean; step: string | null; pages?: true } };

// A page from an earlier version, still open in a browser, looks each step up in the list it
// knows and fails to draw on any other.
it("tells a page an update is taking built pages beside a step every page knows", () => {
  const says = (phase: string, step: string | null) => {
    u.status = { ...u.status, phase, step };
    const s = u.getStatus();
    return { step: s.step, pages: s.pages };
  };
  assert.deepEqual(says("updating", "pages"), { step: "pull", pages: true });
  assert.deepEqual(says("updating", "pull"), { step: "pull", pages: undefined });
  assert.deepEqual(says("updating", "build"), { step: "build", pages: undefined });
  assert.deepEqual(says("idle", "pages"), { step: null, pages: undefined });
});

describe("restart while an update is running", () => {
  beforeEach(() => {
    fs.writeFileSync(MARKER, "");
    u.status = { ...u.status, phase: "updating", step: "install" };
  });

  it("refuses, and leaves the pending marker intact", () => {
    assert.throws(() => u.restart(), /already running/);
    assert.ok(fs.existsSync(MARKER), "the pending-restart marker was consumed by a refused restart");
  });

  it("still reports the restart as pending afterwards", () => {
    try {
      u.restart();
    } catch {
      /* expected */
    }
    assert.equal(u.getStatus().restartPending, true, "the UI would stop offering the restart");
  });

  it("consumes the marker when the restart is actually taken", () => {
    // restart() schedules a real process.exit once it commits. Test files are
    // process-isolated so it does not reach the other suites, but leaving a live
    // exit timer in a test is a trap for whoever runs this next.
    const realExit = process.exit;
    (process as unknown as { exit: unknown }).exit = () => undefined;
    try {
      u.status = { ...u.status, phase: "idle", step: null };
      u.restart();
      assert.equal(fs.existsSync(MARKER), false, "a taken restart should clear the marker");
    } finally {
      (process as unknown as { exit: unknown }).exit = realExit;
    }
  });
});
