// The followed plan is over, and Planning Center's plan lists cannot be read.
//
// The finished plan comes off the screens: last Sunday must not sit there until Planning
// Center answers. But a week nobody could read is not an empty one. It was taken for one,
// logged as "no upcoming plans", and with no plan left to roll over from nothing asked
// again until the next auto-refresh, up to a day later.
//
// The real client, controller and timers; only the network and the clock are replaced.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { fakeNetwork, reply, type FakeNetwork } from "./fixtures/fake-network.js";
import { jsonApi, setPcoAccount } from "./fixtures/pco-request.js";
import { makeLive } from "./fixtures/live-dto.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { StageState } from "../types/stage.js";

const heard = recordConsole();
tempDataDir("stage-unread-week-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { settingsStore } = await import("./settings-store.js");
const { pcoLive } = await import("./pco-live.js");
const { livePoller } = await import("./live-poller.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { serviceWindow } = await import("./service-window.js");
const { OutageLog } = await import("./repeat-log.js");

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-11-15T20:00:00Z");
const SERVICES = "https://api.planningcenteronline.com/services/v2";
const API = `${SERVICES}/service_types`;

const ctl = stageController as unknown as {
  state: StageState;
  autoAdvancedFromPlanId: string | null;
  rolloverRetry: unknown;
  firstRefreshFailedAt: number | null;
  refreshesRunning: number;
  reselectInFlight: Promise<void> | null;
  reads: { outages: InstanceType<typeof OutageLog> };
};

const plan = (id: string, title: string, sortDate: string) => ({ id, type: "Plan", attributes: { title, dates: title, sort_date: sortDate } });
/** Followed, and its service ended five hours ago. */
const OVER = plan("900", "Last service", "2026-11-15T14:00:00Z");
const NEXT = plan("901", "Next service", "2026-11-22T15:00:00Z");
const PICKED = plan("902", "Picked by hand", "2026-11-29T15:00:00Z");

const ENDS = new Map([[OVER.id, "2026-11-15T15:00:00Z"]]);

/** Whether the plan lists answer, and with what. */
let listsDown: boolean;
/** Whether the plans' own times do. */
let timesDown: boolean;
let upcoming: unknown[];
/** A second service type, when a test has one: what it lists, and whether that answers. */
let second: { upcoming: unknown[]; down: boolean } | null;
let net: FakeNetwork;
let windows: { mock: { restore(): void } };

const UPCOMING = `GET ${API}/:type/plans?filter&order&per_page`;
const asked = (): number => net.sent(UPCOMING).length;
const said = (what: RegExp): string[] => heard.text("log", "warn", "error").filter((l) => what.test(l));
const planId = (): string | null => stageController.getState().planId;

const until = async (done: () => boolean, never: string): Promise<void> => {
  const deadline = performance.now() + 5_000;
  do {
    assert.ok(performance.now() < deadline, never);
    await new Promise((r) => setImmediate(r));
  } while (!done());
};
/** Until nothing the timers or an operator started is still running. */
const settle = (): Promise<void> => until(() => ctl.refreshesRunning === 0 && !ctl.reselectInFlight, "a refresh never ended");
/** `n` minutes, one at a time, each let finish. */
const minutes = async (t: TestContext, n: number): Promise<void> => {
  for (let i = 0; i < n; i++) {
    t.mock.timers.tick(MIN);
    await settle();
  }
};

beforeEach(async (context) => {
  const t = context as TestContext;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
  t.mock.method(pcoHttp as unknown as { sleep(): Promise<void> }, "sleep", async () => {});
  // Reads the same lists for the reconnect windows, and is no part of choosing a plan.
  windows = t.mock.method(stageController, "refreshServiceWindows", async () => {});
  listsDown = true;
  timesDown = false;
  upcoming = [NEXT, PICKED];
  second = null;
  net = fakeNetwork(
    {
      [`GET ${API}?per_page`]: () => jsonApi(["1", ...(second ? ["2"] : [])].map((id) => ({ id, type: "ServiceType", attributes: { name: `Type ${id}` } }))),
      [UPCOMING]: (req) => {
        const list = req.path.includes("/2/") ? second! : { upcoming, down: listsDown };
        return list.down ? reply(503, { errors: [{ title: "No healthy upstream" }] }) : jsonApi(list.upcoming);
      },
      [`GET ${API}/:type/plans/:plan/plan_times?per_page`]: (req) =>
        timesDown ? reply(503, {}) : jsonApi([{ id: "t-1", type: "PlanTime", attributes: { time_type: "service", starts_at: "2026-11-15T14:00:00Z", ends_at: ENDS.get(req.path.split("/").at(-2)!) ?? "2026-11-30T16:00:00Z" } }]),
      [`GET ${API}/:type/plans/:plan/team_members?include&per_page`]: jsonApi([]),
      [`GET ${SERVICES}/tag_groups?per_page`]: jsonApi([]),
    },
    t,
  );
  setPcoAccount(pcoHttp, "app", "secret");
  pcoServicesApi.clearCache();
  const followed = { serviceTypeId: "1", serviceTypeName: "Sunday", planId: OVER.id, planTitle: "Last service", planSeriesTitle: null, planDates: "Nov 15", allowedServiceTypeIds: [], planMode: "auto" as const };
  await settingsStore.patch(followed);
  ctl.state = { ...ctl.state, ...followed, pcoConfigured: true };
  Object.assign(ctl, { autoAdvancedFromPlanId: null, rolloverRetry: null, firstRefreshFailedAt: null });
  // Settles at once, so a recovery is said on the first good read.
  ctl.reads.outages = new OutageLog(0);
  heard.lines.length = 0;
  stageController.startAutoRefresh(12 * HOUR);
});
afterEach(() => stageController.stopAutoRefresh());

const reselect = stageController as unknown as { planTurns: number; scheduleGlobalReselect(turn: number): void };
/** Every way a scan is started, and how a failed one is told to whoever started it. */
const WAYS: { way: string; start: (t: TestContext) => Promise<unknown>; told: RegExp }[] = [
  { way: "the rollover", start: () => stageController.maybeAutoAdvance(), told: /auto rollover error: .*could not read the upcoming plans/ },
  {
    way: "the auto-refresh",
    start: async (t) => t.mock.timers.tick(12 * HOUR),
    told: /auto-refresh failed: .*could not read the upcoming plans/,
  },
  { way: "a start", start: () => stageController.firstRefresh(), told: /the first Planning Center refresh failed.*could not read the upcoming plans/ },
  { way: "a change of the allowed service types", start: () => stageController.setAllowedServiceTypes(["1"]), told: /plan re-selection failed: .*could not read the upcoming plans/ },
  { way: "Refresh now", start: () => stageController.refresh().catch((err: Error) => console.error(`the operator is told: ${err.message}`)), told: /the operator is told: could not read the upcoming plans/ },
];

describe("a plan that is over, while no plan list can be read", () => {
  for (const { way, start, told } of WAYS) {
    it(`${way}: comes off the screens as a failed read, asked again each minute until a plan is found`, async (t) => {
      await start(t);
      await settle();
      assert.equal(planId(), null, "last Sunday stayed on the screens");
      assert.equal((await settingsStore.load()).planId, null);
      assert.equal(said(told).length, 1, `whoever started the scan was not told it failed: ${heard.text().join("\n")}`);
      assert.deepEqual(said(/no upcoming plans found/), [], "a week nobody could read was logged as an empty one");
      assert.equal(said(/trying again every minute/).length, 1, heard.text().join("\n"));

      const before = asked();
      await minutes(t, 1);
      assert.ok(asked() > before, "nothing asked again within a minute");
      heard.lines.length = 0;
      // Short of the reminder every outage gives each 15 minutes (repeat-log.ts).
      await minutes(t, 13);
      assert.deepEqual(heard.text(), [], "the retries fill the log");

      listsDown = false;
      await minutes(t, 1);
      assert.equal(planId(), NEXT.id);
      assert.equal(said(/Planning Center refreshed, \d+ min after the retries began/).length, 1);
      const answered = asked();
      await minutes(t, 10);
      assert.equal(asked(), answered, "it went on asking after a plan was found");
    });
  }

  it("is an empty week once every list answers with no plans, said once and not asked again", async (t) => {
    await stageController.maybeAutoAdvance();
    listsDown = false;
    upcoming = [];
    await minutes(t, 1);
    assert.equal(said(/no upcoming plans found/).length, 1);
    const answered = asked();
    await minutes(t, 10);
    assert.equal(asked(), answered);
    assert.equal(planId(), null);
  });

  for (const { way, start } of WAYS) {
    it(`${way}: an empty week that could not be saved is still an empty week, not asked again`, async (t) => {
      listsDown = false;
      upcoming = [];
      t.mock.method(settingsStore, "patch", async () => {
        throw new Error("ENOSPC: no space left on device");
      });
      // The allowed types' own save fails before any scan: that way in starts one as the press of Auto does.
      if (way.includes("allowed")) reselect.scheduleGlobalReselect(++reselect.planTurns);
      else await start(t);
      await settle();
      assert.equal(planId(), null);
      assert.ok(said(/ENOSPC/).length > 0, "no save failed, so this proves nothing");
      assert.deepEqual(said(/trying again every minute/), [], "a full disk was said to be a failed read");
      const answered = asked();
      await minutes(t, 5);
      assert.equal(asked(), answered, "it went on reading Planning Center because this box could not save");
    });
  }

  it("is rolled over from again, when a scan that could not read its end had followed it back", async (t) => {
    await stageController.maybeAutoAdvance();
    // Planning Center lists a plan for the whole of its day, and its times do not answer.
    [listsDown, timesDown, upcoming] = [false, true, [OVER, NEXT]];
    pcoServicesApi.clearCache();
    await minutes(t, 1);
    assert.equal(planId(), OVER.id, "the plan was not followed back, so this proves nothing");
    timesDown = false;
    // The failed read of its times is held for a little while.
    await minutes(t, 1);
    await stageController.maybeAutoAdvance();
    assert.equal(planId(), NEXT.id, "the first rollover counted as made, so the finished plan stayed");
  });

  it("stays when Auto is turned off while the scan reads", async (t) => {
    const types = holdTypes(t);
    const rollover = stageController.maybeAutoAdvance();
    await turns();
    assert.ok(types.out(), "no scan is out, so this proves nothing");
    await stageController.setPlanMode("manual");
    types.answer();
    await rollover;
    assert.equal(planId(), OVER.id, "a scan cleared the plan of an operator who had turned Auto off");
  });
});

/** Hold the scan's first read, the service types, until the test lets it answer. */
function holdTypes(t: TestContext): { out: () => boolean; answer: () => void } {
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  const read = pcoServicesApi.listServiceTypes.bind(pcoServicesApi);
  // Later reads answer at once.
  const list = t.mock.method(pcoServicesApi, "listServiceTypes", read);
  list.mock.mockImplementationOnce(async () => {
    await held;
    return read();
  });
  return { out: () => list.mock.callCount() === 1, answer };
}
const turns = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

describe("while the scan is owed", () => {
  /** A pick by hand, found though the scan's list is down. */
  const pick = async (t: TestContext): Promise<void> => {
    const found = t.mock.method(stageController as unknown as { findPlan(): Promise<unknown> }, "findPlan", async () => ({ id: PICKED.id, title: "Picked by hand", seriesTitle: null, sortDate: "2026-11-29T15:00:00Z", dates: "Nov 29" }));
    await stageController.setPlan(PICKED.id);
    found.mock.restore();
  };

  for (const { way, start } of WAYS) {
    it(`after ${way}, a plan picked by hand stays, with Planning Center down and once it answers`, async (t) => {
      await start(t);
      await settle();
      await pick(t);
      await minutes(t, 2);
      assert.equal(planId(), PICKED.id, "a retry that read nothing took the pick off");
      listsDown = false;
      await minutes(t, 3);
      assert.equal(planId(), PICKED.id, "a retry replaced the operator's pick");
      const answered = asked();
      await minutes(t, 5);
      assert.equal(asked(), answered, "it went on asking for a plan the operator had chosen");
    });
  }

  for (const { way, start } of WAYS) {
    it(`after ${way}, a service type picked with its plans unread does not end it`, async (t) => {
      await start(t);
      await settle();
      await assert.rejects(stageController.setServiceType("1"), /503/);
      await minutes(t, 2);
      assert.equal(planId(), null);
      listsDown = false;
      await minutes(t, 1);
      assert.equal(planId(), NEXT.id, `no plan is followed, and nothing asks for one: ${heard.text().join("\n")}`);
    });
  }

  it("Next plan finding none does not end it", async (t) => {
    await stageController.maybeAutoAdvance();
    listsDown = false;
    upcoming = [];
    await stageController.selectNextPlan();
    pcoServicesApi.clearCache();
    upcoming = [NEXT];
    await minutes(t, 1);
    assert.equal(planId(), NEXT.id);
  });

  it("a start's retry overtaken by the rollover that clears the plan does not end it", async (t) => {
    const down = t.mock.method(pcoServicesApi, "listServiceTypes", async () => {
      throw new Error("Planning Center returned 503");
    });
    await stageController.firstRefresh();
    assert.equal(planId(), OVER.id);
    down.mock.restore();
    const types = holdTypes(t);
    t.mock.timers.tick(MIN);
    await turns();
    assert.ok(types.out(), "no retry is out, so this proves nothing");
    await stageController.maybeAutoAdvance();
    assert.equal(planId(), null);
    // The retry's own lists answer; its scan is older than the rollover's.
    listsDown = false;
    pcoServicesApi.clearCache();
    types.answer();
    await settle();
    assert.equal(said(/dropped: superseded by a newer scan/).length, 1);
    assert.deepEqual(said(/Planning Center refreshed/), [], "a scan that applied nothing was said to be a refresh");
    await minutes(t, 1);
    assert.equal(planId(), NEXT.id);
  });

  for (const landing of ["between two tries", "while a retry reads"]) {
    it(`a pick begun before the scan failed, and landing ${landing}, stays`, async (t) => {
      let found!: () => void;
      t.mock.method(stageController as unknown as { findPlan(): Promise<unknown> }, "findPlan", () => new Promise((r) => (found = () => r({ id: PICKED.id, title: "Picked by hand", seriesTitle: null, sortDate: "2026-11-29T15:00:00Z", dates: "Nov 29" }))));
      const picking = stageController.setPlan(PICKED.id);
      await stageController.maybeAutoAdvance();
      listsDown = false;
      const types = landing === "while a retry reads" ? holdTypes(t) : null;
      if (types) {
        t.mock.timers.tick(MIN);
        await turns();
        assert.ok(types.out(), "no retry is out, so this proves nothing");
      }
      found();
      await picking;
      types?.answer();
      await minutes(t, 2);
      assert.equal(planId(), PICKED.id, "a retry replaced the operator's pick");
    });
  }

  it("is said without blaming Planning Center when a config restore stopped the scan", async (t) => {
    listsDown = false;
    ctl.state = { ...ctl.state, planId: null };
    const resume = stageController.pauseBackgroundWork();
    t.after(resume);
    await assert.rejects(stageController.selectGlobalNextPlan(), /a config restore is landing/);
    assert.deepEqual(said(/trying again every minute/), ["[stage-controller] no plan is followed, as the scan for one did not finish; trying again every minute until one does"]);
    resume();
    await minutes(t, 1);
    assert.equal(planId(), NEXT.id);
    assert.deepEqual(said(/Planning Center refreshed/), ["[stage-controller] Planning Center refreshed, 1 min after the retries began"]);
  });

  it("turning Auto off ends it, and says nothing was refreshed", async (t) => {
    await stageController.maybeAutoAdvance();
    await stageController.setPlanMode("manual");
    listsDown = false;
    heard.lines.length = 0;
    const before = asked();
    await minutes(t, 3);
    assert.equal(planId(), null);
    assert.equal(asked(), before);
    assert.deepEqual(heard.text(), []);
  });

  it("turning Auto off and on again still finds a plan", async (t) => {
    await stageController.maybeAutoAdvance();
    await stageController.setPlanMode("manual");
    await stageController.setPlanMode("auto");
    await settle();
    listsDown = false;
    await minutes(t, 1);
    assert.equal(planId(), NEXT.id);
  });

  it("is not owed by a scan that fails after Auto was turned off", async (t) => {
    ctl.state = { ...ctl.state, planId: null };
    let fail!: () => void;
    t.mock.method(pcoServicesApi, "listServiceTypes", () => new Promise((_, reject) => (fail = () => reject(new Error("Planning Center returned 503")))));
    await stageController.setPlanMode("auto");
    await stageController.setPlanMode("manual");
    fail();
    await settle();
    assert.equal(said(/plan re-selection failed/).length, 1);
    assert.deepEqual(said(/trying again every minute/), []);
  });

  it("turning Auto off while a retry reads ends it, and says nothing was refreshed", async (t) => {
    await stageController.maybeAutoAdvance();
    const types = holdTypes(t);
    t.mock.timers.tick(MIN);
    await turns();
    assert.ok(types.out(), "no retry is out, so this proves nothing");
    await stageController.setPlanMode("manual");
    listsDown = false;
    types.answer();
    await settle();
    assert.deepEqual(said(/Planning Center refreshed/), []);
    assert.equal(ctl.firstRefreshFailedAt, null);
  });

  it("a plan picked while a retry reads Planning Center stays", async (t) => {
    await stageController.maybeAutoAdvance();
    listsDown = false;
    const types = holdTypes(t);
    t.mock.timers.tick(MIN);
    await turns();
    assert.ok(types.out(), "no retry is out, so this proves nothing");
    await pick(t);
    types.answer();
    await minutes(t, 2);
    assert.equal(planId(), PICKED.id);
  });
});

// The real poller and recorder run: what matters is that the service is recorded.
describe("plans that read again, hours later, with a new service live", () => {
  /** The live plan, one a test: the recorder and the caches outlast one. */
  let id = "9030";
  /** Three hours of failing retries, over which type 2's evening service begins, due to end at `ends`. */
  async function outage(t: TestContext, ends: string): Promise<void> {
    windows.mock.restore();
    id = String(Number(id) + 1);
    ENDS.set(id, ends);
    second = { upcoming: [plan(id, "Evening service", "2026-11-15T21:00:00Z")], down: true };
    // Known before the outage: a window next week, so the poller may slow down.
    serviceWindow.setWindows([{ open: NOW + 6 * 24 * HOUR, close: NOW + 7 * 24 * HOUR }]);
    Object.assign(ctl, { windowsByPlan: new Map([["1:901", { open: NOW + 6 * 24 * HOUR, close: NOW + 7 * 24 * HOUR }]]), plansByType: new Map([["1", ["901"]]]) });
    t.mock.method(pcoLive, "getLive", async (_type: string, asked: string) =>
      asked === id
        ? makeLive({ mode: "item", currentItemId: "i-1", currentItemTitle: "Song", liveStartAt: "2026-11-15T21:05:00Z", serviceTimeId: "t-1", serviceTimeStartsAt: "2026-11-15T21:00:00Z" })
        : makeLive(),
    );
    t.after(() => {
      livePoller.stop();
      serviceWindow.setWindows([]);
    });
    // Its own tick rolls over from the finished plan.
    livePoller.start();
    await until(() => ctl.firstRefreshFailedAt !== null, "the rollover never ran");
    await minutes(t, 180);
    assert.equal(planId(), null);
  }
  const seconds = async (t: TestContext, n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      t.mock.timers.tick(1_000);
      await settle();
      await turns();
    }
  };
  /** Followed, shown live and recorded. */
  async function assertRecorded(): Promise<void> {
    assert.equal(planId(), id);
    assert.equal(stageController.getLastLive()?.mode, "item", "the live state was not read");
    // The recorder reads and writes real files, which no mocked clock moves.
    await until(() => JSON.stringify(serviceTimelineRecorder).includes(`"planId":"${id}"`), "no recording was opened");
  }

  it("follows and records it, not the plan merely coming up", async (t) => {
    await outage(t, "2026-11-15T23:30:00Z");
    listsDown = second!.down = false;
    await seconds(t, 65);
    await assertRecorded();
  });

  it("does with only its own type readable", async (t) => {
    await outage(t, "2026-11-15T23:30:00Z");
    second!.down = false;
    await seconds(t, 65);
    await assertRecorded();
  });

  // Left on in Planning Center Live, a morning plan would otherwise be taken over the
  // service running now, and kept.
  it("passes over a plan past its planned end, live or not", async (t) => {
    await outage(t, "2026-11-15T21:30:00Z");
    listsDown = second!.down = false;
    await seconds(t, 65);
    assert.equal(planId(), NEXT.id);
  });

  it("with only another type readable follows that one's, and moves to it at the next refresh after its own reads", async (t) => {
    await outage(t, "2026-11-15T23:30:00Z");
    listsDown = false;
    await minutes(t, 1);
    assert.equal(planId(), NEXT.id);
    second!.down = false;
    await stageController.refresh(false);
    assert.equal(planId(), id);
    // Next week's plan was read at the slow rate (live-poller.ts DORMANT_INTERVAL_MS).
    await seconds(t, 5 * 60);
    await assertRecorded();
  });
});
