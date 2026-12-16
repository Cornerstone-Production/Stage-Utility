// The periodic cache maintenance prunes the Mac output helper's cache too, so an
// update's old zips go at startup even when nobody asks for the helper again.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";

import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const dataDir = tempDataDir("su-maint-");
// After the data directory is set: the modules read it.
const { cacheMaintenance } = await import("./cache-maintenance.js");
const { pkgVersion } = await import("./updater.js");

describe("cache maintenance", () => {
  it("removes the output helper's old versions shortly after startup, and keeps the running one", async (t) => {
    captureConsole(t, "log", "warn", "error");
    const root = path.join(dataDir, "cache", "output-helper");
    await fs.mkdir(path.join(root, pkgVersion()), { recursive: true });
    await fs.writeFile(path.join(root, pkgVersion(), "keep"), "x");
    await fs.mkdir(path.join(root, "0.0.1"), { recursive: true });
    await fs.writeFile(path.join(root, "0.0.1", "StageUtilityOutput-arm64.zip"), "old");

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    cacheMaintenance.start();
    t.mock.timers.tick(30_000);
    try {
      // runOnce is not awaited by the timer, and it prunes four other caches before
      // this one, each a real disk round trip. Wait for the effect against the wall
      // clock (mocked timers leave Date.now alone): a count of event-loop turns runs
      // out in milliseconds when a loaded machine is slow to answer the disk.
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && (await fs.readdir(root)).length > 1) await new Promise((r) => setImmediate(r));
      assert.deepEqual(await fs.readdir(root), [pkgVersion()]);
      assert.deepEqual(await fs.readdir(path.join(root, pkgVersion())), ["keep"]);
    } finally {
      cacheMaintenance.stop();
    }
  });
});
