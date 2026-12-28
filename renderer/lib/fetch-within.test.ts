// fetchWithin is the one place a request's timeout is armed and read. sendAsAsked
// (every api call), fetchDownload and postArchive (the archive upload) each had their
// own copy of the same fetch, signal and TimeoutError block; they all go through it now.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { fakeNetwork } from "../../main/services/fixtures/fake-network.js";
import { fetchWithin, isTimeoutError } from "./api.js";

/** A read that never answers; the network rejects it with the signal's reason when it aborts. */
const STALLS = () => new Promise<never>(() => {});

describe("fetchWithin", () => {
  test("returns the response, passing init through with a signal armed", async (t) => {
    const net = fakeNetwork({ "POST /x": () => new Response("ok") }, t);
    const res = await fetchWithin("/x", { method: "POST", headers: { A: "b" } }, 1000);
    assert.equal(await res.text(), "ok");
    const init = net.sent("POST /x")[0]!.init!;
    assert.equal(init.method, "POST");
    assert.deepEqual(init.headers, { A: "b" });
    assert.ok(init.signal, "no timeout signal was armed");
  });

  test("running out of time is 'Request to <path> timed out', and isTimeoutError says so", { timeout: 3000 }, async (t) => {
    fakeNetwork({ "GET /slow": STALLS }, t);
    await assert.rejects(fetchWithin("/slow", {}, 20), (e: Error) => e.message === "Request to /slow timed out" && isTimeoutError(e));
  });

  test("running out of time is the caller's Error when it brings one", { timeout: 3000 }, async (t) => {
    fakeNetwork({ "GET /slow": STALLS }, t);
    await assert.rejects(
      fetchWithin("/slow", {}, 20, (cause) => new Error("custom", { cause })),
      (e: Error) => e.message === "custom" && isTimeoutError(e),
    );
  });

  test("a signal of the caller's own is used, not a timeout", async (t) => {
    const net = fakeNetwork({ "GET /x": () => new Response("ok") }, t);
    const own = new AbortController();
    await fetchWithin("/x", { signal: own.signal }, 1000);
    assert.equal(net.sent("GET /x")[0]!.signal, own.signal);
  });

  test("any other failure comes through as it was", async (t) => {
    const boom = new TypeError("Failed to fetch");
    fakeNetwork({
      "GET /x": () => {
        throw boom;
      },
    }, t);
    await assert.rejects(fetchWithin("/x", {}, 1000), (e) => e === boom);
  });
});
