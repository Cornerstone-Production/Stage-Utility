// Saves that arrive together all land. Each POST /api/layout-templates reads the
// list, adds one and saves it; a second request reading while the first save was
// still on its way to disk built on the list without it, and its save erased it,
// both answering 201. Eight posts 5 ms apart once kept a third of them.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-layout-templates-burst-", { home: true });
const { viewRoutes } = await import("./view-routes.js");
const { callRoute } = await import("./route-harness.js");

const layout = { objects: [], canvas: { width: 1920, height: 1080 } };

test("eight templates posted 5 ms apart are all kept, in memory and on disk", async () => {
  const posts: Promise<{ status: number | null }>[] = [];
  for (let i = 0; i < 8; i++) {
    posts.push(callRoute(viewRoutes, "/api/layout-templates", { method: "POST", body: { name: `burst-${i}`, layout } }));
    await new Promise((r) => setTimeout(r, 5));
  }
  for (const r of await Promise.all(posts)) assert.equal(r.status, 201);
  const names = (list: { name: string }[]) => list.map((t) => t.name).sort();
  const want = Array.from({ length: 8 }, (_, i) => `burst-${i}`);
  const listed = (await callRoute(viewRoutes, "/api/layout-templates")) as unknown as { json: { name: string }[] };
  assert.deepEqual(names(listed.json), want, "a save that answered 201 is missing from the list");
  const onDisk = JSON.parse(await fs.readFile(path.join(TMP, "layout-templates.json"), "utf8")) as { name: string }[];
  assert.deepEqual(names(onDisk), want, "a save that answered 201 is missing from the file");
});

test("two hundred templates posted at once are all kept", async () => {
  const before = ((await callRoute(viewRoutes, "/api/layout-templates")) as unknown as { json: unknown[] }).json.length;
  const posts = Array.from({ length: 200 }, (_, i) =>
    callRoute(viewRoutes, "/api/layout-templates", { method: "POST", body: { name: `at-once-${i}`, layout } }),
  );
  for (const r of await Promise.all(posts)) assert.equal(r.status, 201);
  const onDisk = JSON.parse(await fs.readFile(path.join(TMP, "layout-templates.json"), "utf8")) as unknown[];
  assert.equal(onDisk.length - before, 200, "saves that answered 201 are missing from the file");
});
