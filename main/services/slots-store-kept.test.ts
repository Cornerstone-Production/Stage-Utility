// What slots.json holds that no screen can read is kept, not dropped: the
// readers skip it, and every write puts it back as it was. Every id is invented.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-slots-kept-", { home: true });

const { normaliseSlotsFile, serialiseSlotsFile, slotsStore } = await import("./slots-store.js");
const { migrateBoards } = await import("./slot-boards.js");
const { readablePresets, readableSlots, resetSkippedSlotLog } = await import("./slot-shape.js");
const { recordConsole } = await import("./fixtures/console-record.js");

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
    const heard = recordConsole(t);
    const stored = [row("a"), null, { id: "p", order: 1, link: { kind: "pco", matchBy: "person", personId: 5 } }];
    const copy = structuredClone(stored);
    assert.deepEqual(readableSlots(stored, "board b default:100").map((s) => s.id), ["a"]);
    readableSlots(stored, "board b default:100");
    assert.deepEqual(stored, copy);
    const lines = heard.text("warn");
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

describe("every reader of a stored slot", () => {
  // Each read path over a file holding a bad slot in a default and in a plan's
  // own layout: none throws, none hands the bad slot on, and the file is not
  // changed by any of them. Sorted, one per line.
  const bad = { id: "bad", order: 1, link: { kind: "pco", matchBy: "person", personId: 5 } };
  const READERS: [string, () => Promise<unknown>][] = [
    ["adoptDefaultInto", () => slotsStore.adoptDefaultInto("b-read", "100", "200")],
    ["allDefaults", async () => (await slotsStore.allDefaults())["b-read"]?.["100"]],
    ["allOverrides", async () => (await slotsStore.allOverrides())["b-read"]?.["200"]?.slots],
    ["getDefault", () => slotsStore.getDefault("b-read", "100")],
    ["getOverride", async () => (await slotsStore.getOverride("b-read", "200"))?.slots],
    ["pruneOverrides", async () => [await slotsStore.pruneOverrides(() => false)]],
    ["resolve (default)", () => slotsStore.resolve("b-read", "100", null)],
    ["resolve (plan)", () => slotsStore.resolve("b-read", "100", "200")],
  ];
  for (const [name, read] of READERS) {
    it(`${name} skips it and changes nothing`, async () => {
      await slotsStore.createBoard(`b-read`, { name: "Read", columnWidthIn: null, createdAt: "" }).catch(() => {});
      const { promises: fs } = await import("node:fs");
      const pathMod = await import("node:path");
      const file = pathMod.join(process.env.STAGE_UTILITY_DATA!, "slots.json");
      const doc = JSON.parse(await fs.readFile(file, "utf8"));
      doc.defaults["b-read"] = { "100": [row("a"), bad, null] };
      doc.overrides["b-read"] = { "200": { serviceTypeId: "100", sortDate: null, slots: [row("p"), bad] } };
      await fs.writeFile(file, JSON.stringify(doc));
      await slotsStore.reload();
      const before = await fs.readFile(file, "utf8");
      const got = await read();
      const ids = (Array.isArray(got) ? got : []).map((s) => (s as { id?: unknown } | null)?.id ?? s);
      assert.ok(!ids.includes("bad") && !ids.includes(null), `${name} handed on ${JSON.stringify(got)}`);
      assert.equal(await fs.readFile(file, "utf8"), before, `${name} changed slots.json`);
    });
  }
});

