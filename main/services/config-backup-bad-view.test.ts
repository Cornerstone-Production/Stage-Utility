// A box that already holds a view a save would refuse, as an import before
// views were checked could leave one: its backups are taken, the view on disk is
// never touched by them, the log names it, and a restore of that backup lands,
// leaving out or cleaning only what it must, each on a [config-snapshot] line.
// Every id and name is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("su-backup-bad-view-", { home: true });

// On disk before any store module loads, as on a box that has run for a while.
const VIEWS = [
  { id: "v-1", name: "Main", kind: "custom", createdAt: "" },
  { id: "v-2", name: "Odd kind", kind: "wall", createdAt: "" },
  { id: "v-3", name: "Odd surface", kind: "custom", createdAt: "", surface: 5 },
];
const VIEWS_FILE = path.join(TMP, "views.json");
fs.writeFileSync(VIEWS_FILE, JSON.stringify(VIEWS, null, 2));
const before = fs.readFileSync(VIEWS_FILE);

const { configSnapshot } = await import("./config-snapshot.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

describe("a box already holding a view a save would refuse", () => {
  it("names it at start-up, backs up with views.json untouched, and the backup restores", async (t) => {
    const lines = captureConsole(t, "warn");

    // Start-up names each bad field, worded as what a restore would do.
    assert.deepEqual(await configSnapshot.checkOnDisk(), []);
    assert.ok(lines.some((l) => l.includes(`stored view "Odd kind"'s kind was "wall"`)), lines.join("\n"));
    assert.ok(lines.some((l) => l.includes(`stored view "Odd surface"'s surface was 5`)), lines.join("\n"));

    const snapshot = await configSnapshot.build();
    assert.deepEqual(snapshot.files["views.json"], VIEWS, "the backup does not carry views.json as it is");
    assert.ok(fs.readFileSync(VIEWS_FILE).equals(before), "taking a backup changed views.json");

    lines.length = 0;
    await configSnapshot.apply(structuredClone(snapshot));
    const restoreLines = lines.filter((l) => l.startsWith("[config-snapshot] restore:"));
    assert.deepEqual(restoreLines, [
      `[config-snapshot] restore: view "Odd kind"'s kind was "wall"; not a kind this app has; the view left out`,
      `[config-snapshot] restore: view "Odd surface"'s surface was 5; dropped back to its default`,
    ]);
    const restored = JSON.parse(fs.readFileSync(VIEWS_FILE, "utf8")) as unknown;
    assert.deepEqual(restored, [VIEWS[0], { id: "v-3", name: "Odd surface", kind: "custom", createdAt: "" }]);
  });
});
