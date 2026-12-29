// Preset route name bounds (one line of at most 80 characters, non-blank) and
// the matching restore fitting in presets-store.ts. Driven through the real
// route handlers and configSnapshot in a temp data directory. Every id and name
// is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-preset-routes-", { home: true });

const { presetRoutes } = await import("./preset-routes.js");
const { callRoute } = await import("./route-harness.js");
const { recordConsole } = await import("../fixtures/console-record.js");
const { configSnapshot } = await import("../config-snapshot.js");
const { presetsStore } = await import("../presets-store.js");
const { slotsStore } = await import("../slots-store.js");
const { stageController } = await import("../stage-controller.js");
import type { Slot, SlotBoardMeta, StageState, View } from "../../types/stage.js";

const TYPE = "1601";
const NOW = "2026-12-15T00:00:00.000Z";

type Mutable = {
  state: StageState;
  boards: Map<string, SlotBoardMeta>;
  broadcast: () => void;
  loadAllViewRawSlots: (serviceTypeId: string | null, planId: string | null) => Promise<void>;
};
const ctl = stageController as unknown as Mutable;

const slot = (id: string): Slot =>
  ({ id, channel: "01", order: 0, link: { kind: "pco", matchBy: "position", positions: [{ name: "Vocals" }] }, deviceBinding: null }) as unknown as Slot;

async function call(p: string, method = "GET", body?: unknown) {
  return callRoute(presetRoutes, p, { method, ...(body !== undefined ? { body } : {}) });
}

async function seed(): Promise<void> {
  for (const id of (await slotsStore.listBoards()).keys()) await slotsStore.deleteBoard(id);
  await slotsStore.createBoard("b-1", { name: "Main", columnWidthIn: null, createdAt: NOW });
  await slotsStore.setDefault("b-1", TYPE, [slot("s1")]);
  await presetsStore.save([{ id: "p-1", name: "Existing", slots: [slot("p1")], createdAt: NOW, boardId: "b-1" }]);
  ctl.boards = await slotsStore.listBoards();
  ctl.state = {
    ...ctl.state,
    serviceTypeId: TYPE,
    planId: null,
    views: [{ id: "wall-1", name: "Wall", kind: "slots", createdAt: "", boardId: "b-1" }] as unknown as View[],
    outputs: [{ id: "display-1", name: "Left", viewId: "wall-1" }],
  };
  await ctl.loadAllViewRawSlots(TYPE, null);
}

before(() => {
  ctl.broadcast = () => {};
});
beforeEach(seed);

const BAD_NAMES: [string, unknown][] = [
  ["an 81-character name", "x".repeat(81)],
  ["a name with a newline", "Front\nmonitors"],
  ["a blank name", "   "],
  ["a non-string name", 123],
];

describe("preset name bounds on POST /api/presets", () => {
  it("accepts an 80-character name", async () => {
    const name = "x".repeat(80);
    const r = await call("/api/presets", "POST", { name, boardId: "b-1" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok((await presetsStore.load()).some((p) => p.name === name));
  });

  for (const [kind, name] of BAD_NAMES) {
    it(`refuses ${kind} with 400 and stores nothing`, async () => {
      const beforeCount = (await presetsStore.load()).length;
      const r = await call("/api/presets", "POST", { name, boardId: "b-1" });
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.equal((await presetsStore.load()).length, beforeCount);
    });
  }
});

describe("preset name bounds on POST /api/presets/import", () => {
  it("accepts an 80-character name", async () => {
    const name = "y".repeat(80);
    const r = await call("/api/presets/import", "POST", { name, slots: [slot("s2")] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok((await presetsStore.load()).some((p) => p.name === name));
  });

  for (const [kind, name] of BAD_NAMES) {
    it(`refuses ${kind} with 400 and stores nothing`, async () => {
      const beforeCount = (await presetsStore.load()).length;
      const r = await call("/api/presets/import", "POST", { name, slots: [slot("s2")] });
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.equal((await presetsStore.load()).length, beforeCount);
    });
  }
});

describe("preset name bounds on PATCH /api/presets/:id", () => {
  it("accepts an 80-character name", async () => {
    const name = "z".repeat(80);
    const r = await call("/api/presets/p-1", "PATCH", { name });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await presetsStore.load()).find((p) => p.id === "p-1")?.name, name);
  });

  for (const [kind, name] of BAD_NAMES) {
    it(`refuses ${kind} with 400 and writes nothing`, async () => {
      const r = await call("/api/presets/p-1", "PATCH", { name, slots: [slot("new")] });
      assert.equal(r.status, 400, JSON.stringify(r.json));
      const saved = (await presetsStore.load()).find((p) => p.id === "p-1")!;
      assert.equal(saved.name, "Existing");
      assert.deepEqual(saved.slots.map((s) => s.id), ["p1"]);
    });
  }
});

// An id naming no saved layout: recall answered 500 (a plain Error), and rename
// and delete answered 200 having changed nothing, so a stale page read success.
describe("an id that names no saved layout is a 404 the operator can read, and writes nothing", () => {
  const UNKNOWN: [what: string, method: string, path: string, body?: unknown][] = [
    ["recall", "POST", "/api/presets/p-gone/apply", { viewId: "wall-1" }],
    ["rename", "PATCH", "/api/presets/p-gone", { name: "Renamed" }],
    ["overwrite", "PATCH", "/api/presets/p-gone", { slots: [slot("new")] }],
    ["delete", "DELETE", "/api/presets/p-gone"],
    ["a PATCH with nothing to change", "PATCH", "/api/presets/p-gone", {}],
  ];
  for (const [what, method, p, body] of UNKNOWN) {
    it(`${what}`, async () => {
      const before = await presetsStore.load();
      const r = await call(p, method, body);
      assert.equal(r.status, 404, JSON.stringify(r.json));
      // Named as the page names a layout, never by its internal id; a rename's
      // body carries the new name, not the one the operator knows it by.
      assert.equal((r.json as { error: string }).error, "That saved layout no longer exists.");
      assert.deepEqual(await presetsStore.load(), before);
    });
  }
});

describe("restoring presets.json fits bad names instead of refusing", () => {
  it("fits an over-long or multi-line name on one [config-snapshot] line each and keeps an 80-character name", async (t) => {
    const heard = recordConsole(t);
    const exact80 = "k".repeat(80);
    const applied = await configSnapshot.apply({
      kind: "stage-utility-config",
      version: 1,
      createdAt: NOW,
      files: {
        "presets.json": [
          { id: "p-long", name: "a".repeat(95), slots: [] },
          { id: "p-multi", name: "Line 1\nLine 2\u202e", slots: [] },
          { id: "p-empty", name: "\n\t", slots: [] },
          { id: "p-ok", name: exact80, slots: [] },
        ],
      },
    });
    assert.ok(applied.includes("presets.json"), `restored: ${applied.join(", ")}`);
    const onDisk = JSON.parse(await fs.readFile(path.join(TMP, "presets.json"), "utf8")) as { id: string; name: string }[];
    assert.deepEqual(onDisk.map((p) => [p.id, p.name]), [
      ["p-long", "a".repeat(80)],
      ["p-multi", "Line 1 Line 2"],
      ["p-empty", "Saved layout 3"],
      ["p-ok", exact80],
    ]);
    const said = heard.text("warn").filter((l) => l.startsWith("[config-snapshot] restore:"));
    assert.equal(said.length, 3, said.join("\n"));
  });
});
