// The legacy data-dir migration copies an older data dir forward into a target
// with no settings.json. Such a target can still hold files of its own, a
// secrets.bin and its encryption.key above all; cpSync over the whole dir
// replaced them, and the target's saved credentials could no longer be read.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { captureConsoleDuring } from "./fixtures/capture-console.js";

const top = mkdtempSync(path.join(tmpdir(), "stage-app-paths-legacy-"));
after(() => rmSync(top, { recursive: true, force: true }));

const { migrateLegacyData, withoutDataDir } = await import("./app-paths.js");

let n = 0;
let source = "";
let target = "";

/** A legacy dir beside the target, holding a whole install. */
beforeEach(() => {
  const parent = path.join(top, `case-${n++}`);
  source = path.join(parent, ".stage-display");
  target = path.join(parent, ".stage-utility");
  mkdirSync(path.join(source, "photo-cache"), { recursive: true });
  for (const [name, text] of [
    ["settings.json", "{}"],
    ["slots.json", "[]"],
    ["secrets.bin", "legacy secrets"],
    ["encryption.key", "legacy key"],
    ["photo-cache/a.jpg", "legacy a"],
    ["photo-cache/b.jpg", "legacy b"],
  ]) {
    writeFileSync(path.join(source, name), text);
  }
});

