// What Planning Center's read caches do, pinned from the outside before they become one.
//
// pcoServicesApi, the calendar client and the controller each cache reads their own way today.
// These cases drive only their public reads (and the controller's plan reads), with the
// network stubbed and the clock fixed, so they say the same thing whichever file the cache
// lives in. The tiers, holds and lines already pinned elsewhere are not repeated here:
// pco-window-ttl (MEDIUM in a window), pco-failed-reads (held failures, last good parts),
// pco-calendar-service (calendar tiers), pco-account (switching accounts) and
// stage-controller.upcoming-cache (the switcher's list).

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { fakeNetwork } from "./fixtures/fake-network.js";
import { restorePcoRequest, setPcoAccount, stubPcoRequest } from "./fixtures/pco-request.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-pco-read-cache-", { home: true });

const { pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { pcoCalendarService } = await import("./pco-calendar-service.js");
const { stageController } = await import("./stage-controller.js");
const { serviceWindow, DEFAULT_RECONNECT_SCHEDULE } = await import("./service-window.js");
const { appTimeZone } = await import("./app-timezone.js");
const { UPCOMING_CACHE_MS } = await import("./upcoming-plans.js");
const { PCO_FAILURE_HOLD_MS: UPCOMING_OUTAGE_CACHE_MS } = await import("./pco-read-cache.js");

const SEC = 1000;
const MIN = 60 * SEC;
const T0 = Date.parse("2026-03-01T14:00:00.000Z");
const A = { appId: "app-a", secret: "secret-a" };
const B = { appId: "app-b", secret: "secret-b" };

let asked: string[] = [];
let failing: string[] = [];

function respond(url: string): unknown {
  asked.push(url);
  if (failing.some((f) => url.includes(f))) throw new Error("Planning Center returned 503");
  if (url.includes("/people/")) return { data: { id: "5", type: "Person", attributes: { full_name: "Pat" } } };
  return { data: [], included: [] };
}

beforeEach((t) => {
  (t as TestContext).mock.timers.enable({ apis: ["Date"], now: T0 });
  asked = [];
  failing = [];
  // Well outside every window, so MEDIUM is its three minutes.
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  serviceWindow.setWindows([{ open: T0 + 48 * 60 * MIN, close: T0 + 49 * 60 * MIN }]);
  setPcoAccount(pcoHttp, A.appId, A.secret);
  pcoServicesApi.clearCache();
  pcoCalendarService.clearCache();
  stubPcoRequest(pcoHttp, respond);
});
afterEach(() => {
  restorePcoRequest(pcoHttp);
});

/** How many requests one call makes. */
async function cost(call: () => Promise<unknown>): Promise<number> {
  const before = asked.length;
  await call();
  return asked.length - before;
}

describe("Planning Center's read cache: tiers", () => {
  it("serves a LONG read for exactly fifteen minutes, and asks again a millisecond later", async (t) => {
    assert.equal(await cost(() => pcoServicesApi.listServiceTypes()), 1);
    t.mock.timers.setTime(T0 + 15 * MIN);
    assert.equal(await cost(() => pcoServicesApi.listServiceTypes()), 0, "a LONG read expired at its fifteen minutes");
    t.mock.timers.setTime(T0 + 15 * MIN + 1);
    assert.equal(await cost(() => pcoServicesApi.listServiceTypes()), 1, "a LONG read outlived its fifteen minutes");
  });

  it("serves a MEDIUM read for exactly three minutes outside a window, and asks again a millisecond later", async (t) => {
    assert.equal(await cost(() => pcoServicesApi.listUpcomingPlans("1")), 1);
    t.mock.timers.setTime(T0 + 3 * MIN);
    assert.equal(await cost(() => pcoServicesApi.listUpcomingPlans("1")), 0, "a MEDIUM read expired at its three minutes");
    t.mock.timers.setTime(T0 + 3 * MIN + 1);
    assert.equal(await cost(() => pcoServicesApi.listUpcomingPlans("1")), 1, "a MEDIUM read outlived its three minutes");
  });

  it("serves a signed attachment link for two minutes", async (t) => {
    // The link is a POST, which the request stub does not answer.
    const OPEN = "POST https://api.planningcenteronline.com/services/v2/service_types/1/plans/2/all_attachments/3/open";
    const net = fakeNetwork({ [OPEN]: { data: { id: "1", type: "AttachmentActivity", attributes: { attachment_url: "https://files.invalid/x" } } } }, t);
    await pcoServicesApi.openAttachment("1", "2", "3");
    t.mock.timers.setTime(T0 + 2 * MIN);
    await pcoServicesApi.openAttachment("1", "2", "3");
    assert.equal(net.sent(OPEN).length, 1, "a signed link expired at its two minutes");
    t.mock.timers.setTime(T0 + 2 * MIN + 1);
    await pcoServicesApi.openAttachment("1", "2", "3");
    assert.equal(net.sent(OPEN).length, 2, "a signed link outlived its two minutes");
  });
});

describe("Planning Center's read cache: failures", () => {
  it("does not hold a failed MEDIUM read: the next caller asks again", async () => {
    failing = ["/items"];
    await assert.rejects(pcoServicesApi.listPlanItems("1", "2"), /503/);
    await assert.rejects(pcoServicesApi.listPlanItems("1", "2"), /503/);
    assert.equal(asked.filter((u) => u.includes("/items")).length, 2, "a failed plan-items read was held");
  });

  it("holds a failed LONG read for exactly thirty seconds, then asks again", async (t) => {
    failing = ["/plan_times"];
    await assert.rejects(pcoLive.listPlanServiceTimes("1", "2"), /503/);
    t.mock.timers.setTime(T0 + 30 * SEC);
    await assert.rejects(pcoLive.listPlanServiceTimes("1", "2"), /503/);
    assert.equal(asked.length, 1, "a held failure was asked again inside its thirty seconds");
    failing = [];
    t.mock.timers.setTime(T0 + 30 * SEC + 1);
    assert.deepEqual(await pcoLive.listPlanServiceTimes("1", "2"), []);
    assert.equal(asked.length, 2, "a held failure outlived its thirty seconds");
  });

  it("keeps a good answer when a read that started beside it fails later", async () => {
    // Two cold callers: the first answers, the second fails after it. Beta held the failure
    // under its own key and read the good answer first, so a third caller got the list.
    let n = 0;
    stubPcoRequest(pcoHttp, async () => {
      n++;
      if (n === 1) return { data: [{ id: "1", type: "ServiceType", attributes: { name: "Sunday" } }] };
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error("Planning Center returned 503");
    });
    const first = pcoServicesApi.listServiceTypes();
    const second = pcoServicesApi.listServiceTypes().catch((err: unknown) => err);
    await first;
    await second;
    const types = await pcoServicesApi.listServiceTypes().then((t) => t.length, (err: unknown) => `threw ${String(err)}`);
    assert.equal(types, 1, "a failure that landed after a good answer replaced it");
    assert.equal(n, 2, "the third caller asked again");
  });

  it("drops a held failure with its plan's cache", async () => {
    failing = ["/plan_times"];
    await assert.rejects(pcoLive.listPlanServiceTimes("1", "2"), /503/);
    failing = [];
    pcoServicesApi.clearPlanCache("2");
    assert.deepEqual(await pcoLive.listPlanServiceTimes("1", "2"), []);
    assert.equal(asked.length, 2, "clearing a plan's cache kept its held failure");
  });

  it("does not hold a failed calendar read", async () => {
    failing = ["/calendars"];
    await assert.rejects(pcoCalendarService.listCalendars(), /503/);
    await assert.rejects(pcoCalendarService.listCalendars(), /503/);
    assert.equal(asked.length, 2, "a failed calendar read was held");
  });
});

describe("Planning Center's read cache: what a clear drops", () => {
  it("clears one plan's entries and keeps another plan's", async () => {
    await pcoServicesApi.listPlanItems("1", "2");
    await pcoServicesApi.listPlanItems("1", "3");
    pcoServicesApi.clearPlanCache("2");
    assert.equal(await cost(() => pcoServicesApi.listPlanItems("1", "2")), 1, "the cleared plan was still cached");
    assert.equal(await cost(() => pcoServicesApi.listPlanItems("1", "3")), 0, "another plan's items were cleared too");
  });

  it("clears a plan's roster alone, keeping its items", async () => {
    await pcoServicesApi.listPlanItems("1", "2");
    await pcoServicesApi.listTeamMembers("1", "2");
    pcoServicesApi.clearTeamMembersCache("1", "2");
    assert.ok((await cost(() => pcoServicesApi.listTeamMembers("1", "2"))) > 0, "the roster was still cached");
    assert.equal(await cost(() => pcoServicesApi.listPlanItems("1", "2")), 0, "clearing the roster cleared the items too");
  });

  it("keeps the services cache and the calendar's apart", async () => {
    await pcoServicesApi.listServiceTypes();
    await pcoCalendarService.listCalendars();
    pcoServicesApi.clearCache();
    assert.equal(await cost(() => pcoCalendarService.listCalendars()), 0, "clearing the services cache cleared the calendar's");
    assert.equal(await cost(() => pcoServicesApi.listServiceTypes()), 1);
  });
});

describe("Planning Center's read cache: its bound", () => {
  it("holds 200 entries and lets the oldest go first", async () => {
    for (let i = 0; i < 200; i++) await pcoServicesApi.listPlanItems("1", String(1000 + i));
    assert.equal(await cost(() => pcoServicesApi.listPlanItems("1", "1000")), 0, "the 200th entry pushed one out");
    await pcoServicesApi.listPlanItems("1", "2000");
    assert.equal(await cost(() => pcoServicesApi.listPlanItems("1", "1000")), 1, "the oldest entry outlived the bound");
    assert.equal(await cost(() => pcoServicesApi.listPlanItems("1", "1199")), 0, "a newer entry went first");
  });
});

describe("Planning Center's read cache: one account's answers", () => {
  // Every cached read, called for one account, then another, then the first again: the
  // second account asks for itself, and the first is still answered from its own entry.
  const reads: [string, (acct: typeof A) => Promise<unknown>][] = [
    ["service types", (acct) => pcoServicesApi.listServiceTypes(acct)],
    ["upcoming plans", (acct) => pcoServicesApi.listUpcomingPlans("1", acct)],
    ["recent plans", (acct) => pcoServicesApi.listRecentPlans("1", acct)],
    ["item note categories", (acct) => pcoServicesApi.listItemNoteCategories("1", acct)],
    ["plan note categories", (acct) => pcoServicesApi.listPlanNoteCategories("1", acct)],
    ["team names", (acct) => pcoServicesApi.listTeamNames("1", acct)],
    ["plan notes", (acct) => pcoServicesApi.listPlanNotes("1", "2", acct)],
    ["plan items", (acct) => pcoServicesApi.listPlanItems("1", "2", acct)],
    ["plan times", (acct) => pcoLive.listPlanServiceTimes("1", "2", acct)],
    ["time zone", (acct) => pcoServicesApi.listOrgTimeZone(acct)],
    ["person", (acct) => pcoServicesApi.getPerson("5", acct)],
    ["prep tags", (acct) => pcoServicesApi.listPersonPrepTags(acct)],
    ["team members", (acct) => pcoServicesApi.listTeamMembers("1", "2", acct)],
    ["team positions", (acct) => pcoServicesApi.listTeamPositions("1", acct)],
    ["attachments", (acct) => pcoServicesApi.listPlanAttachments("1", "2", acct)],
  ];
  for (const [name, read] of reads) {
    it(`keys ${name} by the account`, async () => {
      assert.ok((await cost(() => read(A))) > 0, `${name} asked nothing the first time`);
      assert.ok((await cost(() => read(B))) > 0, `${name} answered the second account from the first's entry`);
      assert.equal(await cost(() => read(A)), 0, `${name} lost the first account's entry`);
    });
  }

  it("holds a failure for the account that had it, not the next one", async () => {
    failing = ["/plan_times"];
    await assert.rejects(pcoLive.listPlanServiceTimes("1", "2", A), /503/);
    failing = [];
    assert.deepEqual(await pcoLive.listPlanServiceTimes("1", "2", B), [], "the first account's held failure answered the second");
  });

  it("keys the calendar's reads by the account", async () => {
    const window = { fromIso: "2026-03-01T06:00:00Z", toIso: "2026-03-08T06:00:00Z", calendarIds: [], tagIds: [] };
    for (const read of [() => pcoCalendarService.listCalendars(), () => pcoCalendarService.listCalendarTags(), () => pcoCalendarService.listEventInstances(window)]) {
      setPcoAccount(pcoHttp, A.appId, A.secret);
      assert.equal(await cost(read), 1);
      setPcoAccount(pcoHttp, B.appId, B.secret);
      assert.equal(await cost(read), 1, "a calendar read answered the second account from the first's entry");
      setPcoAccount(pcoHttp, A.appId, A.secret);
      assert.equal(await cost(read), 0, "a calendar read lost the first account's entry");
    }
  });
});

describe("Planning Center's read cache: the calendar's tiers", () => {
  it("serves an empty calendar list for exactly thirty seconds", async (t) => {
    // Empty first: the stub lists no calendars.
    await pcoCalendarService.listCalendars();
    t.mock.timers.setTime(T0 + 30 * SEC);
    assert.equal(await cost(() => pcoCalendarService.listCalendars()), 0, "an empty list expired before its thirty seconds");
    t.mock.timers.setTime(T0 + 30 * SEC + 1);
    assert.equal(await cost(() => pcoCalendarService.listCalendars()), 1, "an empty list outlived its thirty seconds");
  });
});

describe("the controller's plan reads", () => {
  type Ctl = {
    state: Record<string, unknown>;
    noteCategoryOrder(serviceTypeId: string): Promise<string[]>;
    reads: import("./pco-read-cache.js").PcoReadCache;
  };
  const ctl = stageController as unknown as Ctl;
  const svc = pcoServicesApi as unknown as Record<string, unknown>;
  const liveSvc = pcoLive as unknown as Record<string, unknown>;
  const real = { ...svc };
  afterEach(() => Object.assign(svc, real));

  it("answers a failed part with its last good value for that key, and the empty answer for another", async (t) => {
    recordConsole(t);
    const fail = new Set<string>();
    svc.listItemNoteCategories = async (id: string) => {
      if (fail.has(id)) throw new Error("Planning Center returned 503");
      return [`cat-${id}`];
    };
    assert.deepEqual(await ctl.noteCategoryOrder("71"), ["cat-71"]);
    fail.add("71");
    fail.add("72");
    assert.deepEqual(await ctl.noteCategoryOrder("71"), ["cat-71"], "a failed part lost its last good value");
    assert.deepEqual(await ctl.noteCategoryOrder("72"), [], "a failed part answered another key's last good value");
  });

  it("keeps the last good values of the 500 parts used most recently", async (t) => {
    recordConsole(t);
    let failAll = false;
    svc.listItemNoteCategories = async (id: string) => {
      if (failAll) throw new Error("Planning Center returned 503");
      return [`cat-${id}`];
    };
    for (let i = 0; i < 500; i++) await ctl.noteCategoryOrder(String(5000 + i));
    // Used again, so it is the newest: the oldest is now 5001.
    await ctl.noteCategoryOrder("5000");
    await ctl.noteCategoryOrder("6000");
    failAll = true;
    assert.deepEqual(await ctl.noteCategoryOrder("5000"), ["cat-5000"], "a part used again was let go as if it were the oldest");
    assert.deepEqual(await ctl.noteCategoryOrder("5001"), [], "the oldest part outlived the bound");
    assert.deepEqual(await ctl.noteCategoryOrder("5002"), ["cat-5002"], "more than one part was let go");
  });

  it("keeps an org-wide part's last good value per account", async (t) => {
    recordConsole(t);
    ctl.state = { ...ctl.state, serviceTypeId: "91", planId: null };
    svc.listUpcomingPlans = async () => [{ id: "92", title: "Sunday", seriesTitle: null, sortDate: null, dates: null }];
    svc.listPlanItems = async () => [];
    svc.listItemNoteCategories = async () => [];
    liveSvc.listPlanServiceTimes = async () => [];
    let down = false;
    svc.listOrgTimeZone = async () => {
      if (down) throw new Error("Planning Center returned 503");
      return "Pacific/Chatham";
    };
    svc.listServiceTypes = async () => {
      if (down) throw new Error("Planning Center returned 503");
      return [{ id: "91", name: "Sunday", itemTypeColors: [{ itemType: "song", color: "#123456" }] }];
    };
    const good = await stageController.getServiceCueRundown("91");
    assert.equal(good.timeZone, "Pacific/Chatham");
    assert.equal(good.itemTypeColors?.length, 1);
    setPcoAccount(pcoHttp, B.appId, B.secret);
    down = true;
    const other = await stageController.getServiceCueRundown("91");
    // A zone no host runs in, so this server's own zone cannot pass for it.
    assert.equal(other.timeZone, appTimeZone(), "another account's rundown took the last account's time zone");
    assert.deepEqual(other.itemTypeColors, [], "another account's rundown took the last account's row colours");
  });

  it("keeps a plan's service times for that plan, not for the next plan of its type", async (t) => {
    recordConsole(t);
    ctl.state = { ...ctl.state, serviceTypeId: "95", planId: null };
    const plan = (id: string) => ({ id, title: `Plan ${id}`, seriesTitle: null, sortDate: null, dates: null });
    svc.listUpcomingPlans = async () => [plan("96"), plan("97")];
    svc.listPlanItems = async () => [];
    svc.listItemNoteCategories = async () => [];
    svc.listOrgTimeZone = async () => null;
    svc.listServiceTypes = async () => [];
    const TIMES = ["2026-03-01T15:00:00Z"];
    liveSvc.listPlanServiceTimes = async (_type: string, planId: string) => {
      if (planId === "97") throw new Error("Planning Center returned 503");
      return TIMES;
    };
    assert.deepEqual((await stageController.getServiceCueRundown("95", "96")).serviceTimes, TIMES);
    assert.deepEqual(
      (await stageController.getServiceCueRundown("95", "97")).serviceTimes,
      [],
      "a plan whose times failed took another plan's times for its projected clock",
    );
  });

  it("says a part's outage once, and once when it is back", async (t) => {
    const record = recordConsole(t);
    const lines = (): string[] => record.text("log", "warn");
    let down = true;
    svc.listItemNoteCategories = async () => {
      if (down) throw new Error("Planning Center returned 503");
      return ["Tech"];
    };
    for (let i = 0; i < 3; i++) {
      t.mock.timers.setTime(T0 + i * MIN);
      await ctl.noteCategoryOrder("81");
    }
    down = false;
    t.mock.timers.setTime(T0 + 5 * MIN);
    await ctl.noteCategoryOrder("81");
    await ctl.noteCategoryOrder("81");
    const said = lines().filter((l) => l.includes("[pco] note categories for service type 81"));
    assert.equal(said.filter((l) => l.includes("could not be read")).length, 1, JSON.stringify(said));
    assert.equal(said.filter((l) => l.includes("can be read again")).length, 1, JSON.stringify(said));
  });

  it("never answers one account's service times with another's last good ones", async (t) => {
    recordConsole(t);
    ctl.state = { ...ctl.state, serviceTypeId: "93", planId: null };
    svc.listUpcomingPlans = async () => [{ id: "94", title: "Sunday", seriesTitle: null, sortDate: null, dates: null }];
    svc.listPlanItems = async () => [];
    svc.listOrgTimeZone = async () => null;
    svc.listServiceTypes = async () => [];
    svc.listItemNoteCategories = async () => [];
    let down = false;
    liveSvc.listPlanServiceTimes = async () => {
      if (down) throw new Error("Planning Center returned 503");
      return ["2026-03-01T15:00:00Z"];
    };
    assert.deepEqual((await stageController.getServiceCueRundown("93", "94")).serviceTimes, ["2026-03-01T15:00:00Z"]);
    setPcoAccount(pcoHttp, B.appId, B.secret);
    down = true;
    assert.deepEqual(
      (await stageController.getServiceCueRundown("93", "94")).serviceTimes,
      [],
      "another account's rundown took the last account's service times",
    );
  });

  it("never answers one account's note categories with another's last good ones", async (t) => {
    recordConsole(t);
    let down = false;
    svc.listItemNoteCategories = async () => {
      if (down) throw new Error("Planning Center returned 503");
      return ["Tech"];
    };
    assert.deepEqual(await ctl.noteCategoryOrder("93"), ["Tech"]);
    setPcoAccount(pcoHttp, B.appId, B.secret);
    down = true;
    assert.deepEqual(await ctl.noteCategoryOrder("93"), [], "another account's rundown took the last account's note categories");
  });

  describe("the switcher's list across accounts", () => {
    const plan = (id: string) => ({ id, title: id, seriesTitle: null, sortDate: "2026-03-03T15:00:00.000Z", dates: "Mar 3" });
    const TYPES: Record<string, string> = { [A.appId]: "1", [B.appId]: "2" };
    let gate: Promise<void> = Promise.resolve();
    let bDown = false;

    beforeEach(() => {
      ctl.state = { ...ctl.state, allowedServiceTypeIds: [], planId: null, serviceTypeId: null };
      ctl.reads.clear();
      ctl.reads.outages.forget();
      gate = Promise.resolve();
      bDown = false;
      svc.listServiceTypes = async (acct: { appId: string }) => {
        await gate;
        if (acct.appId === B.appId && bDown) throw new Error("Planning Center returned 503");
        return [{ id: TYPES[acct.appId], name: `Type of ${acct.appId}`, itemTypeColors: [] }];
      };
      svc.listRecentPlans = async () => [];
      svc.listUpcomingPlans = async (typeId: string) => [plan(`plan-of-${typeId}`)];
    });

    const planIds = async () => (await stageController.getUpcomingPlanList(60)).plans.map((p) => p.planId);

    it("lists the new account's service types after a switch, not the old account's for five minutes", async (t) => {
      recordConsole(t);
      assert.deepEqual(await planIds(), ["plan-of-1"]);
      setPcoAccount(pcoHttp, B.appId, B.secret);
      assert.deepEqual(await planIds(), ["plan-of-2"], "the switcher kept the previous account's list");
    });

    it("answers a failed read with no list, not the previous account's last good one", async (t) => {
      recordConsole(t);
      assert.deepEqual(await planIds(), ["plan-of-1"]);
      setPcoAccount(pcoHttp, B.appId, B.secret);
      bDown = true;
      const list = await stageController.getUpcomingPlanList(60);
      assert.deepEqual(list.plans, [], "the previous account's plans answered the new account's failed read");
      assert.ok(list.unavailable);
    });

    it("does not share a read already out with an asker on the other account", async (t) => {
      recordConsole(t);
      let release!: () => void;
      gate = new Promise<void>((resolve) => (release = resolve));
      const first = planIds();
      setPcoAccount(pcoHttp, B.appId, B.secret);
      const second = planIds();
      release();
      assert.deepEqual(await first, ["plan-of-1"]);
      assert.deepEqual(await second, ["plan-of-2"], "the second account was handed the first account's read");
    });
  });

  it("serves the switcher's list for its five minutes", async (t) => {
    recordConsole(t);
    ctl.state = { ...ctl.state, allowedServiceTypeIds: [], planId: null };
    svc.listServiceTypes = async () => {
      asked.push("types");
      return [{ id: "1", name: "Sunday", itemTypeColors: [] }];
    };
    svc.listUpcomingPlans = async () => [];
    svc.listRecentPlans = async () => [];
    // A window no other case asks for: the list is one slot, whatever window filled it.
    await stageController.getUpcomingPlanList(61);
    // A millisecond either side: beta and the shared cache disagree on the exact instant.
    t.mock.timers.setTime(T0 + UPCOMING_CACHE_MS - 1);
    await stageController.getUpcomingPlanList(61);
    assert.equal(asked.length, 1, "the list expired before its five minutes");
    t.mock.timers.setTime(T0 + UPCOMING_CACHE_MS + 1);
    await stageController.getUpcomingPlanList(61);
    assert.equal(asked.length, 2, "the list outlived its five minutes");
  });

  it("serves the switcher's list at exactly its five minutes, as every cached read is", async (t) => {
    // The shared cache's rule; beta ended this list a millisecond sooner.
    recordConsole(t);
    ctl.state = { ...ctl.state, allowedServiceTypeIds: [], planId: null };
    svc.listServiceTypes = async () => {
      asked.push("types");
      return [{ id: "1", name: "Sunday", itemTypeColors: [] }];
    };
    svc.listUpcomingPlans = async () => [];
    svc.listRecentPlans = async () => [];
    await stageController.getUpcomingPlanList(66);
    t.mock.timers.setTime(T0 + UPCOMING_CACHE_MS);
    const list = await stageController.getUpcomingPlanList(66);
    assert.equal(asked.length, 1, "the list expired at exactly its five minutes");
    assert.equal(list.cacheAgeMs, UPCOMING_CACHE_MS, "its age is not counted on the clock its expiry runs on");
  });

  it("lets a bug in the list's own code through, rather than answering it as unavailable", async (t) => {
    recordConsole(t);
    ctl.state = { ...ctl.state, allowedServiceTypeIds: [], planId: null };
    // Not a list of types: building the switcher from it throws.
    svc.listServiceTypes = async () => null;
    await assert.rejects(stageController.getUpcomingPlanList(69), TypeError, "a bug was answered as Planning Center being unavailable");
  });

  it("keeps the last good list however many rundown parts are kept after it", async (t) => {
    recordConsole(t);
    ctl.state = { ...ctl.state, allowedServiceTypeIds: [], planId: null };
    let down = false;
    svc.listServiceTypes = async () => {
      if (down) throw new Error("Planning Center returned 429");
      return [{ id: "1", name: "Sunday", itemTypeColors: [] }];
    };
    svc.listUpcomingPlans = async () => [{ id: "9", title: "Sunday", seriesTitle: null, sortDate: new Date(T0 + 86_400_000).toISOString(), dates: null }];
    svc.listRecentPlans = async () => [];
    svc.listItemNoteCategories = async (id: string) => [`cat-${id}`];
    await stageController.getUpcomingPlanList(67);
    for (let i = 0; i < 501; i++) await ctl.noteCategoryOrder(String(7000 + i));
    down = true;
    const answer = await stageController.getUpcomingPlanList(68);
    assert.deepEqual(answer.plans.map((p) => p.planId), ["9"], "the bound let the last good list go");
  });

  it("says the outage note however long the cause", async (t) => {
    const record = recordConsole(t);
    const lines = (): string[] => record.text("log", "warn");
    svc.listItemNoteCategories = async () => {
      throw new Error(`Planning Center returned 503: ${"x".repeat(3000)}`);
    };
    for (let i = 0; i < 2; i++) {
      // Past the fifteen minutes after which a run that is still failing is said again.
      t.mock.timers.setTime(T0 + i * 16 * MIN);
      await ctl.noteCategoryOrder("88");
    }
    const said = lines().filter((l) => l.includes("[pco] note categories for service type 88"));
    assert.ok(said.some((l) => l.includes("still failing after 2 attempts")), "a long cause cut the outage note off");
  });

  it("holds one unavailable answer: a window that fails after another replaces its hold", async (t) => {
    recordConsole(t);
    ctl.state = { ...ctl.state, allowedServiceTypeIds: [], planId: null };
    svc.listServiceTypes = async () => {
      asked.push("types");
      throw new Error("Planning Center returned 429");
    };
    await stageController.getUpcomingPlanList(64);
    await stageController.getUpcomingPlanList(65);
    const asks = asked.length;
    t.mock.timers.setTime(T0 + SEC);
    await stageController.getUpcomingPlanList(64);
    assert.equal(asked.length, asks + 1, "an older window's hold outlived the newer failure that replaced it");
  });

  it("holds an unavailable list for its thirty seconds, answering with the last list read for any window", async (t) => {
    recordConsole(t);
    ctl.state = { ...ctl.state, allowedServiceTypeIds: [], planId: null };
    let typesFail = false;
    svc.listServiceTypes = async () => {
      asked.push("types");
      if (typesFail) throw new Error("Planning Center returned 429");
      return [{ id: "1", name: "Sunday", itemTypeColors: [] }];
    };
    svc.listUpcomingPlans = async () => [{ id: "9", title: "Sunday", seriesTitle: null, sortDate: new Date(T0 + 86_400_000).toISOString(), dates: null }];
    svc.listRecentPlans = async () => [];
    await stageController.getUpcomingPlanList(62);
    typesFail = true;
    t.mock.timers.setTime(T0 + MIN);
    const down = await stageController.getUpcomingPlanList(63);
    assert.equal(down.unavailable, "Planning Center returned 429");
    assert.deepEqual(down.plans.map((p) => p.planId), ["9"], "the unavailable answer dropped the list last read for another window");
    assert.equal(down.cacheAgeMs, MIN);
    const asks = asked.length;
    t.mock.timers.setTime(T0 + MIN + UPCOMING_OUTAGE_CACHE_MS - 1);
    assert.equal((await stageController.getUpcomingPlanList(63)).unavailable, "Planning Center returned 429");
    assert.equal(asked.length, asks, "the unavailable answer was not held");
    t.mock.timers.setTime(T0 + MIN + UPCOMING_OUTAGE_CACHE_MS + 1);
    await stageController.getUpcomingPlanList(63);
    assert.equal(asked.length, asks + 1, "the unavailable answer outlived its thirty seconds");
  });
});
