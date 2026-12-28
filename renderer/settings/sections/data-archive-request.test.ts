// The archive panel read the reply as JSON before it looked at the status, and
// waited for ever. A proxy's HTML 502 surfaced as "Unexpected token <", and a
// stalled upload left the panel busy until the page was reloaded.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { fakeNetwork, ok } from "@main/services/fixtures/fake-network";
import { postArchive } from "./data-archive-request.js";

const BYTES = new ArrayBuffer(4);

describe("postArchive", () => {
  test("a non-JSON error answer reports its status, not a parse error", async (t) => {
    fakeNetwork({ "POST /api/archive/inspect": () => new Response("<html>Bad Gateway</html>", { status: 502 }) }, t);
    await assert.rejects(
      postArchive("/api/archive/inspect", BYTES, { failure: "Could not read that archive." }),
      (e: Error) => e.message === "Could not read that archive. (HTTP 502)",
    );
  });

  test("the route's own error text wins when it sent one", async (t) => {
    fakeNetwork({ "POST /api/archive/import": () => Response.json({ error: "That is not an archive." }, { status: 400 }) }, t);
    await assert.rejects(postArchive("/api/archive/import", BYTES, { failure: "Import failed." }), /That is not an archive\./);
  });

  test("a stalled request ends, and says it ran out of time", { timeout: 3000 }, async (t) => {
    // Never answered: the request ends only when it is aborted.
    fakeNetwork({ "POST /api/archive/import": () => new Promise(() => {}) }, t);
    await assert.rejects(
      postArchive("/api/archive/import", BYTES, { failure: "Import failed.", timeoutMs: 20 }),
      /Import failed\. The server did not answer in time/,
    );
  });

  test("a good answer is returned parsed", async (t) => {
    fakeNetwork({ "POST /api/archive/import": { added: [] } }, t);
    assert.deepEqual(await postArchive("/api/archive/import", BYTES, { failure: "x" }), { added: [] });
  });
});

describe("postArchive, further", () => {
  test("a body that stalls after the headers is a timeout, not 'not readable'", { timeout: 3000 }, async (t) => {
    // The headers arrive; the body never does, until the request is aborted.
    fakeNetwork(
      {
        "POST /api/archive/import": (req) => ({
          ok: true,
          status: 200,
          json: () => new Promise((_r, reject) => req.signal?.addEventListener("abort", () => reject(req.signal?.reason))),
        }),
      },
      t,
    );
    await assert.rejects(
      postArchive("/api/archive/import", BYTES, { failure: "Import failed.", timeoutMs: 20 }),
      (e: Error) => /Import failed\. The server did not answer in time/.test(e.message),
    );
  });

  test("it is a write: a shared read sent before it is not joined by one sent after", async (t) => {
    const { invoke } = await import("../../lib/api.js");
    const waiting: Array<() => void> = [];
    const net = fakeNetwork(
      {
        "POST /api/archive/import": { added: [] },
        "GET /api/pco/live": () => new Promise((resolve) => waiting.push(() => resolve(ok({ mode: "none" })))),
      },
      t,
    );
    const before = invoke("pco:getLive");
    await postArchive("/api/archive/import", BYTES, { failure: "x" });
    const after = invoke("pco:getLive");
    for (const w of waiting.splice(0)) w();
    await Promise.all([before, after]);
    assert.equal(net.sent("GET /api/pco/live").length, 2, "a read sent after the import joined one sent before it");
  });
});
