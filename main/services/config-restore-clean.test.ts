// A restore cleans what a save would refuse rather than refusing the backup:
// one bad field is dropped back to its default, and an entry nothing can use
// is left out, each on one [config-snapshot] line. Only a file that is not
// that store's file at all refuses. Every id and name is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it, beforeEach, type TestContext } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-restore-clean-", { home: true });

const { configSnapshot } = await import("./config-snapshot.js");
// A restore that lands holds its lock until the process exits; each test starts with none.
beforeEach(() => configSnapshot.resetRestoreLockForTests());

const { recordConsole } = await import("./fixtures/console-record.js");

const bundle = (files: Record<string, unknown>) => ({ kind: "stage-utility-config", version: 1, createdAt: "2026-12-15T00:00:00.000Z", files });
const onDisk = async (f: string) => JSON.parse(await fs.readFile(path.join(TMP, f), "utf8"));
const said = (lines: string[]) => lines.filter((l) => l.startsWith("[config-snapshot] restore:"));

describe("a restored presets.json", () => {
  it("restores a blank name, keeps slots that are not a list, and leaves out an entry with no id", async (t) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundle({
      "presets.json": [
        { id: "p-1", name: "  ", slots: [] },
        { id: "p-2", name: "Band", slots: 5 },
        { name: "No id", slots: [] },
      ],
    }));
    assert.deepEqual(await onDisk("presets.json"), [
      { id: "p-1", name: "Saved layout 1", slots: [] },
      { id: "p-2", name: "Band", slots: 5 },
    ]);
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 3, said(lines).join("\n"));
  });
});

describe("a restored views.json", () => {
  it("drops a bad field back to its default, and leaves out a view of a kind this app does not have", async (t) => {
    const heard = recordConsole(t);
    const main = { id: "v-1", name: "Main", kind: "custom", createdAt: "" };
    await configSnapshot.apply(bundle({
      "views.json": [
        { ...main, hideChrome: 5, surface: "wall", boardId: 7 },
        { id: "v-2", name: "Odd", kind: "nope", createdAt: "" },
        { ...main, name: "Twice" },
        { id: "constructor", name: "Proto", kind: "custom", createdAt: "" },
      ],
    }));
    assert.deepEqual(await onDisk("views.json"), [main]);
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 6, said(lines).join("\n"));
  });
});

describe("a restored view or screen name a rename would refuse", () => {
  it("is fitted to one line of 80 characters, on one line each, and the backup restores", async (t) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundle({
      "views.json": [{ id: "v-1", name: `Main\n${"m".repeat(300)}`, kind: "custom", createdAt: "" }],
      "settings.json": { outputs: [{ id: "1", name: "w".repeat(2000), viewId: "v-1" }, { id: "2", name: 5, viewId: "v-1" }] },
    }));
    assert.equal((await onDisk("views.json"))[0].name, `Main ${"m".repeat(75)}`);
    assert.deepEqual((await onDisk("settings.json")).outputs.map((o: { name: string }) => o.name), ["w".repeat(80), "2"]);
    const lines = heard.text("warn");
    assert.equal(said(lines).filter((l) => l.includes("name")).length, 3, said(lines).join("\n"));
  });
});

describe("a restored NDI source the route would refuse", () => {
  it("is fitted to one line of 256 characters, on one line, and the backup restores", async (t) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundle({
      "views.json": [
        { id: "v-1", name: "Wall", kind: "custom", createdAt: "", ndiSource: `CAM (A)\n${"s".repeat(2000)}` },
        { id: "v-2", name: "Side", kind: "custom", createdAt: "", ndiSource: "CAM (B)" },
      ],
    }));
    const views = await onDisk("views.json");
    assert.equal(views[0].ndiSource, `CAM (A) ${"s".repeat(248)}`);
    assert.equal(views[1].ndiSource, "CAM (B)");
    const lines = heard.text("warn");
    assert.equal(said(lines).filter((l) => l.includes("NDI source")).length, 1, said(lines).join("\n"));
  });
});

describe("a restored messaging.json", () => {
  it("keeps the backup, and says each text read as one that passes and each entry the reader leaves out", async (t) => {
    const heard = recordConsole(t);
    const file = {
      version: 2,
      groups: [{ id: "g-0a0a0a0a", name: "Green\nroom" }],
      quickMessages: ["Walk\nnow", 42],
      quickReplies: ["Copy\u202e", "OK"],
    };
    await configSnapshot.apply(bundle({ "messaging.json": file }));
    assert.deepEqual(await onDisk("messaging.json"), file);
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 3, said(lines).join("\n"));
  });
});

