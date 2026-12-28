// The periodic cache maintenance prunes the Mac output helper's cache too, so an
// update's old zips go at startup even when nobody asks for the helper again.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";

import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { until } from "./fixtures/within.js";

const dataDir = tempDataDir("su-maint-");
// After the data directory is set: the modules read it.
const { cacheMaintenance } = await import("./cache-maintenance.js");
const { pkgVersion } = await import("./updater.js");

describe("cache maintenance", () => {
  it("removes the output helper's old versions shortly after startup, and keeps the running one", async (t) => {
    const said = recordConsole(t);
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
      // this one. The line comes after the last delete: a wait for one folder to be
      // left would end before the running version was deleted too.
      await until(() => said.matching("[output-helper] removed older cached releases").length > 0, "the output helper's prune to finish", 30_000);
      assert.deepEqual(await fs.readdir(root), [pkgVersion()]);
      assert.deepEqual(await fs.readdir(path.join(root, pkgVersion())), ["keep"]);
    } finally {
      cacheMaintenance.stop();
    }
  });
});
