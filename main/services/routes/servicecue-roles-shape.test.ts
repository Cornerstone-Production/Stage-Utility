// A category role save takes text where text belongs, within bounds, and says no otherwise:
// an object member used to be stored, and published, as "[object Object]".

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-servicecue-roles-shape-", { home: true });

const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { servicecuePublisher } = await import("../servicecue-publisher-instance.js");
const { callRoute } = await import("./route-harness.js");
const { cleanRoles, serviceCueRolesStore } = await import("../servicecue-roles-store.js");
servicecuePublisher.nudge = () => undefined;

const post = (roles: unknown) => callRoute(serviceCueRoutes, "/api/servicecue/roles", { method: "POST", body: { roles } });

describe("POST /api/servicecue/roles", () => {
  it("refuses a role whose members, id or name are not text within bounds, with a 400", async () => {
    for (const role of [
      { id: "r", name: "R", members: ["a", { x: 1 }] },
      { id: "r", name: "R", members: "Audio" },
      { id: "r", name: "R", members: [null] },
      { id: 5, name: "R", members: [] },
      { id: "r", name: "N".repeat(501), members: [] },
      { id: "i".repeat(201), name: "R", members: [] },
      { id: "r", name: "R", members: ["M".repeat(501)] },
      { id: "r", name: "R", members: Array.from({ length: 201 }, (_, i) => `m${i}`) },
    ]) {
      const r = await post([role]);
      assert.equal(r.status, 400, JSON.stringify(role).slice(0, 80));
    }
    const before = await callRoute(serviceCueRoutes, "/api/servicecue/roles");
    assert.deepEqual(before.json, []);
  });

  it("refuses more roles than the limit", async () => {
    const r = await post(Array.from({ length: 501 }, (_, i) => ({ id: `r${i}`, name: `R${i}`, members: [] })));
    assert.equal(r.status, 400, r.body);
  });

  it("saves a role's id, name and members, and drops any other field", async () => {
    const r = await post([{ id: "r", name: " Audio ", members: ["Audio", " Audio/Visual "], lanAddress: "192.0.2.10" }]);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json, [{ id: "r", name: "Audio", members: ["Audio", "Audio/Visual"] }]);
  });
});

describe("a role stored past a limit", () => {
  const LONG = "L".repeat(600);
  it("saves back as it is, and a role the save adds with the same lengths is refused", async () => {
    await serviceCueRolesStore.save([{ id: "long", name: LONG, members: [LONG] }]);
    const got = await callRoute(serviceCueRoutes, "/api/servicecue/roles");
    const back = await post(got.json);
    assert.equal(back.status, 200, back.body.slice(0, 200));
    const withNewName = await post([...(got.json as unknown[]), { id: "new1", name: LONG, members: [] }]);
    assert.equal(withNewName.status, 400, "a new 600-character name was taken");
    const withNewMember = await post([...(got.json as unknown[]), { id: "new2", name: "New", members: [LONG] }]);
    assert.equal(withNewMember.status, 400, "a new 600-character member was taken");
  });
});

describe("two roles saves at once", () => {
  const LONG = "L".repeat(600);
  it("each is checked against the roles committed when it runs, not a read taken before the other landed", async () => {
    // Stored past the limit, so a save keeping the long name as it is passes.
    await serviceCueRolesStore.save([{ id: "long", name: LONG, members: [] }]);
    // One save renames it short; the other, sent at the same moment from the same
    // page, still carries the long name. Against the roles committed when it runs
    // (renamed), the long name is new, and refused.
    const [rename, stale] = await Promise.all([
      post([{ id: "long", name: "Short", members: [] }]),
      post([{ id: "long", name: LONG, members: [] }]),
    ]);
    assert.equal(rename.status, 200);
    assert.equal(stale.status, 400, "a 600-character name was saved over the rename, checked against a read from before it");
    assert.deepEqual((await serviceCueRolesStore.load()).map((r) => r.name), ["Short"]);
  });
});

describe("cleanRoles, which a restore runs", () => {
  it("leaves out a member that is not text rather than writing what String() makes of it", () => {
    assert.deepEqual(cleanRoles([{ id: "r", name: "R", members: ["a", { x: 1 }, 7, null] }]), [{ id: "r", name: "R", members: ["a"] }]);
  });
});

describe("role ids, which layouts name roles by", () => {
  it("refuses two roles with one id, or an empty id, with a 400, and stores nothing", async () => {
    await serviceCueRolesStore.save([]);
    for (const roles of [
      [{ id: "r1", name: "A", members: [] }, { id: "r1", name: "B", members: [] }],
      [{ id: "", name: "A", members: [] }],
    ]) {
      const r = await post(roles);
      assert.equal(r.status, 400, JSON.stringify(roles));
    }
    assert.deepEqual(await serviceCueRolesStore.load(), []);
  });

  it("saves back a repeat already stored, and refuses one the save adds", async () => {
    const twins = [{ id: "r1", name: "A", members: [] }, { id: "r1", name: "B", members: [] }];
    await serviceCueRolesStore.save(twins);
    assert.equal((await post(twins)).status, 200);
    const more = await post([...twins, { id: "r1", name: "C", members: [] }]);
    assert.equal(more.status, 400, more.body);
    assert.match(String((more.json as { error?: string }).error), /"r1"/);
  });
});
