// Every route that stores slots refuses a slot of the wrong shape with a 400,
// and stores nothing. A slot the resolver cannot read, stored once, used to
// take down every boot (a numeric personId threw inside normalizePcoPersonId;
// a null entry threw inside the link migration).
//
// Driven through the real handlers against the real controller and stores in a
// temp data dir. Every id and name is invented.

import assert from "node:assert/strict";
import { describe, it, before, beforeEach } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-slot-write-shape-", { home: true });

const { boardRoutes } = await import("./board-routes.js");
const { viewRoutes } = await import("./view-routes.js");
const { presetRoutes } = await import("./preset-routes.js");
const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { callRoute } = await import("./route-harness.js");
const { replyStatus } = await import("../reply-error.js");
const { stageController } = await import("../stage-controller.js");
const { slotsStore } = await import("../slots-store.js");
const { presetsStore } = await import("../presets-store.js");
import type { SlotBoardMeta, SlotPreset, StageState, View } from "../../types/stage.js";

const TYPE = "1501";
const NOW = "2026-12-14T00:00:00.000Z";

type Mutable = {
  state: StageState;
  boards: Map<string, SlotBoardMeta>;
  broadcast: () => void;
  loadAllViewRawSlots: (serviceTypeId: string | null, planId: string | null) => Promise<void>;
};
const ctl = stageController as unknown as Mutable;

const good = { id: "s-good", channel: "01", order: 0, link: { kind: "pco", matchBy: "position", positions: [{ name: "Vocals" }] }, deviceBinding: null };
const BAD_SLOTS: [string, unknown][] = [
  ["a numeric personId", { id: "s-bad", channel: "02", order: 1, link: { kind: "pco", matchBy: "person", personId: 5 } }],
  ["a null entry", null],
  ["a label over one line", { id: "s-bad", order: 1, link: { kind: "static", label: "one\ntwo", color: "#334455" } }],
];

const bundleWith = (sideData: Record<string, unknown>) => ({
  kind: "stage-utility-view", version: 1, appVersion: "1.0.0",
  createdAt: NOW, source: { server: "Elsewhere" },
  views: [{ id: "view-9", name: "Imported", kind: "custom", createdAt: 0, layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] } }],
  sideData: { slots: {}, notes: {}, serviceCueLayouts: [], ...sideData },
  targets: { osc: [], rosstalk: [] },
  images: {},
});

type Route = Parameters<typeof callRoute>[0];
interface WritePath {
  route: Route;
  method: string;
  path: string | (() => string);
  body: (slots: unknown[]) => unknown;
}

let presetId = "";

/**
 * Every route that takes slots in a body. Sorted, one per line: a new route
 * that stores slots belongs here, and two branches adding different ones merge
 * without a conflict.
 */
const WRITE_PATHS: [string, WritePath][] = [
  ["PATCH /api/presets/:id", { route: presetRoutes, method: "PATCH", path: () => `/api/presets/${presetId}`, body: (slots) => ({ slots }) }],
  ["POST /api/boards/slots", { route: boardRoutes, method: "POST", path: "/api/boards/slots", body: (slots) => ({ boards: [{ boardId: "b-1", slots, target: { kind: "default", serviceTypeId: TYPE } }] }) }],
  ["POST /api/layout-objects/:id/slots", { route: viewRoutes, method: "POST", path: "/api/layout-objects/g-1/slots", body: (slots) => ({ slots, target: { kind: "default", serviceTypeId: TYPE } }) }],
  ["POST /api/presets/import", { route: presetRoutes, method: "POST", path: "/api/presets/import", body: (slots) => ({ name: "Imported", slots }) }],
  ["POST /api/slots", { route: serviceCueRoutes, method: "POST", path: "/api/slots", body: (slots) => ({ slots }) }],
  ["POST /api/views/:id/slots", { route: viewRoutes, method: "POST", path: "/api/views/wall-1/slots", body: (slots) => ({ slots, target: { kind: "default", serviceTypeId: TYPE } }) }],
  ["POST /api/views/import (a board's rows)", { route: viewRoutes, method: "POST", path: "/api/views/import", body: (slots) => bundleWith({ slots: { "view-9": { [TYPE]: slots } } }) }],
  ["POST /api/views/import (a saved layout)", { route: viewRoutes, method: "POST", path: "/api/views/import", body: (slots) => bundleWith({ presets: [{ id: "p-in", name: "In", slots, createdAt: NOW }] }) }],
  ["POST /api/views/resolve-slots", { route: viewRoutes, method: "POST", path: "/api/views/resolve-slots", body: (slots) => ({ slots }) }],
];

async function call(route: Route, p: string, method = "GET", body?: unknown): Promise<{ status: number | null; json: unknown }> {
  try {
    return await callRoute(route, p, { method, ...(body !== undefined ? { body } : {}) });
  } catch (err) {
    // What the dispatcher answers for a throw out of a route.
    return { status: replyStatus(err), json: { error: String(err) } };
  }
}

