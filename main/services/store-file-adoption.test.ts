// Adopting a store's legacy file must never replace a current file that exists.
//
// The check and the move are two steps, and a writer outside this process (a
// restore, a hand copy) can put the current file down between them. The test opens
// that window on purpose: the current file appears the moment the look at it says
// it is absent.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, mock, test } from "node:test";

import { captureConsole } from "./fixtures/capture-console.js";
import { adoptLegacyStoreFile, resetStoreFileAdoptionForTests } from "./store-file-adoption.js";

const LEGACY = { filename: "old-things.json", logTag: "things" };

afterEach(() => {
  mock.restoreAll();
  syncBuiltinESMExports();
  resetStoreFileAdoptionForTests();
});

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "stage-utility-adopt-"));
}

describe("adopting a legacy store file", () => {
  test("moves it when the current file is absent", async (t) => {
    captureConsole(t, "log");
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, LEGACY.filename), "legacy");
    assert.equal(await adoptLegacyStoreFile(dir, "things.json", LEGACY), "moved");
    assert.equal(fs.readFileSync(path.join(dir, "things.json"), "utf8"), "legacy");
    assert.equal(fs.existsSync(path.join(dir, LEGACY.filename)), false, "the old file was left behind");
  });

  test("keeps a current file that lands after the look and before the move", async (t) => {
    captureConsole(t, "warn");
    const dir = tempDir();
    const to = path.join(dir, "things.json");
    fs.writeFileSync(path.join(dir, LEGACY.filename), "legacy");
    // The look at the current file answers "absent"; then somebody else writes it.
    const access = fsp.access;
    let landed = false;
    mock.method(fsp, "access", async (target: string, ...rest: unknown[]) => {
      try {
        return await (access as (...a: unknown[]) => Promise<void>)(target, ...rest);
      } catch (err) {
        if (target === to && !landed) {
          landed = true;
          fs.writeFileSync(to, "outside writer");
        }
        throw err;
      }
    });
    syncBuiltinESMExports();
    assert.equal(await adoptLegacyStoreFile(dir, "things.json", LEGACY), "kept-current", "moved the legacy file over a current one");
    assert.ok(landed, "the window was never opened, so this proves nothing");
    assert.equal(fs.readFileSync(to, "utf8"), "outside writer", "the legacy file replaced a current file that was written in the window");
    assert.equal(fs.readFileSync(path.join(dir, LEGACY.filename), "utf8"), "legacy", "the legacy file was touched");
  });
});
