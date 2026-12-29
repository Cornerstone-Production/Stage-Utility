// The patch exports while patch.json is there and cannot be read: a directory where
// the file should be (EISDIR, which fails the read for root as well). The store
// serves the seed sheets so the server keeps running, and an export of those is the
// answer these must not give: the CSV would be a header row, the plan export would
// leave the patch out, and either reads as "this install has no patch". Both refuse in
// the words GET /api/patch uses. Its own file, because a store reads its file once.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";
import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("patch-export-unreadable-");
await fs.mkdir(path.join(TMP, "patch.json"));
recordConsole();

const { callRoute } = await import("./route-harness.js");
const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { viewsStore } = await import("../views-store.js");
const { slotsStore } = await import("../slots-store.js");
const { buildPlanBundle, planExportPreview } = await import("../plan-export.js");

const TYPES = { listServiceTypes: async () => [{ id: "st-1", name: "Sunday AM" }] };
const failure = (p: Promise<unknown>) => p.then(() => ({ status: 200, message: "" }), (err: { status?: number; message?: string }) => ({ status: err.status, message: err.message }));

describe("patch exports with an unreadable patch.json", () => {
  for (const format of ["csv", "xlsx"]) {
    it(`GET /api/patch/export?format=${format} is a 503 in the words /api/patch uses`, async () => {
      const page = await failure(callRoute(serviceCueRoutes, "/api/patch", { method: "GET" }));
      const exported = await failure(callRoute(serviceCueRoutes, `/api/patch/export?sheetId=analog&format=${format}`, { method: "GET" }));
      assert.equal(exported.status, 503, "answered an export of the seed sheets");
      assert.equal(exported.message, "patch.json could not be read (EISDIR)");
      assert.equal(exported.message, page.message);
    });
  }

  it("a plan export that carries the patch refuses; one that leaves it out still builds", async () => {
    await viewsStore.save([{ id: "v", name: "v", kind: "slots", createdAt: 0, layout: null, boardId: "v" }] as never);
    await slotsStore.createBoard("v", { name: "Wall", columnWidthIn: null, createdAt: "" });
    await slotsStore.setDefault("v", "st-1", [{ id: "a", link: { kind: "static", label: "a", color: "#334455" } }] as never);
    const opts = { serviceTypeId: "st-1", slots: "type" as const, presets: false };

    const refused = await failure(buildPlanBundle({ ...opts, patch: true }, TYPES));
    assert.equal(refused.status, 503);
    assert.equal(refused.message, "patch.json could not be read (EISDIR)");

    const without = await buildPlanBundle({ ...opts, patch: false }, TYPES);
    assert.equal(without.sideData.patchVariants, undefined);
  });

  it("the dialog's preview, which counts the patch, refuses with the file", async () => {
    const refused = await failure(planExportPreview("st-1", "type", TYPES));
    assert.equal(refused.status, 503);
  });
});