async function seed(): Promise<void> {
  for (const id of (await slotsStore.listBoards()).keys()) await slotsStore.deleteBoard(id);
  await slotsStore.createBoard("b-1", { name: "One", columnWidthIn: null, createdAt: NOW });
  await slotsStore.setDefault("b-1", TYPE, [good as never]);
  ctl.boards = await slotsStore.listBoards();
  ctl.state = {
    ...ctl.state,
    serviceTypeId: TYPE,
    planId: null,
    views: [
      { id: "wall-1", name: "Wall", kind: "slots", createdAt: "", boardId: "b-1" },
      {
        id: "pad", name: "Pad", kind: "custom", createdAt: "", layoutRev: 0,
        layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: [{ id: "g-1", x: 0, y: 0, w: 1, h: 1, z: 0, config: { type: "slots-grid", boardId: "b-1" } }] },
      },
    ] as unknown as View[],
    outputs: [{ id: "display-1", name: "Wall", viewId: "wall-1" }],
  };
  await presetsStore.save([{ id: "p-1", name: "Kept", slots: [good as never], createdAt: NOW, boardId: "b-1" }]);
  presetId = "p-1";
  await ctl.loadAllViewRawSlots(TYPE, null);
}

before(() => {
  ctl.broadcast = () => {};
});
beforeEach(seed);

describe("every route that stores slots refuses a slot of the wrong shape", () => {
  for (const [name, w] of WRITE_PATHS) {
    for (const [what, bad] of BAD_SLOTS) {
      it(`${name}: ${what} is a 400 and nothing is stored`, async () => {
        const beforeSlots = JSON.stringify(await slotsStore.allDefaults());
        const beforePresets = JSON.stringify(await presetsStore.load());
        const p = typeof w.path === "string" ? w.path : w.path();
        const r = await call(w.route, p, w.method, w.body([good, bad]));
        assert.equal(r.status, 400, `answered ${r.status}: ${JSON.stringify(r.json)}`);
        assert.match(JSON.stringify(r.json), /slot 2/, "the refusal does not name the slot");
        assert.equal(JSON.stringify(await slotsStore.allDefaults()), beforeSlots, "a board changed");
        assert.equal(JSON.stringify(await presetsStore.load()), beforePresets, "a saved layout changed");
      });
    }
  }

  it("a good slot is still taken by every one of them", async () => {
    for (const [name, w] of WRITE_PATHS) {
      await seed();
      const p = typeof w.path === "string" ? w.path : w.path();
      const r = await call(w.route, p, w.method, w.body([good, { ...good, id: "s-two", order: 1 }]));
      assert.ok(r.status === 200 || r.status === 201, `${name} answered ${r.status}: ${JSON.stringify(r.json)}`);
    }
  });
});

describe("a saved layout holding a slot the server cannot read", () => {
  const poison = async () => {
    const bad = { id: "p-bad", name: "Poisoned", slots: [good, { id: "x", order: 1, link: { kind: "pco", matchBy: "person", personId: 5 } }, null], createdAt: NOW };
    await presetsStore.save([...(await presetsStore.load()), bad as unknown as SlotPreset]);
  };

  it("is refused on apply with a 400, and the board stays usable", async () => {
    await poison();
    const r = await call(presetRoutes, "/api/presets/p-bad/apply", "POST", { viewId: "wall-1", target: { kind: "default", serviceTypeId: TYPE } });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.match(JSON.stringify(r.json), /2 slots the server cannot read/);
    assert.deepEqual((await slotsStore.getDefault("b-1", TYPE)).map((s) => s.id), ["s-good"]);
    // The next unrelated write still works: nothing half-applied is in memory.
    const next = await call(viewRoutes, "/api/views/wall-1/slots", "POST", { slots: [good], target: { kind: "default", serviceTypeId: TYPE } });
    assert.equal(next.status, 200, JSON.stringify(next.json));
  });

  it("is refused as a new board's starting layout with a 400", async () => {
    await poison();
    const r = await call(boardRoutes, "/api/boards", "POST", { name: "From it", from: { presetId: "p-bad" } });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.equal((await slotsStore.listBoards()).size, 1);
  });

  it("is listed with only its readable slots, and kept whole on disk", async () => {
    await poison();
    const r = await call(presetRoutes, "/api/presets");
    const listed = (r.json as SlotPreset[]).find((p) => p.id === "p-bad")!;
    assert.deepEqual(listed.slots.map((s) => s.id), ["s-good"]);
    const stored = (await presetsStore.load()).find((p) => p.id === "p-bad")!;
    assert.equal(stored.slots.length, 3, "the stored layout was changed");
  });
});

