// GET /api/stageplots/patch: the patch a linked connection point resolves against. Its own
// file, because it starts on a damaged patch.json, and a store reads its file once.
//
// The point of the route: a patch that cannot be read is a 503 the editor and /stageplots
// show as "unlinked · patch sheet unavailable", never the seed sheets, against which every
// link would read "device removed".

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("stageplots-patch-route-");
await fs.writeFile(path.join(TMP, "patch.json"), "{ not json");
const quiet = console.error;
console.error = () => undefined;

const { callRoute } = await import("./route-harness.js");
const { stageplotsRoutes } = await import("./stageplots-routes.js");
const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { patchStore } = await import("../patch-store.js");

after(async () => {
  console.error = quiet;
});

test("a damaged patch.json is a 503, not the seed sheets, until a patch is saved over it", async () => {
  const before = await callRoute(stageplotsRoutes, "/api/stageplots/patch", { method: "GET" }).catch((err: { status?: number }) => ({ status: err.status }));
  assert.equal(before.status, 503);
  // /api/patch keeps answering the seeds for a damaged file, so the editor can open and save over it.
  const seeds = await callRoute(serviceCueRoutes, "/api/patch", { method: "GET" });
  assert.equal(seeds.status, 200);
  assert.equal((seeds.json as { sheets: unknown[] }).sheets.length, 4);

  const saved = await patchStore.save({ sheets: [{ id: "main", name: "Main patch", kind: "analog", devices: [], endpoints: [], variants: [], assignments: { byServiceType: {}, byPlan: {} } }], updatedAt: "" });
  const r = await callRoute(stageplotsRoutes, "/api/stageplots/patch", { method: "GET" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, saved);
});