describe("a restored history-milestones.json", () => {
  it("fits a two-line label and an id this app does not mint, and keeps a row nothing can draw, each on one line", async (t) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundle({
      "history-milestones.json": [
        { id: "m-1", date: "2026-01-04", label: "Kick\noff", serviceTypeId: null },
        { id: "x".repeat(100), date: "2026-02-01", label: "Camp", serviceTypeId: null },
        { id: "m-3", date: "soon", label: "Someday", serviceTypeId: null },
      ],
    }));
    const rows = await onDisk("history-milestones.json");
    assert.equal(rows.length, 3, "a row was dropped");
    assert.equal(rows[0].label, "Kick off");
    assert.equal("id" in rows[1], false);
    assert.equal(rows[2].date, "soon");
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 3, said(lines).join("\n"));
  });
});

describe("a restored automation-rules.json name", () => {
  it("past one line of 120 characters is read as one, and the rule restores", async (t) => {
    const heard = recordConsole(t);
    const rule = { id: "r-1", name: `Hall\n${"x".repeat(200)}`, enabled: false, trigger: { id: "call.by-name", params: { name: "hall_lights" } }, conditions: [], action: { id: "rosstalk.command", params: {} } };
    await configSnapshot.apply(bundle({ "automation-rules.json": [rule] }));
    const [stored] = await onDisk("automation-rules.json");
    assert.ok(stored.name.length <= 120 && !stored.name.includes("\n"), `kept ${stored.name.length} characters`);
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 1, said(lines).join("\n"));
  });
});

describe("a restored settings.json caption color", () => {
  it("that is not a hex color, or sits under a key that reaches the prototype chain, is dropped on one line each, and the rest restores", async (t) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundle({ "settings.json": { captionChannelColors: { Pastor: "#ffcc00", Band: "red; nonsense", constructor: "#fff" } } }));
    assert.deepEqual((await onDisk("settings.json")).captionChannelColors, { Pastor: "#ffcc00" });
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 2, said(lines).join("\n"));
  });
});

describe("a restored settings list of text", () => {
  it("drops an entry that is not text, and an id past the route's 64 characters, on one line, and the backup restores", async (t) => {
    const heard = recordConsole(t);
    const huge = "9".repeat(2 * 1024 * 1024);
    await configSnapshot.apply(bundle({ "settings.json": { allowedServiceTypeIds: ["1501", 7, null, huge], splVisibleMetrics: "laeq" } }));
    const settings = await onDisk("settings.json");
    assert.deepEqual(settings.allowedServiceTypeIds, ["1501"]);
    assert.equal(settings.splVisibleMetrics, undefined);
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 2, said(lines).join("\n"));
    assert.ok(said(lines).some((l) => l.includes("2 not text, 1 not one line of at most 64 characters dropped")), said(lines).join("\n"));
    // Every line at every level.
    assert.ok(heard.text().every((l) => l.length < 1000), "a line carried the 2 MB id");
  });

  it("keeps the first 500 ids of the allowlist, on one line", async (t) => {
    const heard = recordConsole(t);
    const ids = Array.from({ length: 501 }, (_, i) => String(i));
    await configSnapshot.apply(bundle({ "settings.json": { allowedServiceTypeIds: ids } }));
    assert.deepEqual((await onDisk("settings.json")).allowedServiceTypeIds, ids.slice(0, 500));
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 1, said(lines).join("\n"));
  });
});

describe("a restored notes.json", () => {
  it("drops content the page could not draw and an entry whose id is not an object id, on one line each", async (t) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundle({
      "notes.json": {
        "note-1": { text: { a: 1 }, items: [{ id: "r1", text: "Mics", done: false }] },
        "note-2": { text: "Kept" },
        "a b": { text: "Not an id" },
      },
    }));
    assert.deepEqual(await onDisk("notes.json"), { "note-1": { items: [{ id: "r1", text: "Mics", done: false }] }, "note-2": { text: "Kept" } });
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 2, said(lines).join("\n"));
  });
});

describe("a restored saved-colors.json", () => {
  it("drops text that is not a color, on one line, keeps an entry that is not text as it is (its store keeps it aside), and the rest", async (t) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundle({ "saved-colors.json": ["#2dd496", 42, "  ", "the blue from last year", "rgba(45,212,150,0.1)"] }));
    assert.deepEqual(await onDisk("saved-colors.json"), ["#2dd496", 42, "rgba(45,212,150,0.1)"]);
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 2, said(lines).join("\n"));
    assert.equal(said(lines).filter((l) => l.includes("kept as it is; nothing reads it")).length, 1, said(lines).join("\n"));
  });
});

