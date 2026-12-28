// A switch-off applies at once and stays applied if its SAVE fails (a full disk
// must not keep a rule firing). One whose edit is REFUSED never reached the disk:
// it is undone, and no later write saves it. It used to stay off in memory and be
// saved by the next write that landed.
//
// Driven on SavedList directly, with the list and the file held in memory.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SavedList } from "./saved-list.js";
import { captureConsole } from "./fixtures/capture-console.js";

type Entry = { id: string; name: string; enabled: boolean };

function harness(failSave = false) {
  let memory: Entry[] = [{ id: "r1", name: "Lights", enabled: true }, { id: "r2", name: "Sound", enabled: true }];
  const file: Entry[][] = [];
  let failing = failSave;
  const list = new SavedList<Entry>({
    tag: "test",
    noun: "rule",
    file: "rules.json",
    read: () => memory,
    write: (next) => {
      memory = next;
    },
    save: async (next) => {
      if (failing) throw new Error("disk full");
      file.push([...next]);
    },
    switching: { off: (e) => ({ ...e, enabled: false }), back: (e, was) => ({ ...e, enabled: was.enabled }) },
  });
  return { list, memory: () => memory, file, heal: () => (failing = false) };
}

const switchOffRefused = () => {
  throw new Error("that command name is taken");
};

describe("a switch-off whose edit is refused", () => {
  it("is undone in memory, and the next write saves the entry as it was", async (t) => {
    const lines = captureConsole(t, "warn");
    const h = harness();
    let applied = 0;
    await assert.rejects(() => h.list.update("r1", true, switchOffRefused, () => applied++), /command name is taken/);
    assert.equal(h.memory().find((e) => e.id === "r1")?.enabled, true, "still off in memory");
    assert.equal(applied, 2, "the caller was not told the entry is back");
    await h.list.edit((l) => l.map((e) => (e.id === "r2" ? { ...e, name: "Sound desk" } : e)));
    assert.deepEqual(h.file.at(-1)?.map((e) => [e.id, e.enabled]), [["r1", true], ["r2", true]], "the next write saved the refused switch-off");
    assert.ok(lines.some((l) => l.includes('rule "Lights" keeps its switch as it was')), lines.join("\n"));
  });
});

describe("a refused switch-off behind a rename queued ahead of it", () => {
  it("puts back only the switch, on the renamed entry, in memory and on disk", async (t) => {
    captureConsole(t, "warn");
    const h = harness();
    const renaming = h.list.edit((l) => l.map((e) => (e.id === "r1" ? { ...e, name: "Lights v2" } : e)));
    await assert.rejects(() => h.list.update("r1", true, switchOffRefused, () => {}), /command name is taken/);
    await renaming;
    await h.list.run(async () => {});
    assert.deepEqual(h.memory().find((e) => e.id === "r1"), { id: "r1", name: "Lights v2", enabled: true }, "memory");
    assert.deepEqual(h.file.at(-1)?.find((e) => e.id === "r1"), { id: "r1", name: "Lights v2", enabled: true }, "disk");
  });
});

describe("a switch-off whose save fails", () => {
  it("stays off, and the next write that lands saves it", async (t) => {
    captureConsole(t, "warn");
    const h = harness(true);
    await assert.rejects(() => h.list.update("r1", true, (l) => l.map((e) => (e.id === "r1" ? { ...e, enabled: false } : e)), () => {}), /disk full/);
    assert.equal(h.memory().find((e) => e.id === "r1")?.enabled, false);
    h.heal();
    await h.list.edit((l) => [...l]);
    assert.equal(h.file.at(-1)?.find((e) => e.id === "r1")?.enabled, false);
  });
});
