// The publisher against the REAL Planning Center gate.
//
// servicecue-publisher.test.ts holds the schedule with a fixture behind it. What it
// cannot show is that the app's own source is wired to the gate the live poller
// shares: that a round which finds Planning Center's headroom tight really sends
// Planning Center no request, and that the reads it does make are the ones the
// in-building routes make. This runs pcoServicesApi's own cache and gate (the network is the
// only fake, answering in-process), the real stage controller's read paths, and the
// real publisher with the app's source.

import assert from "node:assert/strict";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { after, afterEach, beforeEach, describe, it } from "node:test";

import { recordConsole } from "./fixtures/console-record.js";
import { fakeNetwork, type FakeRequest } from "./fixtures/fake-network.js";
import { FakeReceiver } from "./fixtures/publish-receiver.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-publish-pco-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { serviceCueConfigStore } = await import("./servicecue-config-store.js");
const { ServiceCuePublisher } = await import("./servicecue-publisher.js");
const { appSource } = await import("./servicecue-publisher-instance.js");
const { RATE_COUNT_HEADER, RATE_LIMIT_HEADER, RATE_PERIOD_HEADER } = await import("./pco-rate-limit.js");

setPcoAccount(pcoHttp, "app", "secret");

type Mutable = { state: Record<string, unknown>; reads: { clear(): void } };
const ctl = stageController as unknown as Mutable;

const DAY = 86_400_000;
/** What the stub says PCO has used of its limit, in the three headers. */
let used = 5;
/** What the stub answers every Planning Center request with: 401 is credentials it refuses. */
let pcoStatus = 200;
/** How many days out each plan the stub lists is: the plans are 1001, 1002, ... in this order. */
let planDays = [3, 6];

const PCO = "https://api.planningcenteronline.com/services/v2";
const json = (data: unknown, included: unknown[] = []) => ({ data, included });

/** A Planning Center answer: the body, with the headers that say what has been used of its limit; or the refusal. */
function pcoAnswer(body: () => { data: unknown; included: unknown[] }): () => Response {
  return () => {
    if (pcoStatus !== 200) return new Response(JSON.stringify({ errors: [{ title: "Unauthorized" }] }), { status: pcoStatus, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify(body()), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        [RATE_LIMIT_HEADER]: "100",
        [RATE_PERIOD_HEADER]: "20",
        [RATE_COUNT_HEADER]: String(used),
      },
    });
  };
}

const page = await FakeReceiver.start();
/** The page is a real server on this machine: what the publisher sends it goes over the socket, as it would to the real one. */
const realFetch = globalThis.fetch;
const toPage = (req: FakeRequest) => realFetch(req.url, req.init);
const PAGE = `${page.origin}/_publish/v1`;

const net = fakeNetwork({
  [`GET ${PCO}`]: pcoAnswer(() => json({ id: "1", type: "Organization", attributes: { time_zone: "America/Chicago" } })),
  [`GET ${PCO}/service_types?per_page`]: pcoAnswer(() => json([{ id: "100", type: "ServiceType", attributes: { name: "Weekend" } }])),
  [`GET ${PCO}/service_types/100/plans?filter&order&per_page`]: (req: FakeRequest) =>
    pcoAnswer(() =>
      req.query.get("filter") === "past"
        ? json([])
        : json(
            planDays.map((days, i) => ({
              id: `100${i + 1}`,
              type: "Plan",
              attributes: { title: `Plan ${i + 1}`, sort_date: new Date(Date.now() + days * DAY).toISOString(), dates: "soon" },
            })),
          ),
    )(),
  [`GET ${PCO}/service_types/100/item_note_categories?per_page`]: pcoAnswer(() => json([{ id: "1", type: "ItemNoteCategory", attributes: { name: "Audio", sequence: 0 } }])),
  [`GET ${PCO}/service_types/100/plans/:plan/plan_times?per_page`]: pcoAnswer(() =>
    json([{ id: "t", type: "PlanTime", attributes: { time_type: "service", starts_at: new Date(Date.now() + DAY).toISOString() } }]),
  ),
  [`GET ${PCO}/service_types/100/plans/:plan/items?include&per_page`]: pcoAnswer(() =>
    json([{ id: "i1", type: "Item", attributes: { title: "Song", item_type: "song", length: 200, sequence: 1 } }]),
  ),
  [`PUT ${PAGE}/doc/:key`]: toPage,
  [`POST ${PAGE}/frame`]: toPage,
  [`PUT ${PAGE}/manifest`]: toPage,
  [`POST ${PAGE}/heartbeat`]: toPage,
  [`GET ${PAGE}/status`]: toPage,
});
/** Every Planning Center URL asked for, in order. */
const asked = (): string[] => net.requests.filter((req) => req.url.startsWith(PCO)).map((req) => req.url);

let pub: InstanceType<typeof ServiceCuePublisher>;

beforeEach(async () => {
  pcoServicesApi.clearCache();
  pcoHttp.resetRateLimit();
  used = 5;
  pcoStatus = 200;
  planDays = [3, 6];
  net.requests.length = 0;
  page.requests.length = 0;
  setPcoAccount(pcoHttp, "app", "secret");
  ctl.state = { ...ctl.state, pcoConfigured: true, serviceTypeId: "100", planId: "1001" };
  await serviceCueConfigStore.save({ serviceTypeIds: ["100"] });
  pub = new ServiceCuePublisher({
    source: appSource,
    loadSettings: async () => ({ enabled: true, url: page.origin }),
    loadToken: async () => "tok-pco-test-".padEnd(40, "0"),
    version: () => "t",
    timings: { cycleMs: 60_000, firstCycleMs: 60_000, heartbeatMs: 60_000, staggerMs: 0, frameMs: 20 },
    listen: () => {},
  });
});

