// fetchWithin is the one place a request's timeout is armed and read. sendAsAsked
// (every api call), fetchDownload and postArchive (the archive upload) each had their
// own copy of the same fetch, signal and TimeoutError block; they all go through it now.

import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import { fakeNetwork } from "../../main/services/fixtures/fake-network.js";
import { fetchDownload, fetchWithin, invoke, isTimeoutError } from "./api.js";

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

describe("the requests with a longer limit", () => {
  /** Every limit armed in this test, with the signal its request got. */
  const limits = (t: TestContext) => {
    const armed: { ms: number; end: () => void }[] = [];
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      const c = new AbortController();
      armed.push({ ms, end: () => c.abort(new DOMException("", "TimeoutError")) });
      return c.signal;
    });
    return armed;
  };

  test("an import of screens and views has two minutes", async (t) => {
    const armed = limits(t);
    fakeNetwork({ "POST /api/views/import": () => ({}) }, t);
    await invoke("views:import", { bundle: {} });
    assert.ok(armed.some((l) => l.ms === 120_000), JSON.stringify(armed));
  });

  test("a download is given up by its caller, or at two minutes, whichever is first", { timeout: 3000 }, async (t) => {
    const armed = limits(t);
    fakeNetwork({ "GET /file": STALLS }, t);
    const caller = new AbortController();
    const given = fetchDownload("/file", "x", caller.signal);
    caller.abort();
    await assert.rejects(given, { name: "AbortError" });
    const slow = fetchDownload("/file", "x", new AbortController().signal);
    assert.equal(armed.at(-1)!.ms, 120_000);
    armed.at(-1)!.end();
    await assert.rejects(slow, isTimeoutError);
  });
});