describe("a key that reaches the prototype chain is a 400, not a 500", () => {
  // Sorted, one per line.
  const CASES: [string, Route, string, string, unknown?][] = [
    ["DELETE override __proto__", viewRoutes, "DELETE", "/api/views/wall-1/slots/override/__proto__"],
    ["GET slot-targets __proto__", viewRoutes, "GET", "/api/views/wall-1/slot-targets?serviceTypeId=__proto__&planId=constructor"],
    ["POST promote __proto__", viewRoutes, "POST", "/api/views/wall-1/slots/promote", { planId: "__proto__" }],
    ["POST slots target planId __proto__", viewRoutes, "POST", "/api/views/wall-1/slots", { slots: [good], target: { kind: "plan", planId: "__proto__", serviceTypeId: TYPE } }],
    ["POST slots target serviceTypeId constructor", viewRoutes, "POST", "/api/views/wall-1/slots", { slots: [good], target: { kind: "default", serviceTypeId: "constructor" } }],
  ];
  for (const [name, route, method, p, body] of CASES) {
    it(name, async () => {
      const r = await call(route, p, method, body);
      assert.equal(r.status, 400, JSON.stringify(r.json));
    });
  }
});

describe("a slot target holds Planning Center ids and a real date", () => {
  // Each is a key in slots.json, and with Planning Center unreachable a plan
  // target is accepted unchecked: a 200,000-character planId was stored, and
  // every new one added to a file nothing would prune. Sorted, one per line.
  const TARGETS: [string, unknown][] = [
    ["a planId of 200,000 characters", { kind: "plan", planId: "9".repeat(200_000), serviceTypeId: TYPE }],
    ["a planId that is not digits", { kind: "plan", planId: "plan-x", serviceTypeId: TYPE }],
    ["a serviceTypeId over two lines", { kind: "default", serviceTypeId: "15\n01" }],
    ["a sortDate of 41 characters", { kind: "plan", planId: "2501", serviceTypeId: TYPE, sortDate: `2026-12-14T00:00:00.000Z${" ".repeat(17)}` }],
    ["a sortDate that is not a date", { kind: "plan", planId: "2501", serviceTypeId: TYPE, sortDate: "never" }],
  ];
  for (const [what, target] of TARGETS) {
    it(`${what} is a 400 and nothing is stored`, async () => {
      const before = JSON.stringify(await slotsStore.allOverrides());
      const r = await call(viewRoutes, "/api/views/wall-1/slots", "POST", { slots: [good], target });
      assert.equal(r.status, 400, JSON.stringify(r.json).slice(0, 300));
      assert.equal(JSON.stringify(await slotsStore.allOverrides()), before);
    });
  }

  it("a plan target with a real sortDate is taken", async () => {
    const r = await call(viewRoutes, "/api/views/wall-1/slots", "POST", { slots: [good], target: { kind: "plan", planId: "2501", serviceTypeId: TYPE, sortDate: "2026-12-14T15:00:00Z" } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  });
});

describe("a board's name and column width are bounded", () => {
  it("a name over one line is a 400", async () => {
    const r = await call(boardRoutes, "/api/boards", "POST", { name: "Left\nRight" });
    assert.equal(r.status, 400, JSON.stringify(r.json));
  });

  it("a name over 80 characters is a 400; 80 is taken", async () => {
    assert.equal((await call(boardRoutes, "/api/boards", "POST", { name: "A".repeat(81) })).status, 400);
    assert.equal((await call(boardRoutes, "/api/boards", "POST", { name: "A".repeat(80) })).status, 201);
  });

  it("a rename is held to the same rule", async () => {
    assert.equal((await call(boardRoutes, "/api/boards/b-1", "PATCH", { name: "a‮b" })).status, 400);
  });

  it("a column width over 48 inches is a 400; 48 is taken", async () => {
    assert.equal((await call(boardRoutes, "/api/boards/b-1", "PATCH", { columnWidthIn: 1e300 })).status, 400);
    assert.equal((await call(boardRoutes, "/api/boards/b-1", "PATCH", { columnWidthIn: 48 })).status, 200);
  });
});

describe("a layout object that is not an object is a 400, not a 500", () => {
  const layout = (objects: unknown[]) => ({ version: 1, canvas: { width: 1920, height: 1080 }, objects });
  // Sorted, one per line.
  const CASES: [string, string, string, (objects: unknown[]) => unknown][] = [
    ["PATCH /api/layout-templates/:id", "PATCH", "/api/layout-templates/t-1", (o) => ({ layout: layout(o) })],
    ["PATCH /api/views/:id", "PATCH", "/api/views/pad", (o) => ({ layout: layout(o) })],
    ["POST /api/layout-templates", "POST", "/api/layout-templates", (o) => ({ name: "T", layout: layout(o) })],
  ];
  for (const [name, method, p, body] of CASES) {
    for (const [what, objects] of [["null", [null]], ["no config", [{ id: "o", type: "text", x: 0 }]], ["a null child", [{ id: "c", config: { type: "container" }, children: [null] }]]] as const) {
      it(`${name}: ${what}`, async () => {
        const r = await call(viewRoutes, p, method, body([...objects]));
        assert.equal(r.status, 400, JSON.stringify(r.json));
      });
    }
  }
});
