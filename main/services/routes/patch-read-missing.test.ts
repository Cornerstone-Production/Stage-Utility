// GET /api/patch on an install with no patch.json: the seed sheets, as it always answered. A
// file that does not exist is a patch not yet set up, not a read that failed (that is
// patch-read-unreadable.test.ts). Its own file, because a store reads its file once.

import assert from "node:assert/strict";
import { test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("patch-missing-");
const { callRoute } = await import("./route-harness.js");
const { serviceCueRoutes } = await import("./servicecue-routes.js");

test("a missing patch.json answers the four seed sheets with 200", async () => {
  const r = await callRoute(serviceCueRoutes, "/api/patch", { method: "GET" });
  assert.equal(r.status, 200);
  assert.equal((r.json as { sheets: unknown[] }).sheets.length, 4);
});

// A file that is not there is a fact, not a failure: the export is the empty sheet it always was.
test("a missing patch.json exports a seed sheet as a header-only CSV with 200", async () => {
  const r = await callRoute(serviceCueRoutes, "/api/patch/export?sheetId=analog&format=csv", { method: "GET" });
  assert.equal(r.status, 200);
  assert.equal(r.body.trim().split("\n").length, 1);
});