function holds(name: string): string | null {
  const file = path.join(target, name);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

function migrate(): string[] {
  return captureConsoleDuring(["log", "warn", "error"], () => migrateLegacyData(target));
}

describe("the legacy data-dir migration", () => {
  test("into a target with nothing, copies everything", () => {
    migrate();
    assert.deepEqual(
      ["settings.json", "slots.json", "secrets.bin", "encryption.key", "photo-cache/a.jpg"].map(holds),
      ["{}", "[]", "legacy secrets", "legacy key", "legacy a"],
    );
  });

  test("keeps the target's own secrets.bin and key, copies the rest, and names each one kept", () => {
    mkdirSync(path.join(target, "photo-cache"), { recursive: true });
    writeFileSync(path.join(target, "secrets.bin"), "own secrets");
    writeFileSync(path.join(target, "encryption.key"), "own key");
    writeFileSync(path.join(target, "photo-cache/a.jpg"), "own a");
    const lines = migrate();
    assert.deepEqual(
      ["secrets.bin", "encryption.key", "photo-cache/a.jpg", "photo-cache/b.jpg", "settings.json", "slots.json"].map(holds),
      ["own secrets", "own key", "own a", "legacy b", "{}", "[]"],
    );
    const kept = lines.filter((l) => l.startsWith("[app-paths] kept")).sort();
    assert.deepEqual(
      kept.map((l) => l.split(" ")[2]),
      ["encryption.key", path.join("photo-cache", "a.jpg"), "secrets.bin"].sort(),
    );
  });

  test("copies neither half of the pair when the target holds only one", () => {
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, "encryption.key"), "own key");
    const lines = migrate();
    assert.equal(holds("encryption.key"), "own key");
    assert.equal(holds("secrets.bin"), null, "the legacy secrets.bin cannot be read with this key");
    assert.equal(holds("settings.json"), "{}");
    assert.ok(lines.some((l) => l.startsWith("[app-paths] did not copy secrets.bin")), lines.join("\n"));
  });

  test("a copy that fails part-way lands nothing, and the next start copies the pair", (t) => {
    // Unreadable to the copy, as a permissions mix-up or a failing disk leaves it.
    // slots.json: after settings.json and the pair in name order, which is
    // the order a copy that does not stage reaches them on macOS.
    chmodSync(path.join(source, "slots.json"), 0o000);
    t.after(() => chmodSync(path.join(source, "slots.json"), 0o600));
    let failed: unknown = null;
    const lines = captureConsoleDuring(["log", "warn", "error"], () => {
      failed = migrateLegacyData(target);
    });
    assert.deepEqual(["settings.json", "secrets.bin", "encryption.key"].map(holds), [null, null, null], "nothing landed");
    assert.ok(failed, "the failure is returned");
    assert.ok(lines.some((l) => l.includes("so the next start tries again")), lines.join("\n"));

    // That start ran on, on an empty data dir, and wrote what an empty start
    // writes: its own settings, slots, views and a key with nothing to encrypt.
    for (const [name, text] of [["settings.json", "boot settings"], ["slots.json", "boot slots"], ["views.json", "boot views"], ["encryption.key", "fresh key"]]) {
      writeFileSync(path.join(target, name), text);
    }
    chmodSync(path.join(source, "slots.json"), 0o600);
    assert.equal(migrateLegacyData(target), null);
    assert.deepEqual(
      ["settings.json", "slots.json", "secrets.bin", "encryption.key", "photo-cache/b.jpg", "views.json"].map(holds),
      ["{}", "[]", "legacy secrets", "legacy key", "legacy b", "boot views"],
    );
    const aside = readdirSync(target).filter((f) => f.includes(".unused-")).sort();
    assert.deepEqual(aside.map((f) => f.split(".unused-")[0]), ["encryption.key", "settings.json", "slots.json"], "what that start made is kept beside it");
    assert.equal(holds(aside[0]!), "fresh key");
    assert.deepEqual(readdirSync(target).filter((f) => f.startsWith(".legacy-migration")), [], "no staging or marker left");
  });

  test("a retry still keeps what the target held before the first try", (t) => {
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, "secrets.bin"), "own secrets");
    writeFileSync(path.join(target, "encryption.key"), "own key");
    chmodSync(path.join(source, "slots.json"), 0o000);
    t.after(() => chmodSync(path.join(source, "slots.json"), 0o600));
    assert.ok(captureConsoleDuring(["log", "warn", "error"], () => migrateLegacyData(target)));
    chmodSync(path.join(source, "slots.json"), 0o600);
    migrate();
    assert.deepEqual(["secrets.bin", "encryption.key", "settings.json"].map(holds), ["own secrets", "own key", "{}"]);
    assert.deepEqual(readdirSync(target).filter((f) => f.includes(".unused-")), []);
  });

  test("a source folder where the target has a file is kept out whole", () => {
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, "photo-cache"), "a file");
    const lines = migrate();
    assert.equal(holds("photo-cache"), "a file");
    assert.equal(holds("settings.json"), "{}");
    assert.ok(lines.some((l) => l.startsWith("[app-paths] kept photo-cache")), lines.join("\n"));
  });

  test("a finished migration is not run again", () => {
    migrate();
    writeFileSync(path.join(target, "slots.json"), "[1]");
    rmSync(path.join(target, "photo-cache"), { recursive: true });
    migrate();
    assert.equal(holds("slots.json"), "[1]");
    assert.equal(holds("photo-cache/a.jpg"), null);
  });
});

describe("withoutDataDir", () => {
  test("takes out a real path that holds the configured one whole, not cut in two", () => {
    // /tmp/x is /private/tmp/x on macOS: the real path holds the configured one.
    // Built here so Linux, with no such link, sees the same shape.
    const base = realpathSync(mkdtempSync(path.join(top, "real-")));
    const configured = path.join(base, "x");
    const real = path.join(base, "P" + base, "x");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, configured);
    assert.equal(realpathSync(configured), real);
    assert.ok(real.includes(configured));

    assert.equal(withoutDataDir(`could not open ${path.join(real, "d", "f.json")}`, configured), `could not open ${path.join("d", "f.json")}`);
    assert.equal(withoutDataDir(`could not open ${path.join(configured, "d", "f.json")}`, configured), `could not open ${path.join("d", "f.json")}`);
    assert.equal(withoutDataDir(`in ${real}`, configured), "in Stage Utility's data folder");
  });
});