// Each case makes its own: one left running keeps this process up for its next cycle, a minute away.
afterEach(() => pub?.stop());

after(async () => {
  await page.close();
});

describe("the publisher and the Planning Center gate", () => {
  it("reads through the app's own cache, and sends what the routes answer", async () => {
    await pub.start();
    await pub.runCycle();
    await pub.trickle();
    assert.ok(asked().length > 0, "nothing was read from Planning Center");
    assert.deepEqual(
      page.putKeys().filter((k) => k.startsWith("rundown-") || k === "service-types" || k === "plans-upcoming"),
      ["plans-upcoming", "rundown-100", "rundown-100-1001", "rundown-100-1002", "service-types"],
    );
    // The same plan list the switcher is offered, read once and cached: a second cycle asks for nothing.
    const first = asked().length;
    await pub.runCycle();
    assert.equal(asked().length, first, "an unchanged install went back to Planning Center inside its own cache lifetime");
  });

  it("leaves off the page the rundown of a type whose next plan is past the switcher's 60 days, and its notes with it", async () => {
    // Nothing followed on this type, so it opens on its nearest plan, 90 days out: Planning Center lists it, the switcher does not.
    planDays = [90];
    ctl.state = { ...ctl.state, planId: null };
    // The controller keeps its own copy of the plan list, which outlives the API cache: the last case's list would be this one's.
    ctl.reads.clear();
    await pub.start();
    await pub.runCycle();
    await pub.trickle();
    assert.deepEqual(JSON.parse(page.docs.get("plans-upcoming")!).plans, [], "the stub's plan is inside the switcher's window");
    assert.deepEqual(page.putKeys().filter((k) => k.startsWith("rundown-")), [], "a rundown went out for a plan the switcher does not offer");
    for (const r of page.requests) assert.equal(r.body.includes("Song"), false, `${r.method} ${r.path} carries an item of a plan the switcher does not offer`);
    assert.deepEqual(page.manifests().at(-1)!.docs.filter((k) => k.startsWith("rundown-")), []);
  });

  it("tells the page the zone the app's clocks run in, which is not the state's own null", async () => {
    // The wiring, not the rule: appSource.timeZone is what the page's clocks end up reading. The state
    // holds the operator's setting, null while the app follows the host, and the page needs a zone.
    const { appTimeZone, hostTimeZone, setAppTimeZone } = await import("./app-timezone.js");
    ctl.state = { ...ctl.state, timezone: null };
    try {
      setAppTimeZone(null);
      await pub.start();
      await pub.runCycle();
      const followed = JSON.parse(page.docs.get("state")!) as { timezone: unknown };
      assert.equal(followed.timezone, hostTimeZone(), "the page was told null while the app follows the host's clock");
      assert.equal(followed.timezone, appTimeZone());

      setAppTimeZone("Pacific/Auckland");
      await pub.runCycle();
      assert.equal((JSON.parse(page.docs.get("state")!) as { timezone: unknown }).timezone, "Pacific/Auckland");
    } finally {
      setAppTimeZone(null);
    }
  });

  it("sends Planning Center nothing at all while its headroom is tight, and picks up when it clears", async (t) => {
    const said = recordConsole(t);
    // One answer that says 90 of 100 used is what tightens the gate: the live poller's own read does it.
    used = 90;
    await pcoServicesApi.listServiceTypes();
    assert.equal(pcoHttp.rateLimitTight(), true, "the stub did not tighten the gate");
    assert.equal(appSource.pcoTight(), true, "the publisher's source is not reading the gate the live poller uses");
    pcoServicesApi.clearCache();
    net.requests.length = 0;

    await pub.start();
    await pub.runCycle();
    await pub.runCycle();
    await pub.trickle();
    assert.deepEqual(asked(), [], `a tight gate was spent on: ${JSON.stringify(asked())}`);
    assert.ok(page.docs.has("state"), "the documents that need no Planning Center still go");
    assert.equal(said.text("log", "warn", "error").filter((l) => /^\[publish\].*headroom is tight/.test(l)).length, 1);

    // Headroom back: a response that says so is what clears it.
    used = 10;
    await pcoServicesApi.listServiceTypes(); // cache cleared above, so this asks, and the answer says 10 of 100
    assert.equal(pcoHttp.rateLimitTight(), false);
    net.requests.length = 0;
    await pub.runCycle();
    assert.ok(asked().length > 0, "the refresh did not resume");
    assert.equal(said.text("log", "warn", "error").filter((l) => /^\[publish\].*headroom has recovered/.test(l)).length, 1);
  });

  it("says Planning Center can't be read, apart from the page, while its credentials are refused, and stops once they work", async (t) => {
    const said = recordConsole(t);
    pcoStatus = 401;
    await pub.start();
    await pub.runCycle();
    await pub.trickle();
    const failing = pub.status();
    assert.equal(failing.state, "publishing", "the page is reached: Planning Center failing is not a page problem");
    assert.equal(failing.lastError, null);
    assert.deepEqual(failing.sourceProblem, { message: "PCO auth failed — check App ID/Secret in Integrations settings" });
    assert.equal(failing.counts.types, 0);
    assert.ok(page.docs.has("servicecue-layouts"), "the layouts still go out");

    pcoStatus = 200;
    pcoServicesApi.clearCache();
    pub.nudge();
    await pub.runCycle();
    await pub.trickle();
    assert.equal(pub.status().sourceProblem, null);
    assert.equal(said.text("log", "warn", "error").filter((l) => /^\[publish\] Planning Center can be read again$/.test(l)).length, 1);
  });
});
