// A Planning Center request that never answers, or answers 200 with something
// that is not JSON, is an outage: it fails within its limit, frees its slot, and
// says so on /log once per outage rather than once per request.
//
// The stub stands in for undici at the one place that matters: it rejects with
// the signal's reason when the signal aborts, which is what a real fetch does
// with AbortSignal.timeout, both before headers and while a body is streaming
// (a TimeoutError either way; driven against a stalled local server). The
// limits are shrunk on the instance so nothing here waits fifteen seconds.

import assert from "node:assert/strict";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { pcoLive } from "./pco-live.js";
import { pcoServicesApi } from "./pco-services-api.js";
import { pcoHttp } from "./pco-http.js";

setPcoAccount(pcoHttp, "app", "secret");

type Internals = {
  sleep: (ms: number) => Promise<void>;
  timeoutMs: { read: number; planItems: number };
};
const svc = pcoHttp as unknown as Internals;
const real = { sleep: svc.sleep, timeoutMs: svc.timeoutMs };
const realFetch = globalThis.fetch;

const OK = JSON.stringify({ data: [] });

/** A fetch that answers after `delayMs`, or never, and honours its signal as undici does. */
function stubFetch(answer: () => { delayMs: number; body: string } | "never"): void {
  globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      const a = answer();
      if (a === "never") return;
      setTimeout(() => resolve(new Response(a.body, { status: 200 })), a.delayMs);
    })) as typeof fetch;
}

const read = () => {
  pcoServicesApi.clearCache();
  return pcoServicesApi.listServiceTypes();
};

