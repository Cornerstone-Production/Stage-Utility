// invoke("spl:getHistory") — a service with no sound record.
//
// GET /api/spl/history/:key answers 404 for a key with no record, as /series
// does. Both History readers treat the answer null as "no sound recorded" and a
// rejection as "could not read it", so the 404 has to come back as null here or
// every service without a meter would read as a failure.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { reply } from "../test-fixtures/fetch-log.js";

const { invoke } = await import("./api.js");

const real = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = real;
});

function answer(status: number, json: unknown) {
  globalThis.fetch = (async () => reply(status, json)) as unknown as typeof fetch;
}

describe("spl:getHistory", () => {
  it("a 404 is null, not an error", async () => {
    answer(404, { error: "no SPL record for this service" });
    assert.equal(await invoke("spl:getHistory", { serviceKey: "a:b:c" }), null);
  });

  it("a record is returned as sent", async () => {
    answer(200, { serviceKey: "a:b:c", items: [] });
    assert.deepEqual(await invoke("spl:getHistory", { serviceKey: "a:b:c" }), { serviceKey: "a:b:c", items: [] });
  });

  it("a server error is still an error", async () => {
    answer(500, { error: "boom" });
    await assert.rejects(invoke("spl:getHistory", { serviceKey: "a:b:c" }), /boom/);
  });
});
