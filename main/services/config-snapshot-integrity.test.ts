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

describe("a restore that fails part-way", () => {
  // Not canonically formatted, so a rollback that rewrites the parsed value
  // instead of the exact bytes shows up.
  const PRIOR = '{ "simulate":false }  \n';
  const BUNDLE = snapshotOf({ "rosstalk-settings.json": { simulate: true }, "saved-colors.json": ["#ff0000"] });

  beforeEach(async () => {
    await fsp.writeFile(at("rosstalk-settings.json"), PRIOR, "utf8");
  });

  it("changes nothing when a later file's place is taken by a directory", async () => {
    await fsp.mkdir(at("saved-colors.json"));
    await assert.rejects(() => configSnapshot.apply(BUNDLE));
    assert.equal(await read("rosstalk-settings.json"), PRIOR, "the first file was restored though the restore failed");
  });

  it("changes nothing when writing a later file fails", async () => {
    await tearing(
      (f) => path.basename(f).startsWith(".saved-colors.json"),
      async () => {
        await assert.rejects(() => configSnapshot.apply(BUNDLE), /ENOSPC|saved-colors\.json/);
      },
    );
    assert.equal(await read("rosstalk-settings.json"), PRIOR, "the first file was restored though the restore failed");
    assert.equal(await exists("saved-colors.json"), false);
    const left = (await fsp.readdir(TMP)).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(left, [], "scratch files were left in the data folder");
  });

  it("puts back the exact bytes of every file it had already replaced, and removes one it created", async (t) => {
    const lines = captureConsole(t, "warn", "error", "log");
    // The second rename into place fails: the first file has really been replaced.
    await failRenames(
      (to) => path.basename(to) === "saved-colors.json",
      async () => {
        await assert.rejects(
          () => configSnapshot.apply(snapshotOf({ "rosstalk-settings.json": { simulate: true }, "notes.json": {}, "saved-colors.json": ["#ff0000"] })),
          (err: Error & { status?: number }) => {
            assert.match(err.message, /put back/);
            assert.equal(err.status, 503);
            return true;
          },
        );
      },
    );
    assert.equal(await read("rosstalk-settings.json"), PRIOR, "the replaced file was not put back byte for byte");
    assert.equal(await exists("notes.json"), false, "a file the restore created was left behind");
    assert.equal(await exists("saved-colors.json"), false);
    assert.ok(lines.some((l) => l.startsWith("[config-snapshot]") && l.includes("rolled back")), `no [config-snapshot] line said so: ${lines.join(" | ")}`);
  });

  it("does not report a file it never replaced as one it could not put back", async () => {
    // The first rename fails, and every rename onto that file with it: a rewrite of
    // bytes that never left would fail too, and say the file holds the backup's.
    await failRenames(
      (to) => path.basename(to) === "rosstalk-settings.json",
      async () => {
        await assert.rejects(() => configSnapshot.apply(BUNDLE), (err: Error) => {
          assert.match(err.message, /every file it had replaced was put back/);
          assert.doesNotMatch(err.message, /could not be put back/);
          return true;
        });
      },
    );
    assert.equal(await read("rosstalk-settings.json"), PRIOR);
  });
});

