// What the api client tells the operator when a request fails: a write that ran out of
// time may have been applied, a blank status text still names the status, and the two cue
// routes that used raw fetch fail like every other call.

import assert from "node:assert/strict";
import { after, afterEach, describe, mock, test } from "node:test";

import { installDom } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom();
after(() => teardown());
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { invoke, isTimeoutError, __resetReplayCacheForTests } = await import("./api.js");

afterEach(() => {
  mock.restoreAll();
  __resetReplayCacheForTests();
});

/** A fetch that never answers, and rejects with the signal's reason when it aborts. */
function stalling() {
  mock.method(globalThis, "fetch", (_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason))),
  );
}

/** Shorten the 15 s ceiling: AbortSignal.timeout is the one clock every request arms. */
function shortTimeout(ms = 20) {
  const real = AbortSignal.timeout.bind(AbortSignal);
  mock.method(AbortSignal, "timeout", () => real(ms));
}

describe("a request that runs out of time", () => {
  test("a read says it timed out and nothing more", { timeout: 3000 }, async () => {
    shortTimeout();
    stalling();
    await assert.rejects(invoke("pco:getLive"), (e: Error) => e.message === "Request to /api/pco/live timed out" && isTimeoutError(e));
  });

  test("a write says the server may have applied it", { timeout: 3000 }, async () => {
    shortTimeout();
    stalling();
    await assert.rejects(
      invoke("views:add", { name: "x" }),
      (e: Error) => /^Request to \/api\/\S+ timed out\. .*may have applied this.*check before trying again/.test(e.message) && isTimeoutError(e),
    );
  });

  test("a body that stalls after the headers is the same timeout, not a bare abort", { timeout: 3000 }, async () => {
    shortTimeout();
    mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => ({
      ok: true,
      status: 200,
      statusText: "OK",
      json: () => new Promise((_r, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason))),
    }));
    await assert.rejects(invoke("outputs:add", { name: "x" }), (e: Error) => /may have applied this/.test(e.message) && isTimeoutError(e));
  });
});

describe("a refusal with no message", () => {
  test("an empty status text and a non-JSON body still names the status", async () => {
    mock.method(globalThis, "fetch", async () => new Response("<html>bad gateway</html>", { status: 502, statusText: "" }));
    await assert.rejects(invoke("views:add", { name: "x" }), (e: Error & { status?: number }) => e.message === "HTTP 502" && e.status === 502);
  });

  test("so does a shared read", async () => {
    mock.method(globalThis, "fetch", async () => new Response("<html>bad gateway</html>", { status: 503, statusText: "" }));
    await assert.rejects(invoke("pco:getLive"), (e: Error) => e.message === "HTTP 503");
  });

  test("the server's own text still wins", async () => {
    mock.method(globalThis, "fetch", async () => Response.json({ error: "No such view." }, { status: 404, statusText: "" }));
    await assert.rejects(invoke("views:add", { name: "x" }), /No such view\./);
  });
});

describe("cues:call", () => {
  test("a refusal is an answer, with the status added", async () => {
    mock.method(globalThis, "fetch", async () => Response.json({ error: "not during a service" }, { status: 409 }));
    assert.deepEqual(await invoke("cues:call", { name: "rec_on" }), { error: "not during a service", status: 409 });
  });

  test("a proxy's HTML 5xx is a failure, not 'Refused'", async () => {
    mock.method(globalThis, "fetch", async () => new Response("<html>bad gateway</html>", { status: 502, statusText: "" }));
    await assert.rejects(invoke("cues:call", { name: "rec_on" }), (e: Error) => e.message === "HTTP 502");
  });

  test("running out of time is a timeout Error that says the press may have gone through", { timeout: 3000 }, async () => {
    shortTimeout();
    stalling();
    await assert.rejects(invoke("cues:call", { name: "rec_on" }), (e: Error) => isTimeoutError(e) && /may have applied this/.test(e.message));
  });
});

describe("cues:homeAssistantYaml", () => {
  test("returns the text", async () => {
    mock.method(globalThis, "fetch", async () => new Response("a: 1\n"));
    assert.deepEqual(await invoke("cues:homeAssistantYaml"), { yaml: "a: 1\n" });
  });

  test("keeps the server's error text", async () => {
    mock.method(globalThis, "fetch", async () => Response.json({ error: "Companion is not set up." }, { status: 409 }));
    await assert.rejects(invoke("cues:homeAssistantYaml"), /Companion is not set up\./);
  });

  test("running out of time is a timeout Error", { timeout: 3000 }, async () => {
    shortTimeout();
    stalling();
    await assert.rejects(invoke("cues:homeAssistantYaml"), (e: Error) => isTimeoutError(e));
  });
});
