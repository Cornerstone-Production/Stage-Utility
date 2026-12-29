// The patch exports while patch.json is damaged JSON. The store sets the file aside and
// serves the seed sheets in its place until something is saved over them, so GET
// /api/patch answers those (the editor can open and save over the damage). An export of
// them is not the operator's patch: the CSV would be a header row and the plan export
// would leave the patch out, so both refuse. Its own file, because a store reads its file once.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";
import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("patch-export-damaged-");
await fs.writeFile(path.join(TMP, "patch.json"), '{"sheets": [{"id": ');
recordConsole();

const { callRoute } = await import("./route-harness.js");
const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { viewsStore } = await import("../views-store.js");
const { slotsStore } = await import("../slots-store.js");
const { buildPlanBundle } = await import("../plan-export.js");

const TYPES = { listServiceTypes: async () => [{ id: "st-1", name: "Sunday AM" }] };
const failure = (p: Promise<unknown>) => p.then(() => ({ status: 200, message: "" }), (err: { status?: number; message?: string }) => ({ status: err.status, message: err.message }));
const DAMAGED = "patch.json was damaged and set aside, and nothing has been saved since (error)";

describe("patch exports with a damaged patch.json", () => {
  for (const format of ["csv", "xlsx"]) {
    it(`GET /api/patch/export?format=${format} is a 503`, async () => {
      const exported = await failure(callRoute(serviceCueRoutes, `/api/patch/export?sheetId=analog&format=${format}`, { method: "GET" }));
      assert.equal(exported.status, 503, "answered an export of the seed sheets");
      assert.equal(exported.message, DAMAGED);
    });
  }

  it("a plan export that carries the patch refuses", async () => {
    await viewsStore.save([{ id: "v", name: "v", kind: "slots", createdAt: 0, layout: null, boardId: "v" }] as never);
    await slotsStore.createBoard("v", { name: "Wall", columnWidthIn: null, createdAt: "" });
    await slotsStore.setDefault("v", "st-1", [{ id: "a", link: { kind: "static", label: "a", color: "#334455" } }] as never);
    const refused = await failure(buildPlanBundle({ serviceTypeId: "st-1", slots: "type", patch: true, presets: false }, TYPES));
    assert.equal(refused.status, 503);
    assert.equal(refused.message, DAMAGED);
  });
});
