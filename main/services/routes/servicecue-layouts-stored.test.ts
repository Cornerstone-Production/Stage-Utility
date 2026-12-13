// What a ServiceCue install already holds keeps working through this build's checks:
//
//   - a layout stored by an older build over a size limit reads, publishes and saves back;
//   - a stored layout the reader skips keeps its name, address and id, so no new or imported
//     layout takes them, and an import writes it back untouched;
//   - a role seeded from a category name of any length saves, and so does a layout that uses it.
//
// The file is written before any store loads, so the first read is the one a restart makes.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dir = tempDataDir("stage-servicecue-layouts-stored-", { home: true });
const file = join(dir, "servicecue-layouts.json");
const LONG_NAME = "Front of house ".repeat(17).trim(); // 254 characters, as a v1.30.0 install could store
const LONG_COLUMN = "role-" + "x".repeat(600);
const OVER = { id: "over", name: LONG_NAME, slug: "over", order: 0, columnRoles: [LONG_COLUMN] };
// Columns that are not a list: skipped by the reader, kept on disk.
const UNREADABLE = { id: "u1", name: "Audio", slug: "front", order: 9, columnRoles: "oops" };
writeFileSync(file, JSON.stringify([OVER, UNREADABLE]));

const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { appSource, servicecuePublisher } = await import("../servicecue-publisher-instance.js");
const { callRoute } = await import("./route-harness.js");
const { stageController } = await import("../stage-controller.js");
const { applyViewBundle } = await import("../view-import.js");
const { acceptedDoc, harness, installPublisherHooks, publishAll } = await import("../fixtures/publisher-harness.js");
installPublisherHooks();
servicecuePublisher.nudge = () => undefined;

type Layout = { id: string; name: string; slug?: string; columnRoles?: string[] };
const stored = () => JSON.parse(readFileSync(file, "utf8")) as Layout[];
const list = async () => (await callRoute(serviceCueRoutes, "/api/servicecue/layouts")).json as Layout[];
const save = (layouts: unknown) => callRoute(serviceCueRoutes, "/api/servicecue/layouts", { method: "POST", body: { layouts } });

async function published(): Promise<Layout[]> {
  const h = await harness();
  h.source.layouts = () => appSource.layouts();
  await publishAll(h);
  return JSON.parse(acceptedDoc(h, "servicecue-layouts") ?? assert.fail("the page did not accept the layouts document")) as Layout[];
}

const bundle = (layouts: unknown[], views: unknown[] = [{ id: "view-1", name: "Imported", kind: "script", createdAt: 0 }]) =>
  ({
    kind: "stage-utility-view", version: 1, appVersion: "1.0.0",
    createdAt: "2026-08-17T00:00:00.000Z", source: { server: "Elsewhere" },
    views, sideData: { slots: {}, notes: {}, serviceCueLayouts: layouts },
    targets: { osc: [], rosstalk: [] }, images: {},
  }) as never;

describe("a layout an older build stored over a size limit", () => {
  it("reads, is published whole, and saves back as it is", async () => {
    const got = await list();
    assert.deepEqual(got.map((l) => l.id), ["over"], "the reader skipped a layout for its size");
    const sent = await published();
    assert.equal(sent[0]?.name, LONG_NAME);
    assert.deepEqual(sent[0]?.columnRoles, [LONG_COLUMN]);
    const r = await save(got);
    assert.equal(r.status, 200, r.body);
  });

  it("takes a column added beside a stored over-limit one, and refuses a new over-limit column", async () => {
    const got = await list();
    const over = got.find((l) => l.id === "over")!;
    const added = await save(got.map((l) => (l.id === "over" ? { ...l, columnRoles: [...(over.columnRoles ?? []), "role-audio"] } : l)));
    assert.equal(added.status, 200, added.body.slice(0, 200));
    const tooLong = await save(got.map((l) => (l.id === "over" ? { ...l, columnRoles: [...(over.columnRoles ?? []), "role-" + "y".repeat(600)] } : l)));
    assert.equal(tooLong.status, 400, "a new 605-character column was taken");
  });

  it("is still refused as a new value: a name past the limit on a layout the save adds", async () => {
    const r = await save([...(await list()), { id: "new", name: "N".repeat(201), order: 3 }]);
    assert.equal(r.status, 400, r.body);
  });
});

describe("a stored layout the reader skips keeps what it holds", () => {
  it("its name: a save may not give it to another layout", async () => {
    const r = await save([...(await list()), { id: "n1", name: "audio", order: 1, columnRoles: [] }]);
    assert.equal(r.status, 400, r.body);
    assert.match(r.body, /cannot read is called/);
  });

  it("its id: a save may not reuse it", async () => {
    const r = await save([...(await list()), { id: "u1", name: "Sound", order: 1, columnRoles: [] }]);
    assert.equal(r.status, 400, r.body);
  });

  it("its address: a new layout whose name makes it gets another", async () => {
    const r = await save([...(await list()), { id: "n2", name: "Front", order: 2, columnRoles: [] }]);
    assert.equal(r.status, 200, r.body);
    assert.equal(stored().find((l) => l.id === "n2")?.slug, "front-2");
  });

  it("through a view import, which renames, re-addresses, keeps it out, and writes it back untouched", async () => {
    await applyViewBundle(bundle([
      { id: "i1", name: "Audio", order: 4, columnRoles: [] },
      { id: "i2", name: "Front", slug: "front", order: 5, columnRoles: [] },
      { id: "u1", name: "Other", order: 6, columnRoles: [] },
    ]));
    const after = stored();
    assert.deepEqual(after.find((l) => l.id === "u1"), UNREADABLE, "the import lost or replaced the unreadable layout");
    assert.equal(after.filter((l) => l.id === "u1").length, 1, "the import stored a second layout with its id");
    assert.equal(after.find((l) => l.id === "i1")?.name, "Audio 2");
    assert.notEqual(after.find((l) => l.id === "i2")?.slug, "front");
  });
});

describe("a role seeded from a long category name", () => {
  it("has an id within the limit, keeps the name whole, and saves with a layout that uses it", async () => {
    const category = "C".repeat(300);
    mock.method(stageController, "listServiceCueNoteCategories", async () => [category]);
    // Seeding makes nothing without Planning Center credentials; nothing here asks Planning Center.
    const creds = stageController as unknown as { pcoAppId: string | null; pcoSecret: string | null };
    creds.pcoAppId = "app";
    creds.pcoSecret = "secret";
    const seeded = await callRoute(serviceCueRoutes, "/api/servicecue/roles/seed", { method: "POST", body: { serviceTypeId: "100" } });
    creds.pcoAppId = null;
    creds.pcoSecret = null;
    mock.restoreAll();
    assert.equal(seeded.status, 200, seeded.body);
    const role = (seeded.json as { id: string; name: string; members: string[] }[]).find((r) => r.name === category)!;
    assert.ok(role.id.length <= 200, `a seeded id of ${role.id.length} characters`);
    assert.deepEqual(role.members, [category], "the member was cut, so it would never match its category");
    const roles = await callRoute(serviceCueRoutes, "/api/servicecue/roles", { method: "POST", body: { roles: seeded.json } });
    assert.equal(roles.status, 200, roles.body);
    const r = await save([...(await list()), { id: "uses", name: "Uses it", order: 7, columnRoles: [role.id] }]);
    assert.equal(r.status, 200, r.body);
  });
});
