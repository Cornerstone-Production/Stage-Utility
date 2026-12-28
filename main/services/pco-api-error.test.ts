// What an operator reads when Planning Center refuses a request: the status and a short
// reason. The refusal's whole body is on a [pco] log line and nowhere in the message,
// because the message becomes a toast ("Refresh failed: …").

import assert from "node:assert/strict";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { recordConsole, type ConsoleRecord } from "./fixtures/console-record.js";

import { pcoLive } from "./pco-live.js";
import { pcoServicesApi } from "./pco-services-api.js";
import { pcoHttp } from "./pco-http.js";

setPcoAccount(pcoHttp, "app", "secret");

type Internals = {
  pcoFetch: (url: string) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
};
const svc = pcoHttp as unknown as Internals;
const real = { pcoFetch: svc.pcoFetch, sleep: svc.sleep };

const BODY = JSON.stringify({
  errors: [{ status: "503", title: "Service Unavailable", meta: { trace: "abc123" }, detail: "x".repeat(400) }],
});

function answer(status: number, body: string, statusText = "") {
  svc.pcoFetch = async () => new Response(body, { status, statusText });
  svc.sleep = async () => {};
}

describe("a refused Planning Center answer", () => {
  let said: ConsoleRecord;
  beforeEach((t) => {
    pcoServicesApi.clearCache();
    said = recordConsole(t);
  });
  afterEach(() => {
    mock.restoreAll();
    Object.assign(svc, real);
  });

  it("says the status and PCO's short title, not the JSON body", async () => {
    answer(503, BODY);
    await assert.rejects(
      () => pcoServicesApi.getPerson("100000001"),
      (err: Error) => {
        assert.equal(err.message, "PCO API error 503: Service Unavailable");
        return true;
      },
    );
  });

  it("keeps the whole body on a tagged log line", async () => {
    answer(403, BODY);
    await assert.rejects(() => pcoServicesApi.getPerson("100000001"));
    const warned = said.text("warn");
    assert.equal(warned.filter((l) => l.startsWith("[pco] 403 from ") && l.includes("abc123")).length, 1, JSON.stringify(warned));
  });

  it("falls back to the status text for a body that is not JSON, and caps a long reason", async () => {
    answer(502, "<html>Bad gateway</html>", "Bad Gateway");
    await assert.rejects(() => pcoServicesApi.getPerson("100000001"), /^Error: PCO API error 502: Bad Gateway$/);
    answer(403, JSON.stringify({ errors: [{ detail: "y".repeat(500) }] }));
    await assert.rejects(
      () => pcoServicesApi.getPerson("100000001"),
      (err: Error) => err.message.length < 160 && err.message.endsWith("…"),
    );
  });

  it("logs a 404 with its body too, as information: a 404 is often an answer, not a fault", async () => {
    answer(404, JSON.stringify({ errors: [{ title: "Not Found", meta: { trace: "def456" } }] }));
    await assert.rejects(
      () => pcoLive.listPlanTimes("1", "2"),
      (err: Error) => err.name === "PcoNotFoundError" && err.message === "PCO API error 404: Not Found",
    );
    const logged = said.text("log");
    assert.equal(logged.filter((l) => l.startsWith("[pco] 404 from ") && l.includes("def456")).length, 1, JSON.stringify(logged));
    assert.deepEqual(said.text("warn"), []);
  });

  it("logs a repeated 404 for the same URL once, even when its body carries a request id", async () => {
    svc.sleep = async () => {};
    let n = 0;
    svc.pcoFetch = async () => new Response(JSON.stringify({ errors: [{ title: "Not Found", meta: { trace: `t${n++}` } }] }), { status: 404 });
    for (let i = 0; i < 10; i++) {
      pcoServicesApi.clearCache();
      await assert.rejects(() => pcoLive.listPlanTimes("7", "8"));
    }
    const first = said.text("log");
    assert.equal(first.filter((l) => l.startsWith("[pco] 404 from ")).length, 1, JSON.stringify(first));
    pcoServicesApi.clearCache();
    await assert.rejects(() => pcoLive.listPlanTimes("9", "10"));
    assert.equal(said.text("log").filter((l) => l.startsWith("[pco] 404 from ")).length, 2, "a different URL is its own outage");
  });

  it("says once when a URL that answered 404 reads again, and logs its next 404 afresh", async () => {
    let now = Date.now();
    mock.method(Date, "now", () => now);
    const lines = () => said.text("log").filter((l) => l.includes("/plans/12/plan_times"));
    answer(404, JSON.stringify({ errors: [{ title: "Not Found" }] }));
    pcoServicesApi.clearCache();
    await assert.rejects(() => pcoLive.listPlanTimes("11", "12"));
    assert.equal(lines().length, 1);
    answer(200, JSON.stringify({ data: [] }));
    now += 5 * 60_000;
    pcoServicesApi.clearCache();
    await pcoLive.listPlanTimes("11", "12");
    assert.equal(lines().filter((l) => l.includes("reads again")).length, 1, JSON.stringify(said.text("log")));
    answer(404, JSON.stringify({ errors: [{ title: "Not Found" }] }));
    pcoServicesApi.clearCache();
    await assert.rejects(() => pcoLive.listPlanTimes("11", "12"));
    assert.equal(lines().filter((l) => l.startsWith("[pco] 404 from ")).length, 2, "the new outage was not logged");
  });

  it("keeps a title with a line break in it on one line", async () => {
    answer(403, JSON.stringify({ errors: [{ title: "Forbidden\r\nfor this app\n" }] }));
    await assert.rejects(() => pcoServicesApi.getPerson("100000001"), (err: Error) => {
      assert.equal(err.message, "PCO API error 403: Forbidden for this app");
      return true;
    });
  });
});
