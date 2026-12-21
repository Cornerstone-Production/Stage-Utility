// heldFetch settles exactly the request it belongs to, and behaves like fetch on abort.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { heldFetch } from "./test-held-fetch.js";

describe("heldFetch", () => {
  test("a second settle throws and leaves the other request outstanding", () => {
    const held = heldFetch();
    void held.fetch("/a");
    void held.fetch("/b");
    const [first] = held.outstanding;
    first.respond();
    assert.throws(() => first.respond(), /already settled/);
    assert.throws(() => first.fail(new Error("x")), /already settled/);
    assert.deepEqual(held.outstanding.map((r) => r.url), ["/b"], "a double settle took another request with it");
  });

  test("aborting rejects with an AbortError and leaves the in-flight set", async () => {
    const held = heldFetch();
    const ctl = new AbortController();
    const p = held.fetch("/a", { signal: ctl.signal });
    void held.fetch("/b");
    ctl.abort();
    await assert.rejects(p, (e: Error) => e.name === "AbortError");
    assert.deepEqual(held.outstanding.map((r) => r.url), ["/b"], "an aborted request is still counted in flight");
    // settling it afterwards is the test's mistake, not a silent no-op
    assert.throws(() => held.sent[0].respond(), /already settled/);
  });

  test("a request that is already aborted never goes in flight", async () => {
    const held = heldFetch();
    const ctl = new AbortController();
    ctl.abort();
    await assert.rejects(held.fetch("/a", { signal: ctl.signal }), (e: Error) => e.name === "AbortError");
    assert.equal(held.outstanding.length, 0);
  });

  test("an abort after the response changes nothing", async () => {
    const held = heldFetch();
    const ctl = new AbortController();
    const p = held.fetch("/a", { signal: ctl.signal });
    held.outstanding[0].respond();
    await p;
    ctl.abort();
    assert.equal(held.outstanding.length, 0);
  });
});