describe("every save over a list holding a slot no reader can use", () => {
  // The editor never shows such a slot (readableSlots skips it), so a save of
  // what it shows is no decision to delete it: each write keeps it, after the
  // slots it sent, and keeps nothing twice. Sorted, one per line.
  const bad = { id: "bad", order: 1, link: { kind: "pco", matchBy: "person", personId: 5 } };
  const WRITERS: [string, () => Promise<unknown>, (doc: Record<string, any>) => unknown[]][] = [
    ["promoteOverride", () => slotsStore.promoteOverride("b-write", "200"), (d) => d.defaults["b-write"]["100"]],
    ["saveMany (default)", () => slotsStore.saveMany([{ boardId: "b-write", target: { kind: "default", serviceTypeId: "100" }, slots: [row("new") as never] }]), (d) => d.defaults["b-write"]["100"]],
    ["saveMany (plan)", () => slotsStore.saveMany([{ boardId: "b-write", target: { kind: "plan", planId: "200", serviceTypeId: "100" }, slots: [row("new") as never] }]), (d) => d.overrides["b-write"]["200"].slots],
    ["setDefault", () => slotsStore.setDefault("b-write", "100", [row("new") as never]), (d) => d.defaults["b-write"]["100"]],
    ["setOverride", () => slotsStore.setOverride("b-write", "200", "100", [row("new") as never]), (d) => d.overrides["b-write"]["200"].slots],
  ];
  for (const [name, write, listOf] of WRITERS) {
    it(`${name} keeps it`, async () => {
      await slotsStore.createBoard("b-write", { name: "Write", columnWidthIn: null, createdAt: "" }).catch(() => {});
      const { promises: fs } = await import("node:fs");
      const pathMod = await import("node:path");
      const file = pathMod.join(process.env.STAGE_UTILITY_DATA!, "slots.json");
      const doc = JSON.parse(await fs.readFile(file, "utf8"));
      doc.defaults["b-write"] = { "100": [row("a"), bad, null] };
      doc.overrides["b-write"] = { "200": { serviceTypeId: "100", sortDate: null, slots: [row("p"), 5] } };
      await fs.writeFile(file, JSON.stringify(doc));
      await slotsStore.reload();
      await write();
      const list = listOf(JSON.parse(await fs.readFile(file, "utf8")));
      const unreadable = list.filter((s) => s === null || s === 5 || (s as { id?: unknown }).id === "bad");
      assert.ok(unreadable.length >= 1, `${name} dropped what it could not read: ${JSON.stringify(list)}`);
      assert.equal(new Set(unreadable.map((s) => JSON.stringify(s))).size, unreadable.length, `${name} kept one twice: ${JSON.stringify(list)}`);
    });
  }
});

describe("a saved layout holding slots no reader can use", () => {
  it("is listed without them, and one [slots] line names it and how many a recall leaves out", (t) => {
    resetSkippedSlotLog();
    const heard = recordConsole(t);
    const preset = { id: "p-1", name: "Easter", createdAt: "", slots: [row("a"), null, 5] };
    for (let i = 0; i < 2; i++) assert.deepEqual(readablePresets([preset as never])[0]?.slots.map((s) => s.id), ["a"]);
    const lines = heard.text("warn");
    const said = lines.filter((l) => l.startsWith('[slots] saved layout "Easter": 2 slot(s)'));
    assert.equal(said.length, 1, lines.join("\n"));
  });
});

describe("the whole file, read and written back by the boot migration", () => {
  it("carries what was kept aside (loadFile, then replaceFile)", async () => {
    const { promises: fs } = await import("node:fs");
    const pathMod = await import("node:path");
    const file = pathMod.join(process.env.STAGE_UTILITY_DATA!, "slots.json");
    const doc = JSON.parse(await fs.readFile(file, "utf8"));
    doc.defaults.junk = 7;
    doc.overrides.odd = "x";
    await fs.writeFile(file, JSON.stringify(doc));
    await slotsStore.reload();
    await slotsStore.replaceFile(await slotsStore.loadFile());
    const back = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(back.defaults.junk, 7);
    assert.equal(back.overrides.odd, "x");
  });
});

describe("an entry that is not a board map", () => {
  it("is said once on [slots], however often the file is read", async (t) => {
    resetSkippedSlotLog();
    const heard = recordConsole(t);
    for (let i = 0; i < 5; i++) normaliseSlotsFile({ version: 4, boards: {}, defaults: { junk: 7 }, overrides: {} });
    const lines = heard.text("warn");
    assert.deepEqual(lines.filter((l) => l.includes("not a board map")), ["[slots] junk: not a board map (number), so no screen reads it; it stays saved as it is"]);
  });
});

describe("promoting an exception whose slot list is not a list", () => {
  it("is skipped with a [slots] line, and both the exception and the default stay as they are", async (t) => {
    const { promises: fs } = await import("node:fs");
    const pathMod = await import("node:path");
    const file = pathMod.join(process.env.STAGE_UTILITY_DATA!, "slots.json");
    await slotsStore.setDefault("b-promote", "100", [{ id: "d", channel: "01", order: 0, link: { kind: "static", label: "D", color: "#334455" }, deviceBinding: null }] as never);
    const doc = JSON.parse(await fs.readFile(file, "utf8"));
    doc.overrides["b-promote"] = { "200": { serviceTypeId: "100", sortDate: null, slots: "x" } };
    await fs.writeFile(file, JSON.stringify(doc));
    await slotsStore.reload();
    const heard = recordConsole(t);
    assert.equal(await slotsStore.promoteOverride("b-promote", "200"), null);
    const lines = heard.text("warn");
    assert.ok(lines.some((l) => l.startsWith("[slots]") && l.includes("not promoted")), lines.join("\n"));
    const back = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(back.overrides["b-promote"]["200"].slots, "x");
    assert.deepEqual(back.defaults["b-promote"]["100"].map((s: { id: string }) => s.id), ["d"]);
  });
});
