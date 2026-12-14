// A restore never refuses a backup over one bad slot. The slot is restored as
// the backup holds it, one [config-snapshot] line names it, and every reader
// skips it (see slot-boot.test.ts for the boot that follows). Every id and name
// is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-slot-restore-", { home: true });

const { configSnapshot } = await import("./config-snapshot.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

const good = { id: "s-good", channel: "01", order: 0, link: { kind: "static", label: "Pastor", color: "#334455" } };
const badPerson = { id: "s-bad", channel: "02", order: 1, link: { kind: "pco", matchBy: "person", personId: 5 } };
const SLOTS = {
  version: 4,
  boards: { "b-1": { name: "Wall", columnWidthIn: null, createdAt: "" } },
  defaults: { "b-1": { "100": [good, badPerson, null] } },
  overrides: {},
};
const PRESETS = [{ id: "p-1", name: "Kept", slots: [good, null], createdAt: "2026-12-14T00:00:00.000Z" }];

describe("a restore holding a slot no reader can use", () => {
  it("restores every file whole, and names each bad slot on one line", async (t) => {
    const lines = captureConsole(t, "warn");
    const applied = await configSnapshot.apply({
      kind: "stage-utility-config",
      version: 1,
      createdAt: "2026-12-14T00:00:00.000Z",
      files: { "slots.json": SLOTS, "presets.json": PRESETS },
    });
    assert.ok(applied.includes("slots.json") && applied.includes("presets.json"), `restored: ${applied.join(", ")}`);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(TMP, "slots.json"), "utf8")), SLOTS);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(TMP, "presets.json"), "utf8")), PRESETS);
    const said = lines.filter((l) => l.startsWith("[config-snapshot] restore: slot"));
    assert.equal(said.length, 3, said.join("\n") || lines.join("\n"));
    assert.ok(said.some((l) => l.includes("link.personId must be text")), said.join("\n"));
  });
});
