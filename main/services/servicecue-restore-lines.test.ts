// What a restore goes around in the ServiceCue roles and landing page settings is said, one
// [config-snapshot] line per field: a backup is never refused for one of them, so the line
// is the only place an operator can see what did not come back.

import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-servicecue-restore-lines-", { home: true });
const { restoreCheckFor } = await import("./stores.js");

afterEach(() => mock.restoreAll());

async function restore(file: string, raw: unknown): Promise<{ value: unknown; said: string[] }> {
  const warn = mock.method(console, "warn", () => undefined);
  const result = await restoreCheckFor(file)!(raw);
  assert.ok(result.ok, JSON.stringify(result));
  return { value: result.value, said: warn.mock.calls.map((c) => String(c.arguments[0])) };
}

describe("a restored servicecue-roles.json", () => {
  it("says members that are not a list, which restore as none", async () => {
    const { value, said } = await restore("servicecue-roles.json", [{ id: "r1", name: "Audio", members: "Audio" }]);
    assert.deepEqual(value, [{ id: "r1", name: "Audio", members: [] }]);
    assert.deepEqual(said, ['[config-snapshot] restore: servicecue-roles.json role 1\'s members was "Audio"; restored as none, as they are not a list']);
  });

  it("says a dropped role even when a kept role has its id", async () => {
    const { value, said } = await restore("servicecue-roles.json", [
      { id: "r1", name: "Audio", members: ["Audio"] },
      { id: "r1", name: "   ", members: [] },
    ]);
    assert.deepEqual(value, [{ id: "r1", name: "Audio", members: ["Audio"] }]);
    assert.equal(said.length, 1, JSON.stringify(said));
    // Named, never shown: an entry may hold anything.
    assert.match(said[0]!, /^\[config-snapshot\] restore: servicecue-roles\.json entry 2 \(id "r1", " {3}"\) \(content not shown\); /);
  });
});

describe("a restored servicecue-config.json", () => {
  it("says service type ids that are not a list, which restore as none", async () => {
    const { value, said } = await restore("servicecue-config.json", { serviceTypeIds: "123" });
    assert.deepEqual(value, { serviceTypeIds: [] });
    assert.deepEqual(said, ['[config-snapshot] restore: servicecue-config.json serviceTypeIds was "123"; restored as no service types']);
  });

  it("says service type ids that are missing as missing", async () => {
    const { value, said } = await restore("servicecue-config.json", {});
    assert.deepEqual(value, { serviceTypeIds: [] });
    assert.deepEqual(said, ["[config-snapshot] restore: servicecue-config.json serviceTypeIds is missing; restored as no service types"]);
  });
});
