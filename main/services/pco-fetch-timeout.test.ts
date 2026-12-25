// A Planning Center request that never answers, or answers 200 with something
// that is not JSON, is an outage: it fails within its limit, frees its slot, and
// says so on /log once per outage rather than once per request.
//
// fakeNetwork stands in for undici at the one place that matters: it rejects with
// the signal's reason when the signal aborts, which is what a real fetch does
// with AbortSignal.timeout, both before headers and while a body is streaming
// (a TimeoutError either way; driven against a stalled local server). The
// limits are shrunk on the instance so nothing here waits fifteen seconds.

import assert from "node:assert/strict";
import { recordConsole, type ConsoleRecord } from "./fixtures/console-record.js";
import { fakeNetwork, reply, type FakeRequest } from "./fixtures/fake-network.js";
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
const OK = JSON.stringify({ data: [] });

/** What the test makes every request do: answer after `delayMs`, never, or whatever it builds. */
let handle: (req: FakeRequest) => unknown = () => reply(200, { data: [] });

const SERVICES = "https://api.planningcenteronline.com/services/v2";
const PLAN = `${SERVICES}/service_types/1/plans/2`;
const net = fakeNetwork({
  [`GET ${SERVICES}/service_types?per_page`]: (req) => handle(req),
  [`GET ${PLAN}/items?include&per_page`]: (req) => handle(req),
  [`GET ${PLAN}/live`]: (req) => handle(req),
  [`POST ${PLAN}/live/go_to_next_item`]: (req) => handle(req),
  [`POST ${PLAN}/all_attachments/3/open`]: (req) => handle(req),
});

/** Answer every request after `delayMs`, or never. A held answer lets go when the request's signal aborts. */
function stubFetch(answer: () => { delayMs: number; body: string } | "never"): void {
  handle = () =>
    new Promise<Response>((resolve) => {
      const a = answer();
      if (a === "never") return;
      setTimeout(() => resolve(new Response(a.body, { status: 200 })), a.delayMs);
    });
}

const read = () => {
  pcoServicesApi.clearCache();
  return pcoServicesApi.listServiceTypes();
};

