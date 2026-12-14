// What slots.json holds that no screen can read is kept, not dropped: the
// readers skip it, and every write puts it back as it was. Every id is invented.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-slots-kept-", { home: true });

const { normaliseSlotsFile, serialiseSlotsFile, slotsStore } = await import("./slots-store.js");
const { migrateBoards } = await import("./slot-boards.js");
const { readableSlots, resetSkippedSlotLog } = await import("./slot-shape.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

const row = (id: string) => ({ id, channel: "1", order: 0, link: { kind: "static", label: id, color: "#334455" } });

describe("a v1 file whose first value is not a list", () => {
  it("is read as v1, so its lists are kept", () => {
    // Detection used to look at the first value alone: this read as v2, both
    // lists were dropped, and the emptied file was saved.
    const { file } = normaliseSlotsFile({ "100": null, "200": [row("a")] });
    const out = serialiseSlotsFile(file);
    assert.deepEqual(out.defaults["display-1"]?.["200"], [row("a")]);
    assert.equal(out.defaults["display-1"]?.["100"], null, "the null entry was dropped");
  });
});

describe("an entry that is not a board's map", () => {
  it("is written back as it was by a save to another board", () => {
    const { file } = normaliseSlotsFile({ version: 4, boards: {}, defaults: { junk: 5, b: { "100": [row("a")] } }, overrides: { odd: "x" } });
    const out = serialiseSlotsFile(file);
    assert.equal(out.defaults.junk as unknown, 5);
    assert.equal(out.overrides.odd as unknown, "x");
    assert.deepEqual(out.defaults.b?.["100"], [row("a")]);
  });

  it("does not stop the boards migration for every other board", () => {
    const { file } = normaliseSlotsFile({ version: 3, defaults: { b1: { t: "x" }, b2: { t: [row("a")] } }, overrides: { b3: { p: 5 } } });
    const m = migrateBoards([], file, "2026-12-14T00:00:00.000Z");
    assert.ok(m.file.boards.size >= 1);
    assert.equal(serialiseSlotsFile(m.file).defaults.b1?.t as unknown, "x");
  });
});

describe("readableSlots", () => {
  it("skips what it cannot read, says so once, and changes nothing it was given", (t) => {
    resetSkippedSlotLog();
    const lines = captureConsole(t, "warn");
    const stored = [row("a"), null, { id: "p", order: 1, link: { kind: "pco", matchBy: "person", personId: 5 } }];
    const copy = structuredClone(stored);
    assert.deepEqual(readableSlots(stored, "board b default:100").map((s) => s.id), ["a"]);
    readableSlots(stored, "board b default:100");
    assert.deepEqual(stored, copy);
    assert.equal(lines.filter((l) => l.startsWith("[slots]")).length, 2, lines.join("\n"));
  });

  it("reads a legacy single-position link through a migrated copy", () => {
    const legacy = { id: "l", order: 0, link: { kind: "pco", matchBy: "position", teamPositionName: "Vocals" } };
    const [read] = readableSlots([legacy], "a layout");
    assert.deepEqual(read?.link, { kind: "pco", matchBy: "position", positions: [{ name: "Vocals" }] });
    assert.equal((legacy.link as Record<string, unknown>).positions, undefined, "the stored link was changed");
  });
});

describe("a board made with layouts, as an import makes it", () => {
  it("stores the rows without their resolved names and readings", async () => {
    const resolved = { ...row("s"), displayName: "Stale Name", photoUrl: "http://x/y.jpg", device: { status: "ok", rf: 3 }, prep: { capsule: "x", ownIems: true } };
    await slotsStore.createBoard("b-import", { name: "Imported", columnWidthIn: null, createdAt: "" }, {
      defaults: new Map([["100", [resolved as never]]]),
      overrides: new Map([["200", { serviceTypeId: "100", sortDate: null, slots: [resolved as never] }]]),
    });
    const all = await slotsStore.allDefaults();
    const stored = all["b-import"]?.["100"]?.[0] as unknown as Record<string, unknown>;
    assert.equal(stored.displayName, null);
    assert.equal(stored.photoUrl, null);
    assert.equal(stored.prep, undefined);
    const o = await slotsStore.getOverride("b-import", "200");
    assert.equal((o?.slots[0] as unknown as Record<string, unknown>).displayName, null);
  });
});

describe("the store itself", () => {
  it("refuses to save a slot no reader could use, whichever path called it (400)", async () => {
    await slotsStore.createBoard("b-store", { name: "Store", columnWidthIn: null, createdAt: "" });
    for (const bad of [null, { id: "p", order: 0, link: { kind: "pco", matchBy: "person", personId: 5 } }]) {
      await assert.rejects(
        () => slotsStore.saveMany([{ boardId: "b-store", target: { kind: "default", serviceTypeId: "100" }, slots: [row("a"), bad] as never }]),
        (err: unknown) => (err as { status?: number }).status === 400 && /slot 2/.test(String(err)),
      );
      await assert.rejects(
        () => slotsStore.createBoard("b-new", { name: "New", columnWidthIn: null, createdAt: "" }, { defaults: new Map([["100", [bad] as never]]) }),
        (err: unknown) => (err as { status?: number }).status === 400,
      );
    }
    assert.deepEqual(await slotsStore.getDefault("b-store", "100"), []);
  });
});