describe("restored saved layouts and groups", () => {
  it("leave out an entry no reader can use and restore a name that is not text as the id, on one line each", async (t) => {
    const heard = recordConsole(t);
    const layout = { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] };
    const object = { id: "o", x: 0, y: 0, w: 1, h: 1, z: 0, config: { type: "text" } };
    await configSnapshot.apply(bundle({
      "layout-templates.json": [{ id: "t-1", name: "Blank", layout }, { id: "t-2", name: "Bad", layout: { objects: [] } }],
      "layout-groups.json": [{ id: "g-1", name: 5, object }, { id: "g-2", name: "Text", object: "text" }],
    }));
    assert.deepEqual((await onDisk("layout-templates.json")).map((e: { id: string }) => e.id), ["t-1"]);
    assert.deepEqual((await onDisk("layout-groups.json")).map((e: { id: string; name: string }) => [e.id, e.name]), [["g-1", "g-1"]]);
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 3, said(lines).join("\n"));
  });

  it("fit a name a rename would refuse to one line of 80 characters, on one line each", async (t) => {
    const heard = recordConsole(t);
    const layout = { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] };
    const object = { id: "o", x: 0, y: 0, w: 1, h: 1, z: 0, config: { type: "text" } };
    await configSnapshot.apply(bundle({
      "layout-templates.json": [{ id: "t-1", name: "l".repeat(2000), layout }],
      "layout-groups.json": [{ id: "g-1", name: "Header\nrow", object }],
    }));
    assert.equal((await onDisk("layout-templates.json"))[0].name, "l".repeat(80));
    assert.equal((await onDisk("layout-groups.json"))[0].name, "Header row");
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 2, said(lines).join("\n"));
  });
});

describe("a restored bar-config.json", () => {
  it("drops an item that is not text, on one line, and the backup restores", async (t) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundle({ "bar-config.json": { items: ["clock", 5], mobileItems: [], schema: 1 } }));
    assert.deepEqual((await onDisk("bar-config.json")).items, ["clock"]);
    const lines = heard.text("warn");
    assert.equal(said(lines).length, 1, said(lines).join("\n"));
  });
});

describe("a restored slots.json", () => {
  it("says what a load leaves aside or drops: an entry that is not a board map, and a junk pending merge", async (t) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundle({
      "slots.json": { version: 4, boards: {}, defaults: { junk: 7 }, overrides: {}, pendingMerges: { "b-2": 5 } },
    }));
    assert.equal((await onDisk("slots.json")).defaults.junk, 7);
    const lines = heard.text("warn");
    const s = said(lines);
    assert.ok(s.some((l) => l.includes("junk")), s.join("\n"));
    assert.ok(s.some((l) => l.includes("pending board merge")), s.join("\n"));
  });

  it("refuses a root that is not a slots file at all (null is a file listed with no contents, left as it is)", async () => {
    for (const root of [5, "slots"]) {
      await assert.rejects(() => configSnapshot.apply(bundle({ "slots.json": root })), /the slots must be an object/);
    }
  });
});

describe("a restored servicecue-publish.json", () => {
  const restoreWith = async (t: TestContext, file: unknown) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundle({ "servicecue-publish.json": file }));
    return said(heard.text("warn"));
  };

  it("falls back to publishing off with no address for an address a save would refuse, and the backup restores", async (t) => {
    const lines = await restoreWith(t, { enabled: true, url: "http://cue.example.org" });
    assert.deepEqual(await onDisk("servicecue-publish.json"), { enabled: false, url: "" });
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0]!, /^\[config-snapshot\] restore: servicecue-publish\.json url was "http:\/\/cue\.example\.org"; restored as publishing off with no page address/);
  });

  it("falls back to off with no address for an address that is not text", async (t) => {
    const lines = await restoreWith(t, { enabled: true, url: 5 });
    assert.deepEqual(await onDisk("servicecue-publish.json"), { enabled: false, url: "" });
    assert.equal(lines.length, 1, lines.join("\n"));
  });

  it("turns publishing off, keeping a good address, when the switch is not a boolean", async (t) => {
    const lines = await restoreWith(t, { enabled: "yes", url: "https://cue.example.org/page" });
    assert.deepEqual(await onDisk("servicecue-publish.json"), { enabled: false, url: "https://cue.example.org" });
    assert.equal(lines.length, 1, lines.join("\n"));
  });

  it("turns publishing off when it is on with no address", async (t) => {
    const lines = await restoreWith(t, { enabled: true, url: "  " });
    assert.deepEqual(await onDisk("servicecue-publish.json"), { enabled: false, url: "" });
    assert.equal(lines.length, 1, lines.join("\n"));
  });

  it("restores a good file as it is, saying nothing", async (t) => {
    const lines = await restoreWith(t, { enabled: true, url: "https://cue.example.org" });
    assert.deepEqual(await onDisk("servicecue-publish.json"), { enabled: true, url: "https://cue.example.org" });
    assert.equal(lines.length, 0, lines.join("\n"));
  });
});