describe("a Planning Center request that stalls or answers with something that is not JSON", () => {
  let said: ConsoleRecord;
  /** What the code logged at warn and log, in order. */
  const lines = (): string[] => said.text("warn", "log");
  beforeEach((t) => {
    said = recordConsole(t);
    net.requests.length = 0;
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    svc.sleep = async () => {};
    svc.timeoutMs = { read: 40, planItems: 400 };
  });
  afterEach(() => {
    // A settled success ends whatever run a test left open, so the next starts clean.
    stubFetch(() => ({ delayMs: 0, body: OK }));
    mock.timers.tick(10 * 60_000);
    return read().finally(() => {
      mock.timers.reset();
      Object.assign(svc, real);
    });
  });

  it("fails within its limit, says so once across several reads, and once more when reads recover", { timeout: 5_000 }, async () => {
    stubFetch(() => "never");
    for (let i = 0; i < 3; i++) {
      await assert.rejects(read(), { message: "Planning Center did not answer within 0.04 s" });
      mock.timers.tick(5_000);
    }
    const outage = lines().filter((l) => l.startsWith("[pco]"));
    assert.deepEqual(outage, ["[pco] Planning Center unreachable: https://api.planningcenteronline.com/services/v2/service_types?per_page=100 timed out after 0.04 s"]);

    stubFetch(() => ({ delayMs: 0, body: OK }));
    await read();
    assert.equal(lines().length, 1, "a success inside the settle window is a gap in the outage, not its end");
    mock.timers.tick(3 * 60_000);
    await read();
    assert.equal(lines().length, 2);
    assert.match(lines()[1], /^\[pco\] Planning Center reads again after 12 failed attempts/);
  });

  it("treats a body that stalls after its headers as the same outage", { timeout: 5_000 }, async () => {
    handle = (req) => {
      const signal = req.signal!;
      const stalled = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"data":'));
          signal.addEventListener("abort", () => c.error(signal.reason), { once: true });
        },
      });
      return new Response(stalled, { status: 200 });
    };
    await assert.rejects(read(), { message: "Planning Center did not answer within 0.04 s" });
    assert.equal(net.requests.length, 4, "a stalled body is retried like a stalled connection");
    assert.deepEqual(lines(), ["[pco] Planning Center unreachable: https://api.planningcenteronline.com/services/v2/service_types?per_page=100 timed out after 0.04 s"]);
  });

  it("says a dropped connection once per outage too, with the reason under Node's \"fetch failed\"", { timeout: 5_000 }, async () => {
    handle = () => {
      throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 192.0.2.1:443") });
    };
    for (let i = 0; i < 3; i++) await assert.rejects(read(), { message: "fetch failed" });
    assert.deepEqual(lines(), [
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
    handle = () => reply(404, {});
    await assert.rejects(read(), { name: "PcoNotFoundError" });
    stubFetch(() => "never");
    await assert.rejects(read(), { message: "Planning Center did not answer within 0.04 s" });
    mock.timers.tick(3 * 60_000);
    said.lines.length = 0;
    net.requests.length = 0;

    stubFetch(() => ({ delayMs: 0, body: "<html>\n<body>Gateway sign-in</body></html>" }));
    await assert.rejects(read(), { message: "Planning Center answered with something that is not JSON" });
    await assert.rejects(read(), { message: "Planning Center answered with something that is not JSON" });
    assert.deepEqual(lines(), [
      "[pco] Planning Center answered https://api.planningcenteronline.com/services/v2/service_types?per_page=100 with something that is not JSON: <html> <body>Gateway sign-in</body></html>",
    ]);
    // A portal's page does not become Planning Center within the backoff: one request per read.
    assert.equal(net.requests.length, 2, "a 200 that is not JSON is not retried");
  });

  it("says a Live step that timed out may already have gone through, on one line, without retrying it", { timeout: 5_000 }, async () => {
    // The session reads at once; the step is never answered.
    handle = (req) => (req.method === "POST" ? new Promise<never>(() => {}) : { data: { id: "1", type: "Live", attributes: {}, links: {} } });
    await assert.rejects(pcoLive.controlLive("1", "2", "next"), {
      message: "Planning Center did not answer within 0.04 s; the Live change may already have gone through, so check Planning Center before trying again",
    });
    assert.equal(net.sent(`POST ${PLAN}/live/go_to_next_item`).length, 1, "a Live step is never sent twice");
    assert.deepEqual(lines().filter((l) => l.includes("timed out")), [
      "[pco] POST https://api.planningcenteronline.com/services/v2/service_types/1/plans/2/live/go_to_next_item timed out after 0.04 s",
    ]);
  });

  it("gives an attachment open that timed out the plain message and one line", { timeout: 5_000 }, async () => {
    stubFetch(() => "never");
    await assert.rejects(pcoServicesApi.openAttachment("1", "2", "3", { fresh: true }), {
      message: "Planning Center did not answer within 0.04 s",
    });
    assert.deepEqual(lines().filter((l) => l.includes("timed out")), [
      "[pco] POST https://api.planningcenteronline.com/services/v2/service_types/1/plans/2/all_attachments/3/open timed out after 0.04 s",
    ]);
  });

  it("says so on an operator's POST too, every time, with the same plain error", { timeout: 5_000 }, async () => {
    stubFetch(() => ({ delayMs: 0, body: "<html>sign in</html>" }));
    const open = () => pcoServicesApi.openAttachment("1", "2", "3", { fresh: true });
    await assert.rejects(open(), { message: "Planning Center answered with something that is not JSON" });
    await assert.rejects(open(), { message: "Planning Center answered with something that is not JSON" });
    assert.equal(lines().filter((l) => l.includes("is not JSON: <html>sign in</html>")).length, 2);
  });
});
