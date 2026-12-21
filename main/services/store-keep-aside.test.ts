// What a store's readers cannot use is kept in its file, not dropped by the next
// write (DataStore's `keep`): views.json's entries that are not views, and
// bar-config.json's fields the bar does not read. messages.json is runtime and
// cleared every night, so it drops what it cannot read, and says so.
//
// Its own file, written before the stores are imported: DataStore caches the
// first read, so a file written after it would never be seen. Every id is
// invented.

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsole } from "./fixtures/capture-console.js";

const DIR = tempDataDir("store-keep-aside-");
const onDisk = (f: string) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));

const VIEW = { id: "pad", name: "Pad", kind: "custom", surface: "display", createdAt: "" };
fs.writeFileSync(path.join(DIR, "views.json"), JSON.stringify([VIEW, null, 5, { name: "no id" }]));
fs.writeFileSync(
  path.join(DIR, "bar-config.json"),
  JSON.stringify({ items: ["clock"], mobileItems: "spacer", newer: { a: 1 }, schema: 0 }),
);

const { viewsStore } = await import("./views-store.js");
const { barConfigStore } = await import("./bar-config-store.js");
const { restoreCheckFor } = await import("./stores.js");
const { messagesStore } = await import("./messages-store.js");

describe("views.json entries that are not views", () => {
  test("are left out of what a load serves, and written back by a save", async (t) => {
    const lines = captureConsole(t, "warn");
    assert.deepEqual(await viewsStore.load(), [VIEW]);
    assert.equal(lines.filter((l) => l.startsWith("[stage-controller] views.json holds 3 entry or entries")).length, 1, lines.join("\n"));
    await viewsStore.save([{ ...VIEW, name: "Renamed" }] as never);
    assert.deepEqual(onDisk("views.json"), [{ ...VIEW, name: "Renamed" }, null, 5, { name: "no id" }]);
  });

  test("do not refuse a restore: kept, with a line each", async (t) => {
    const lines = captureConsole(t, "warn");
    const result = await restoreCheckFor("views.json")!([VIEW, null]);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(lines.filter((l) => l.startsWith("[config-snapshot] restore: views.json entry 2")).length, 1, lines.join("\n"));
  });
});

describe("bar-config.json fields the bar does not read", () => {
  test("a set that is not a list is not written over by the start-up stamp", async () => {
    assert.equal(await barConfigStore.init(), null);
    assert.deepEqual(barConfigStore.get().mobileItems, []);
    assert.equal(onDisk("bar-config.json").mobileItems, "spacer", "the start-up stamp wrote over the phone set");
  });

  test("a save of the other set keeps it, and a field this build does not know", async () => {
    await barConfigStore.set({ items: ["clock", "spacer"] });
    const file = onDisk("bar-config.json");
    assert.deepEqual(file.items, ["clock", "spacer"]);
    assert.equal(file.mobileItems, "spacer", "a save of the desktop bar replaced the phone set it never read");
    assert.deepEqual(file.newer, { a: 1 }, "a field this build does not know was dropped");
  });

  test("a save of that set that fails leaves it in the file through the next save of the other", async () => {
    const { tearing } = await import("./fixtures/tear-writes.js");
    await tearing((f) => f.includes("bar-config.json"), async () => {
      await assert.rejects(barConfigStore.set({ mobileItems: ["live-timer"] }));
    });
    await barConfigStore.set({ items: ["clock"] });
    const file = onDisk("bar-config.json");
    assert.equal(file.mobileItems, "spacer", "the failed phone save's replacement of the set landed with the desktop save after it");
    assert.deepEqual(file.items, ["clock"]);
  });

  test("a save of that set replaces it", async () => {
    await barConfigStore.set({ mobileItems: ["clock"] });
    const file = onDisk("bar-config.json");
    assert.deepEqual(file.mobileItems, ["clock"]);
    assert.deepEqual(file.newer, { a: 1 });
  });
});

describe("messages.json fields this build does not read", () => {
  test("are said once on [messages], as they are not kept", async (t) => {
    const lines = captureConsole(t, "warn");
    fs.writeFileSync(path.join(DIR, "messages.json"), JSON.stringify({ lastClearedDate: null, messages: [], newer: 1, other: 2 }));
    await messagesStore.reload();
    assert.equal(lines.filter((l) => l.startsWith("[messages] messages.json: left out 2 field(s)")).length, 1, lines.join("\n"));
  });
});