describe("a Planning Center request that stalls or answers with something that is not JSON", () => {
  let lines: string[] = [];
  beforeEach(() => {
    lines = [];
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    mock.method(console, "warn", (line: unknown) => lines.push(String(line)));
    mock.method(console, "log", (line: unknown) => lines.push(String(line)));
    svc.sleep = async () => {};
    svc.timeoutMs = { read: 40, planItems: 400 };
  });
  afterEach(() => {
    // A settled success ends whatever run a test left open, so the next starts clean.
    stubFetch(() => ({ delayMs: 0, body: OK }));
    mock.timers.tick(10 * 60_000);
    return read().finally(() => {
      mock.timers.reset();
      mock.restoreAll();
      globalThis.fetch = realFetch;
      Object.assign(svc, real);
    });
  });

  it("fails within its limit, says so once across several reads, and once more when reads recover", { timeout: 5_000 }, async () => {
    stubFetch(() => "never");
    for (let i = 0; i < 3; i++) {
      await assert.rejects(read(), { message: "Planning Center did not answer within 0.04 s" });
      mock.timers.tick(5_000);
    }
    const outage = lines.filter((l) => l.startsWith("[pco]"));
    assert.deepEqual(outage, ["[pco] Planning Center unreachable: https://api.planningcenteronline.com/services/v2/service_types?per_page=100 timed out after 0.04 s"]);

    stubFetch(() => ({ delayMs: 0, body: OK }));
    await read();
    assert.equal(lines.length, 1, "a success inside the settle window is a gap in the outage, not its end");
    mock.timers.tick(3 * 60_000);
    await read();
    assert.equal(lines.length, 2);
    assert.match(lines[1], /^\[pco\] Planning Center reads again after 12 failed attempts/);
  });

  it("treats a body that stalls after its headers as the same outage", { timeout: 5_000 }, async () => {
    let attempts = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      attempts++;
      const signal = init!.signal!;
      const stalled = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"data":'));
          signal.addEventListener("abort", () => c.error(signal.reason), { once: true });
        },
      });
      return new Response(stalled, { status: 200 });
    }) as typeof fetch;
    await assert.rejects(read(), { message: "Planning Center did not answer within 0.04 s" });
    assert.equal(attempts, 4, "a stalled body is retried like a stalled connection");
    assert.deepEqual(lines, ["[pco] Planning Center unreachable: https://api.planningcenteronline.com/services/v2/service_types?per_page=100 timed out after 0.04 s"]);
  });

  it("says a dropped connection once per outage too, with the reason under Node's \"fetch failed\"", { timeout: 5_000 }, async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 192.0.2.1:443") });
    }) as typeof fetch;
    for (let i = 0; i < 3; i++) await assert.rejects(read(), { message: "fetch failed" });
    assert.deepEqual(lines, [
      "[pco] Planning Center unreachable: https://api.planningcenteronline.com/services/v2/service_types?per_page=100 failed: connect ECONNREFUSED 192.0.2.1:443 (api.planningcenteronline.com)",
    ]);
  });

  it("gives the plan's items their longer limit rather than cutting them off at a plain read's", { timeout: 5_000 }, async () => {
    stubFetch(() => ({ delayMs: 120, body: OK }));
    await assert.rejects(read(), { message: "Planning Center did not answer within 0.04 s" });
    pcoServicesApi.clearCache();
    const items = await pcoServicesApi.listPlanItems("1", "2");
    assert.deepEqual(items, []);
  });

  it("logs a 200 whose body is not JSON once, as an outage, and never as a recovery", { timeout: 5_000 }, async () => {
    // A 404 run on this URL and a stall first: the 200 that follows, long past both
    // settle windows, must announce neither as over.
    globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
    await assert.rejects(read(), { name: "PcoNotFoundError" });
    stubFetch(() => "never");
    await assert.rejects(read(), { message: "Planning Center did not answer within 0.04 s" });
    mock.timers.tick(3 * 60_000);
    lines = [];

    let fetches = 0;
    stubFetch(() => (fetches++, { delayMs: 0, body: "<html>\n<body>Gateway sign-in</body></html>" }));
    await assert.rejects(read(), { message: "Planning Center answered with something that is not JSON" });
    await assert.rejects(read(), { message: "Planning Center answered with something that is not JSON" });
    assert.deepEqual(lines, [
      "[pco] Planning Center answered https://api.planningcenteronline.com/services/v2/service_types?per_page=100 with something that is not JSON: <html> <body>Gateway sign-in</body></html>",
    ]);
    // A portal's page does not become Planning Center within the backoff: one request per read.
    assert.equal(fetches, 2, "a 200 that is not JSON is not retried");
  });

  it("says a Live step that timed out may already have gone through, on one line, without retrying it", { timeout: 5_000 }, async () => {
    const posts: string[] = [];
    globalThis.fetch = ((url: unknown, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        if (init?.method !== "POST") {
          resolve(new Response(JSON.stringify({ data: { id: "1", type: "Live", attributes: {}, links: {} } }), { status: 200 }));
          return;
        }
        posts.push(String(url));
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      })) as typeof fetch;
    await assert.rejects(pcoLive.controlLive("1", "2", "next"), {
      message: "Planning Center did not answer within 0.04 s; the Live change may already have gone through, so check Planning Center before trying again",
    });
    assert.equal(posts.length, 1, "a Live step is never sent twice");
    assert.deepEqual(lines.filter((l) => l.includes("timed out")), [
      "[pco] POST https://api.planningcenteronline.com/services/v2/service_types/1/plans/2/live/go_to_next_item timed out after 0.04 s",
    ]);
  });

  it("gives an attachment open that timed out the plain message and one line", { timeout: 5_000 }, async () => {
    stubFetch(() => "never");
    await assert.rejects(pcoServicesApi.openAttachment("1", "2", "3", { fresh: true }), {
      message: "Planning Center did not answer within 0.04 s",
    });
    assert.deepEqual(lines.filter((l) => l.includes("timed out")), [
      "[pco] POST https://api.planningcenteronline.com/services/v2/service_types/1/plans/2/all_attachments/3/open timed out after 0.04 s",
    ]);
  });

  it("says so on an operator's POST too, every time, with the same plain error", { timeout: 5_000 }, async () => {
    stubFetch(() => ({ delayMs: 0, body: "<html>sign in</html>" }));
    const open = () => pcoServicesApi.openAttachment("1", "2", "3", { fresh: true });
    await assert.rejects(open(), { message: "Planning Center answered with something that is not JSON" });
    await assert.rejects(open(), { message: "Planning Center answered with something that is not JSON" });
    assert.equal(lines.filter((l) => l.includes("is not JSON: <html>sign in</html>")).length, 2);
  });
});
