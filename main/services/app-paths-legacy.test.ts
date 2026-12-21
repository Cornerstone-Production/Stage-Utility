// The legacy data-dir migration copies an older data dir forward into a target
// with no settings.json. Such a target can still hold files of its own, a
// secrets.bin and its encryption.key above all; cpSync over the whole dir
// replaced them, and the target's saved credentials could no longer be read.

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { captureConsoleDuring } from "./fixtures/capture-console.js";

const top = mkdtempSync(path.join(tmpdir(), "stage-app-paths-legacy-"));
after(() => rmSync(top, { recursive: true, force: true }));

const { migrateLegacyData } = await import("./app-paths.js");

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
});
