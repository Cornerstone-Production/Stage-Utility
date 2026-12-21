// fetchWithin is the one place a request's timeout is armed and read. sendAsAsked
// (every api call), fetchDownload and postArchive (the archive upload) each had their
// own copy of the same fetch, signal and TimeoutError block; they all go through it now.

import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";

import { fetchWithin, isTimeoutError } from "./api.js";

afterEach(() => mock.restoreAll());

/** A fetch that never answers, and rejects with the signal's reason when it aborts. */
function stallingFetch() {
  return mock.method(globalThis, "fetch", (_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason))),
  );
}

describe("fetchWithin", () => {
  test("returns the response, passing init through with a signal armed", async () => {
    const f = mock.method(globalThis, "fetch", async () => new Response("ok"));
    const res = await fetchWithin("/x", { method: "POST", headers: { A: "b" } }, 1000);
    assert.equal(await res.text(), "ok");
    const init = f.mock.calls[0]!.arguments[1] as RequestInit;
    assert.equal(init.method, "POST");
    assert.deepEqual(init.headers, { A: "b" });
    assert.ok(init.signal, "no timeout signal was armed");
  });

  test("running out of time is 'Request to <path> timed out', and isTimeoutError says so", { timeout: 3000 }, async () => {
    stallingFetch();
    await assert.rejects(fetchWithin("/slow", {}, 20), (e: Error) => e.message === "Request to /slow timed out" && isTimeoutError(e));
  });

  test("running out of time is the caller's Error when it brings one", { timeout: 3000 }, async () => {
    stallingFetch();
    await assert.rejects(
      fetchWithin("/slow", {}, 20, (cause) => new Error("custom", { cause })),
      (e: Error) => e.message === "custom" && isTimeoutError(e),
    );
  });

  test("a signal of the caller's own is used, not a timeout", async () => {
    const f = mock.method(globalThis, "fetch", async () => new Response("ok"));
    const own = new AbortController();
    await fetchWithin("/x", { signal: own.signal }, 1000);
    assert.equal((f.mock.calls[0]!.arguments[1] as RequestInit).signal, own.signal);
  });

  test("any other failure comes through as it was", async () => {
    const boom = new TypeError("Failed to fetch");
    mock.method(globalThis, "fetch", async () => {
      throw boom;
    });
    await assert.rejects(fetchWithin("/x", {}, 1000), (e) => e === boom);
  });
});
