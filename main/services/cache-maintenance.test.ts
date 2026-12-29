// One prune failing does not skip the others, and the run says which one failed.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";

import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const dataDir = tempDataDir("su-maint-isolation-");
// After the data directory is set: the modules read it.
const { cacheMaintenance } = await import("./cache-maintenance.js");

describe("cache maintenance isolation", () => {
  it("runs the other prunes when the first throws, and names it once", async (t) => {
    const said = recordConsole(t);
    // A file where the photo cache directory goes: its mkdir throws.
    await fs.mkdir(path.join(dataDir, "cache"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "cache", "photos"), "not a directory");
    // Two later prunes' work, to prove they still ran.
    const root = path.join(dataDir, "cache", "output-helper");
    await fs.mkdir(path.join(root, "0.0.1"), { recursive: true });
    await fs.writeFile(path.join(root, "0.0.1", "old.zip"), "old");
    const history = path.join(dataDir, "resi-history");
    await fs.mkdir(history);
    await fs.writeFile(path.join(history, "2020-01-05.csv"), "at\n");
    await fs.utimes(path.join(history, "2020-01-05.csv"), 0, 0);

    const failed = await cacheMaintenance.runOnce();

    assert.deepEqual(failed, ["photos"]);
    assert.deepEqual(await fs.readdir(root), []);
    assert.deepEqual(await fs.readdir(history), []);
    const lines = said.text("log", "warn", "error");
    const failedLines = lines.filter((l) => l.startsWith("[cache-maintenance]") && l.includes("prune failed"));
    assert.equal(failedLines.length, 1, lines.join("\n"));
    assert.match(failedLines[0]!, /a prune failed, the others still ran: photos/);
  });
});
