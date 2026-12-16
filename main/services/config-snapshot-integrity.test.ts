// A backup carries every store or is refused, a restore lands whole or not at
// all, and the saved-snapshot list survives a stray file.
//
// Each case below was proven against beta before its fix: a notes.json that did
// not parse was left out of a backup that reported success; a restore whose
// second file failed left the first one restored on a box that kept serving; a
// floor of 1e300 or an id near 2^53 was restored as it came, and the allocator's
// collision walk (n++ on a number past 2^53 does nothing) then hung the event
// loop on the second Add; two `{}` files in the snapshots folder made the list
// throw; and screen bindings in a bundle without settings.json were dropped with
// nothing said.
//
// The hang is never driven in-process: a synchronous infinite loop would wedge
// the test runner. The cases assert on what a restore writes instead.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { captureConsole } from "./fixtures/capture-console.js";
import { failRenames, tearing } from "./fixtures/tear-writes.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("config-snapshot-integrity-", { home: true });

const { configSnapshot } = await import("./config-snapshot.js");
const { livePoller } = await import("./live-poller.js");
const { stageController } = await import("./stage-controller.js");

const at = (name: string) => path.join(TMP, name);
const read = (name: string) => fsp.readFile(at(name), "utf8");
const exists = (name: string) => fsp.access(at(name)).then(() => true, () => false);

function snapshotOf(files: Record<string, unknown>) {
  return { kind: "stage-utility-config", version: 1, createdAt: "2026-07-26T00:00:00.000Z", files };
}

/** A restore pauses the background writers and only a failed one resumes them;
 *  stop whatever a successful one left, so the file's process can end. */
function quiet() {
  livePoller.stop();
  const c = stageController as unknown as Record<string, ReturnType<typeof setInterval> | null>;
  for (const k of ["autoRefreshTimer", "updateCheckTimer"]) {
    if (c[k]) clearInterval(c[k]!);
    c[k] = null;
  }
}

/** Every file the tests write, removed after each. */
const WRITTEN = ["notes.json", "rosstalk-settings.json", "saved-colors.json", "settings.json", "views.json", "kiosk-devices.json"];

afterEach(async () => {
  quiet();
  for (const f of WRITTEN) await fsp.rm(at(f), { recursive: true, force: true });
  await fsp.rm(at("snapshots"), { recursive: true, force: true });
});

describe("a backup", () => {
  it("is refused, naming the file, when a config store does not parse", async (t) => {
    const lines = captureConsole(t, "warn");
    await fsp.writeFile(at("notes.json"), '{"secret-ish": PLAINTEXT', "utf8");
    await assert.rejects(
      () => configSnapshot.build(),
      (err: Error) => {
        assert.match(err.message, /notes\.json does not parse/, "the refusal must name the file");
        assert.doesNotMatch(err.message, /PLAINTEXT/, "the refusal quoted the file's text");
        return true;
      },
      "a backup that leaves out a store must not report success",
    );
    assert.ok(!lines.some((l) => l.includes("PLAINTEXT")), "a log line quoted the file's text");
  });

  it("still carries a store that parses", async () => {
    await fsp.writeFile(at("notes.json"), "{}", "utf8");
    const b = await configSnapshot.build();
    assert.deepEqual(b.files["notes.json"], {});
  });

  it("is reported by the boot check as a failure when a store does not parse", async () => {
    await fsp.writeFile(at("notes.json"), "{", "utf8");
    const failures = await configSnapshot.checkOnDisk();
    assert.ok(failures.some((f) => f.startsWith("notes.json:")), `notes.json was not reported: ${failures.join("; ")}`);
  });
});

