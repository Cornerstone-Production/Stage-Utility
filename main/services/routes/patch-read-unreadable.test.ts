// GET /api/patch on a patch.json that exists and cannot be read (EACCES). The seed sheets are
// not the operator's patch: /patch would call them "No patch has been set up yet" and the
// editor would offer a blank patch to save, so the read is a 503 in the words
// /api/stageplots/patch uses, and a save is refused by the store while the file is unread.
// Its own file, because a store reads its file once. Skipped as root, which mode bits do not stop.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const SKIP = process.getuid?.() === 0 && "mode bits do not stop root";
const TMP = tempDataDir("patch-unreadable-");
const FILE = path.join(TMP, "patch.json");
const ORIGINAL = JSON.stringify({ sheets: [], updatedAt: "2026-01-01T00:00:00.000Z" });
await fs.writeFile(FILE, ORIGINAL);
await fs.chmod(FILE, 0o000);
const quiet = console.error;
console.error = () => undefined;

const { callRoute } = await import("./route-harness.js");
const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { stageplotsRoutes } = await import("./stageplots-routes.js");

after(async () => {
  console.error = quiet;
  await fs.chmod(FILE, 0o600);
});

const status = (p: Promise<unknown>) => p.then(() => ({ status: 200, message: "" }), (err: { status?: number; message?: string }) => ({ status: err.status, message: err.message }));

test("an unreadable patch.json is a 503 on /api/patch, in the words /api/stageplots/patch uses", { skip: SKIP }, async () => {
  const patch = await status(callRoute(serviceCueRoutes, "/api/patch", { method: "GET" }));
  const plots = await status(callRoute(stageplotsRoutes, "/api/stageplots/patch", { method: "GET" }));
  assert.equal(patch.status, 503, "answered the seed sheets");
  assert.equal(patch.message, "patch.json could not be read (EACCES)");
  assert.equal(patch.message, plots.message);
});

test("a save while the file is unreadable is refused and the file is left alone", { skip: SKIP }, async () => {
  const sheet = { id: "main", name: "Main", kind: "analog", devices: [], endpoints: [], variants: [], assignments: { byServiceType: {}, byPlan: {} } };
  const saved = await status(callRoute(serviceCueRoutes, "/api/patch", { method: "POST", body: { file: { sheets: [sheet], updatedAt: "" } } }));
  assert.equal(saved.status, 503);
  assert.match(saved.message ?? "", /was not saved: it could not be read/);
  await fs.chmod(FILE, 0o600);
  assert.equal(await fs.readFile(FILE, "utf-8"), ORIGINAL);
});
