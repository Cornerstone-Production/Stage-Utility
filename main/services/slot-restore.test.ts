// A restore never refuses a backup over one bad slot. The slot is restored as
// the backup holds it, one [config-snapshot] line names it, and every reader
// skips it (see slot-boot.test.ts for the boot that follows). Every id and name
// is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it, beforeEach } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-slot-restore-", { home: true });

const { configSnapshot } = await import("./config-snapshot.js");
// A restore that lands holds its lock until the process exits; each test starts with none.
beforeEach(() => configSnapshot.resetRestoreLockForTests());

const { recordConsole } = await import("./fixtures/console-record.js");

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
    const heard = recordConsole(t);
    const applied = await configSnapshot.apply({
      kind: "stage-utility-config",
      version: 1,
      createdAt: "2026-12-14T00:00:00.000Z",
      files: { "slots.json": SLOTS, "presets.json": PRESETS },
    });
    assert.ok(applied.includes("slots.json") && applied.includes("presets.json"), `restored: ${applied.join(", ")}`);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(TMP, "slots.json"), "utf8")), SLOTS);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(TMP, "presets.json"), "utf8")), PRESETS);
    const lines = heard.text("warn");
    const said = lines.filter((l) => l.startsWith("[config-snapshot] restore: slot"));
    assert.equal(said.length, 3, said.join("\n") || lines.join("\n"));
    assert.ok(said.some((l) => l.includes("link.personId must be text")), said.join("\n"));
  });
});

describe("a restore holding a board name or width past what a save takes", () => {
  it("fits each one, names the field on one line, and restores the rest", async (t) => {
    const heard = recordConsole(t);
    const long = `Wall\nby the door ${"x".repeat(120)}`;
    const slots = {
      ...SLOTS,
      boards: {
        "b-1": { name: long, columnWidthIn: 96, createdAt: "" },
        "b-2": { name: "Fine", columnWidthIn: 12, createdAt: "" },
      },
    };
    const applied = await configSnapshot.apply({
      kind: "stage-utility-config",
      version: 1,
      createdAt: "2026-12-14T00:00:00.000Z",
      files: { "slots.json": slots },
    });
    assert.ok(applied.includes("slots.json"), `restored: ${applied.join(", ")}`);
    const boards = JSON.parse(await fs.readFile(path.join(TMP, "slots.json"), "utf8")).boards;
    assert.equal(boards["b-1"].columnWidthIn, 48);
    assert.equal(boards["b-1"].name.length, 80);
    assert.ok(boards["b-1"].name.startsWith("Wall by the door x"), boards["b-1"].name);
    assert.deepEqual(boards["b-2"], slots.boards["b-2"]);
    const lines = heard.text("warn");
    const said = lines.filter((l) => l.startsWith("[config-snapshot] restore: slot board b-1"));
    assert.equal(said.length, 2, said.join("\n") || lines.join("\n"));
  });
});

describe("the boot check of a slots.json already on disk", () => {
  it("names each bad slot on [slots], not as a restore", async (t) => {
    await fs.writeFile(path.join(TMP, "slots.json"), JSON.stringify(SLOTS));
    const heard = recordConsole(t);
    await configSnapshot.checkOnDisk();
    const lines = heard.text("warn");
    assert.deepEqual(lines.filter((l) => l.includes("restore:")), [], "a boot check said it restored something");
    const said = lines.filter((l) => l.startsWith("[slots] stored slot") && l.includes("b-1/100"));
    assert.equal(said.length, 2, said.join("\n") || lines.join("\n"));
  });
});

describe("a restore holding shapes the readers keep", () => {
  it("restores them, one [config-snapshot] line each, and refuses nothing", async (t) => {
    const heard = recordConsole(t);
    const slots = {
      version: 4,
      boards: {
        "b-1": { name: "  ", columnWidthIn: 0, createdAt: "" },
        "b-2": { name: "Fine", columnWidthIn: -3, createdAt: "" },
      },
      defaults: { "b-1": { "100": "not a list" } },
      overrides: { "b-1": { "200": null, "300": { sortDate: null, slots: [] }, "400": { serviceTypeId: "100", sortDate: null, slots: 7 } } },
    };
    const applied = await configSnapshot.apply({ kind: "stage-utility-config", version: 1, createdAt: "2026-12-14T00:00:00.000Z", files: { "slots.json": slots } });
    assert.ok(applied.includes("slots.json"), `restored: ${applied.join(", ")}`);
    const file = JSON.parse(await fs.readFile(path.join(TMP, "slots.json"), "utf8"));
    assert.deepEqual(file.boards["b-1"], { name: "b-1", columnWidthIn: null, createdAt: "" });
    assert.equal(file.boards["b-2"].columnWidthIn, null);
    assert.deepEqual(file.defaults, slots.defaults);
    assert.deepEqual(file.overrides, slots.overrides);
    const lines = heard.text("warn");
    const said = lines.filter((l) => l.startsWith("[config-snapshot] restore:"));
    assert.equal(said.length, 7, said.join("\n"));
  });
});
