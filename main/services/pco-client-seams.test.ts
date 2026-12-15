// The seams between Planning Center's three clients: the transport, the Services
// reads and the Live reading, with the Calendar client on the same transport.
//
// Each is driven through the real request path with only `fetch` stubbed, so it
// holds whichever file each piece lives in:
//
//   - the Calendar's requests queue at the one gate the Services reads use, and
//     its answers' rate headers tighten that gate. PCO's limit is per app, so a
//     second gate would spend one budget twice as fast;
//   - a plan's times are one cached read for the Live reading, the service end
//     and the ServiceCue clock, and the Services cache clears drop it;
//   - stepping Live reads the session, then posts the action it built, and each
//     refusal says what it is.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { pcoCalendarService } from "./pco-calendar-service.js";
import { PcoAuthError, pcoHttp } from "./pco-http.js";
import { pcoLive } from "./pco-live.js";
import { pcoServicesApi } from "./pco-services-api.js";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { until } from "./fixtures/within.js";

setPcoAccount(pcoHttp, "app", "secret");

const realFetch = globalThis.fetch;

interface Asked {
  url: string;
  method: string;
}

let asked: Asked[] = [];

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

/** A fetch that records each request and answers it with `answer`. */
function stubFetch(answer: (url: string, method: string) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    asked.push({ url, method });
    return answer(url, method);
  }) as typeof fetch;
}

beforeEach(() => {
  asked = [];
  pcoServicesApi.clearCache();
  pcoCalendarService.clearCache();
  pcoHttp.resetRateLimit();
  mock.method(console, "log", () => {});
  mock.method(console, "warn", () => {});
});

afterEach(() => {
  globalThis.fetch = realFetch;
  mock.restoreAll();
  pcoServicesApi.clearCache();
  pcoCalendarService.clearCache();
  pcoHttp.resetRateLimit();
});

describe("the Calendar client shares the Services transport", () => {
  it("queues a Calendar read behind four Services reads at the one gate", { timeout: 5_000 }, async () => {
    const held: (() => void)[] = [];
    stubFetch(
      () =>
        new Promise<Response>((resolve) => {
          held.push(() => resolve(json({ data: [] })));
        }),
    );
    const services = ["2", "3", "4", "5"].map((plan) => pcoServicesApi.listPlanItems("1", plan));
    let calendar: Promise<unknown> = Promise.resolve();
    try {
      await until(() => asked.length >= 4, "four Services reads in flight");
      calendar = pcoCalendarService.listCalendars();
      // Long enough for an ungated request to have reached fetch.
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(asked.length, 4, "the Calendar read went out past a full gate");

      held.shift()!();
      await until(() => asked.length === 5, "the Calendar read takes the freed slot");
      assert.match(asked[4].url, /\/calendar\/v2\/calendars/);
    } finally {
      // Answer everything still out, so a failure here leaves no request holding a slot.
      while (held.length > 0) held.shift()!();
      await until(() => held.length === 0 && asked.length >= 5, "every read answered").catch(() => {});
      while (held.length > 0) held.shift()!();
      await Promise.allSettled([...services, calendar]);
    }
  });

  it("tightens the Services gate on a Calendar answer's rate headers", async () => {
    stubFetch(() =>
      json({ data: [] }, 200, {
        "X-PCO-API-Request-Rate-Limit": "100",
        "X-PCO-API-Request-Rate-Period": "20",
        "X-PCO-API-Request-Rate-Count": "90",
      }),
    );
    assert.equal(pcoHttp.rateLimitTight(), false);
    await pcoCalendarService.listCalendars();
    assert.equal(pcoHttp.rateLimitTight(), true, "the Calendar's answer did not count against the shared budget");
  });
});

describe("a plan's times are one cached read", () => {
  const TIMES = [
    { id: "t1", attributes: { name: null, time_type: "service", starts_at: "2099-01-01T16:00:00Z", ends_at: "2099-01-01T17:00:00Z" } },
    { id: "t2", attributes: { name: null, time_type: "service", starts_at: "2099-01-01T18:00:00Z", ends_at: "2099-01-01T19:00:00Z" } },
    { id: "t3", attributes: { name: null, time_type: "rehearsal", starts_at: "2099-01-01T14:00:00Z", ends_at: null } },
  ];
  const planTimeReads = () => asked.filter((a) => a.url.includes("/plan_times")).length;

  beforeEach(() => {
    stubFetch((url) => json({ data: url.includes("/plan_times") ? TIMES : [] }));
  });

  it("serves the ServiceCue clock, the live reading and the service end from one request", async () => {
    assert.deepEqual(await pcoLive.listPlanServiceTimes("1", "2"), ["2099-01-01T16:00:00Z", "2099-01-01T18:00:00Z"]);
    const live = await pcoLive.getLive("1", "2");
    assert.equal(live.serviceTimeId, "t1");
    assert.equal(await pcoLive.getServiceEnd("1", "2"), "2099-01-01T17:00:00Z");
    assert.equal(planTimeReads(), 1);
  });

  it("is dropped by clearing the cache, and by clearing its plan's cache", async () => {
    await pcoLive.getServiceEnd("1", "2");
    pcoServicesApi.clearCache();
    await pcoLive.getServiceEnd("1", "2");
    assert.equal(planTimeReads(), 2, "clearing the cache kept the plan's times");
    pcoServicesApi.clearPlanCache("2");
    await pcoLive.getServiceEnd("1", "2");
    assert.equal(planTimeReads(), 3, "clearing the plan's cache kept its times");
  });
});

describe("stepping Live", () => {
  const SESSION = { data: { id: "9", type: "Live", attributes: {}, links: {} } };

  it("reads the session, then posts the action to the documented endpoint", async () => {
    stubFetch((_url, method) => (method === "POST" ? json(null, 204) : json(SESSION)));
    await pcoLive.controlLive("1", "2", "next");
    await pcoLive.controlLive("1", "2", "previous");
    assert.deepEqual(
      asked.map((a) => `${a.method} ${new URL(a.url).pathname}`),
      [
        "GET /services/v2/service_types/1/plans/2/live",
        "POST /services/v2/service_types/1/plans/2/live/go_to_next_item",
        "GET /services/v2/service_types/1/plans/2/live",
        "POST /services/v2/service_types/1/plans/2/live/go_to_previous_item",
      ],
    );
  });

  it("says there is no session when the plan has none, and posts nothing", async () => {
    stubFetch(() => json({ data: [] }));
    await assert.rejects(pcoLive.controlLive("1", "2", "next"), { message: "No PCO live session for this plan" });
    assert.deepEqual(asked.map((a) => a.method), ["GET"]);
  });

  it("says why on a 403, and is a credentials fault on a 401", async () => {
    stubFetch((_url, method) => (method === "POST" ? json({ errors: [] }, 403) : json(SESSION)));
    await assert.rejects(pcoLive.controlLive("1", "2", "next"), {
      message:
        "Can't control PCO Live — start a Live session for this plan in Planning Center, and make sure the connected account can control Live for this service type.",
    });
    stubFetch((_url, method) => (method === "POST" ? json({ errors: [] }, 401) : json(SESSION)));
    await assert.rejects(pcoLive.controlLive("1", "2", "next"), PcoAuthError);
  });
});
