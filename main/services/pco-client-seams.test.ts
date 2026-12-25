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
import { afterEach, beforeEach, describe, it } from "node:test";

import { pcoCalendarService } from "./pco-calendar-service.js";
import { PcoAuthError, pcoHttp } from "./pco-http.js";
import { pcoLive } from "./pco-live.js";
import { pcoServicesApi } from "./pco-services-api.js";
import { recordConsole } from "./fixtures/console-record.js";
import { fakeNetwork, reply, type FakeRequest } from "./fixtures/fake-network.js";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { until } from "./fixtures/within.js";

setPcoAccount(pcoHttp, "app", "secret");

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

/** What each test answers with: every request below goes through it. */
let answer: (req: FakeRequest) => unknown = () => json({ data: [] });
const respond = (req: FakeRequest): unknown => answer(req);

const SERVICES = "https://api.planningcenteronline.com/services/v2/service_types/1/plans";
const net = fakeNetwork({
  "GET https://api.planningcenteronline.com/calendar/v2/calendars?per_page": respond,
  [`GET ${SERVICES}/:plan/items?include&per_page`]: respond,
  [`GET ${SERVICES}/:plan/live`]: respond,
  [`GET ${SERVICES}/:plan/live?include`]: respond,
  [`GET ${SERVICES}/:plan/plan_times?per_page`]: respond,
  [`POST ${SERVICES}/:plan/live/go_to_next_item`]: respond,
  [`POST ${SERVICES}/:plan/live/go_to_previous_item`]: respond,
});

beforeEach((t) => {
  net.requests.length = 0;
  answer = () => json({ data: [] });
  pcoServicesApi.clearCache();
  pcoCalendarService.clearCache();
  pcoHttp.resetRateLimit();
  recordConsole(t);
});

afterEach(() => {
  pcoServicesApi.clearCache();
  pcoCalendarService.clearCache();
  pcoHttp.resetRateLimit();
});

describe("the Calendar client shares the Services transport", () => {
  it("queues a Calendar read behind four Services reads at the one gate", { timeout: 5_000 }, async () => {
    const held: (() => void)[] = [];
    answer = () =>
      new Promise<Response>((resolve) => {
        held.push(() => resolve(json({ data: [] })));
      });
    const services = ["2", "3", "4", "5"].map((plan) => pcoServicesApi.listPlanItems("1", plan));
    let calendar: Promise<unknown> = Promise.resolve();
    try {
      await until(() => net.requests.length >= 4, "four Services reads in flight");
      calendar = pcoCalendarService.listCalendars();
      // Long enough for an ungated request to have reached fetch.
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(net.requests.length, 4, "the Calendar read went out past a full gate");

      held.shift()!();
      await until(() => net.requests.length === 5, "the Calendar read takes the freed slot");
      assert.match(net.requests[4].url, /\/calendar\/v2\/calendars/);
    } finally {
      // Answer everything still out, so a failure here leaves no request holding a slot.
      while (held.length > 0) held.shift()!();
      await until(() => held.length === 0 && net.requests.length >= 5, "every read answered").catch(() => {});
      while (held.length > 0) held.shift()!();
      await Promise.allSettled([...services, calendar]);
    }
  });

  it("tightens the Services gate on a Calendar answer's rate headers", async () => {
    answer = () =>
      json({ data: [] }, 200, {
        "X-PCO-API-Request-Rate-Limit": "100",
        "X-PCO-API-Request-Rate-Period": "20",
        "X-PCO-API-Request-Rate-Count": "90",
      });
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
  const planTimeReads = () => net.requests.filter((req) => req.url.includes("/plan_times")).length;

  beforeEach(() => {
    answer = (req) => json({ data: req.url.includes("/plan_times") ? TIMES : [] });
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
    answer = (req) => (req.method === "POST" ? json(null, 204) : json(SESSION));
    await pcoLive.controlLive("1", "2", "next");
    await pcoLive.controlLive("1", "2", "previous");
    assert.deepEqual(
      net.requests.map((req) => `${req.method} ${req.path}`),
      [
        "GET /services/v2/service_types/1/plans/2/live",
        "POST /services/v2/service_types/1/plans/2/live/go_to_next_item",
        "GET /services/v2/service_types/1/plans/2/live",
        "POST /services/v2/service_types/1/plans/2/live/go_to_previous_item",
      ],
    );
  });

  it("says there is no session when the plan has none, and posts nothing", async () => {
    answer = () => json({ data: [] });
    await assert.rejects(pcoLive.controlLive("1", "2", "next"), { message: "No PCO live session for this plan" });
    assert.deepEqual(net.requests.map((req) => req.method), ["GET"]);
  });

  it("says why on a 403, and is a credentials fault on a 401", async () => {
    answer = (req) => (req.method === "POST" ? reply(403, { errors: [] }) : json(SESSION));
    await assert.rejects(pcoLive.controlLive("1", "2", "next"), {
      message:
        "Can't control PCO Live — start a Live session for this plan in Planning Center, and make sure the connected account can control Live for this service type.",
    });
    answer = (req) => (req.method === "POST" ? reply(401, { errors: [] }) : json(SESSION));
    await assert.rejects(pcoLive.controlLive("1", "2", "next"), PcoAuthError);
  });
});
