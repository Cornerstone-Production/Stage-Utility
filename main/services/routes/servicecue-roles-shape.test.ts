// A category role save takes text where text belongs, within bounds, and says no otherwise:
// an object member used to be stored, and published, as "[object Object]".

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-servicecue-roles-shape-", { home: true });

const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { servicecuePublisher } = await import("../servicecue-publisher-instance.js");
const { callRoute } = await import("./route-harness.js");
const { cleanRoles } = await import("../servicecue-roles-store.js");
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

describe("cleanRoles, which a restore runs", () => {
  it("leaves out a member that is not text rather than writing what String() makes of it", () => {
    assert.deepEqual(cleanRoles([{ id: "r", name: "R", members: ["a", { x: 1 }, 7, null] }]), [{ id: "r", name: "R", members: ["a"] }]);
  });
});
