// The address of a stored layout the reader skips stays taken, and never at the cost of a
// layout that can be read: a readable layout's stored address outranks it, so no public
// address moves. Each path that hands out an address is held on its own: the read (a
// stored layout with no slug yet) and the save (a new layout).

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dir = tempDataDir("stage-servicecue-reserved-slugs-", { home: true });
const file = join(dir, "servicecue-layouts.json");
const SEEDED = [
  { id: "a", name: "Front", slug: "front", order: 0, columnRoles: [] },
  { id: "b", name: "Stage", order: 1, columnRoles: [] },
  // Columns that are not a list: skipped by the reader, their addresses kept.
  { id: "u1", name: "Old front", slug: "front", order: 2, columnRoles: "oops" },
  { id: "u2", name: "Old stage", slug: "stage", order: 3, columnRoles: "oops" },
  { id: "u3", name: "Old lights", slug: "lights", order: 4, columnRoles: "oops" },
];
writeFileSync(file, JSON.stringify(SEEDED));

const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { servicecuePublisher } = await import("../servicecue-publisher-instance.js");
const { callRoute } = await import("./route-harness.js");
servicecuePublisher.nudge = () => undefined;

type Layout = { id: string; slug?: string };
const slugs = (list: unknown) => Object.fromEntries((list as Layout[]).map((l) => [l.id, l.slug]));

describe("an address a skipped stored layout holds", () => {
  it("does not move a readable layout that already has it, and a read gives it to no layout that has none", async () => {
    const got = await callRoute(serviceCueRoutes, "/api/servicecue/layouts");
    assert.equal(got.status, 200, got.body);
    assert.deepEqual(slugs(got.json), { a: "front", b: "stage-2" });
    const onDisk = JSON.parse(readFileSync(file, "utf8")) as Layout[];
    assert.equal(onDisk.find((l) => l.id === "a")?.slug, "front", "the readable layout's public address moved on disk");
  });

  it("is not handed to a layout a save adds", async () => {
    const got = await callRoute(serviceCueRoutes, "/api/servicecue/layouts");
    const r = await callRoute(serviceCueRoutes, "/api/servicecue/layouts", {
      method: "POST",
      body: { layouts: [...(got.json as unknown[]), { id: "n", name: "Lights", order: 5, columnRoles: [] }] },
    });
    assert.equal(r.status, 200, r.body);
    assert.equal(slugs(r.json).n, "lights-2", "the save answered with an address a stored layout holds");
  });
});
