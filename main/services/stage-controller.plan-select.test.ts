// Choosing a service type and a plan: what the state and settings.json say after.
//
// Switching the service type clears the plan. The fields that name a plan are
// cleared together everywhere else, and the switch left one behind: planDates
// stayed, so Home showed "No plan selected" over the old plan's dates, and the
// next boot restored them.
//
// Planning Center is stubbed: it is the network. Driven through the real
// controller and the real settings store on an empty data dir.

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { PcoReadCache } from "./pco-read-cache.js";
import { setPcoAccount } from "./fixtures/pco-request.js";

tempDataDir("stage-plan-select-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { settingsStore } = await import("./settings-store.js");
const { captureConsole } = await import("./fixtures/capture-console.js");
const { OutageLog } = await import("./repeat-log.js");

const ctl = stageController as unknown as {
  state: Record<string, unknown>;
  broadcast: () => void;
  currentPlanSortDate: string | null;
  loadAllViewRawSlots: (typeId: string | null, planId: string | null) => Promise<void>;
  reads: PcoReadCache;
};
const pco = pcoServicesApi as unknown as Record<string, unknown>;
const liveSvc = pcoLive as unknown as Record<string, unknown>;
const real = {
  listServiceTypes: pco.listServiceTypes,
  listUpcomingPlans: pco.listUpcomingPlans,
  listRecentPlans: pco.listRecentPlans,
  getServiceEnd: liveSvc.getServiceEnd,
  listTeamMembers: pco.listTeamMembers,
  listPersonPrepTags: pco.listPersonPrepTags,
};
const realBroadcast = ctl.broadcast;
const realLoadSlots = ctl.loadAllViewRawSlots;

const HELD = { id: "p-held", title: "Held plan", seriesTitle: "Series", sortDate: "2026-11-16T00:00:00Z", dates: "Nov 16" };
const WED = { id: "p-wed", title: "Midweek", seriesTitle: null, sortDate: "2026-11-18T00:00:00Z", dates: "Nov 18" };

beforeEach(async () => {
  setPcoAccount(pcoHttp, "app", "secret");
  ctl.broadcast = () => {};
  ctl.loadAllViewRawSlots = realLoadSlots;
  pco.listServiceTypes = async () => [
    { id: "1", name: "Sunday" },
    { id: "2", name: "Wednesday" },
  ];
  pco.listUpcomingPlans = async (typeId: string) => (typeId === "1" ? [HELD] : [WED]);
  pco.listRecentPlans = async () => [];
  liveSvc.getServiceEnd = async () => null;
  pco.listTeamMembers = async () => [];
  pco.listPersonPrepTags = async () => [];
  const plan = { serviceTypeId: "1", serviceTypeName: "Sunday", planId: HELD.id, planTitle: HELD.title, planSeriesTitle: HELD.seriesTitle, planDates: HELD.dates };
  ctl.state = { ...ctl.state, ...plan, allowedServiceTypeIds: [], planMode: "manual" };
  ctl.currentPlanSortDate = HELD.sortDate;
  await settingsStore.patch(plan);
});
after(() => {
  Object.assign(pco, real);
  ctl.broadcast = realBroadcast;
  ctl.loadAllViewRawSlots = realLoadSlots;
});

describe("Planning Center answering with no plan", () => {
  it("clears every field of the plan, in memory and in settings.json", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listUpcomingPlans = async () => [];
    await stageController.selectNextPlan();
    const s = ctl.state;
    assert.deepEqual([s.planId, s.planTitle, s.planSeriesTitle, s.planDates], [null, null, null, null], "a field of the old plan was left beside no plan");
    const saved = await settingsStore.load();
    assert.deepEqual([saved.planId, saved.planTitle, saved.planSeriesTitle, saved.planDates], [null, null, null, null]);
    assert.equal(ctl.currentPlanSortDate, null);
  });
});

describe("switching the service type", () => {
  it("clears every field of the plan, in memory and in settings.json", async (t) => {
    captureConsole(t, "log", "warn", "error");
    await stageController.setServiceType("2");
    const noPlan = { planId: null, planTitle: null, planSeriesTitle: null, planDates: null };
    const s = ctl.state;
    assert.deepEqual(
      { planId: s.planId, planTitle: s.planTitle, planSeriesTitle: s.planSeriesTitle, planDates: s.planDates },
      noPlan,
      "the old plan's dates were left on the state beside no plan",
    );
    assert.equal(ctl.currentPlanSortDate, null, "the old plan's date was left for the next override to carry");
    const saved = await settingsStore.load();
    assert.deepEqual(
      { planId: saved.planId, planTitle: saved.planTitle, planSeriesTitle: saved.planSeriesTitle, planDates: saved.planDates },
      noPlan,
      "the old plan's dates were saved beside no plan, for the next boot to restore",
    );
  });

  it("never shows no plan beside the old plan's dates while auto mode moves to another type", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.state = { ...ctl.state, planMode: "auto" };
    pco.listUpcomingPlans = async (typeId: string) => (typeId === "2" ? [WED] : []);
    // What a broadcast during the switch would publish: the state as the boards reload.
    const seen: { planId: unknown; planDates: unknown }[] = [];
    ctl.loadAllViewRawSlots = async (typeId, planId) => {
      seen.push({ planId: ctl.state.planId, planDates: ctl.state.planDates });
      return realLoadSlots.call(stageController, typeId, planId);
    };
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-wed");
    for (const s of seen) {
      if (s.planId === null) assert.equal(s.planDates, null, "mid-switch, the state named no plan beside the old plan's dates");
    }
  });
});

// The manual picker offers the last 30 days beside the upcoming plans
// (listPlans), and setPlan looked only in the upcoming ones: choosing a row
// marked "past" answered "Plan <id> not found". One lookup now serves every
// "which plan is this id" question, and a failed read is never "no such plan".
describe("finding a plan by id", () => {
  const PAST = { id: "p-past", title: "Last week", seriesTitle: null, sortDate: "2026-11-09T00:00:00Z", dates: "Nov 9" };

  it("lets the manual picker choose a past plan it offers", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listRecentPlans = async (typeId: string) => (typeId === "1" ? [PAST] : []);
    const offered = await stageController.listPlans("1");
    assert.ok(offered.some((p) => p.id === PAST.id && p.past), "the picker does not offer the past plan, so the test below proves nothing");
    await stageController.setPlan(PAST.id);
    assert.equal(ctl.state.planId, PAST.id, "a past plan the picker offered could not be chosen");
    assert.equal(ctl.state.planDates, PAST.dates);
    assert.equal((await settingsStore.load()).planId, PAST.id);
  });

  it("does not read the last 30 days for an upcoming plan", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listRecentPlans = async () => {
      throw new Error("Planning Center returned 503");
    };
    await stageController.setPlan(HELD.id);
    assert.equal(ctl.state.planId, HELD.id, "a failed read of past plans stopped an upcoming plan being chosen");
  });

  it("says Planning Center could not answer, not that a past plan does not exist", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listRecentPlans = async () => {
      throw new Error("Planning Center returned 503");
    };
    await assert.rejects(stageController.setPlan(PAST.id), /503/);
  });

  it("still refuses an id Planning Center does not have", async (t) => {
    captureConsole(t, "log", "warn", "error");
    await assert.rejects(stageController.setPlan("p-nowhere"), /Plan p-nowhere not found/);
    assert.equal(ctl.state.planId, HELD.id);
  });

  // A board saved against another plan is checked against Planning Center. When
  // it cannot say, the save is allowed and the reason logged; a failed read of the
  // last 30 days was read as "no such plan" and the save refused.
  it("allows a board saved against a past plan when the last 30 days cannot be read", async (t) => {
    const warns = captureConsole(t, "warn");
    pco.listRecentPlans = async () => {
      throw new Error("Planning Center returned 503");
    };
    const check = (ctl as unknown as { assertTargetPlanBelongs: (target: unknown) => Promise<void> }).assertTargetPlanBelongs;
    await check.call(stageController, { kind: "plan", planId: PAST.id, serviceTypeId: "1" });
    assert.ok(
      warns.some((l) => l.includes("[slots] could not check which service type a plan belongs to")),
      "the allowed save said nothing about why it was not checked",
    );
  });

  it("refuses a board saved against a plan of another type", async (t) => {
    captureConsole(t, "log", "warn", "error");
    const check = (ctl as unknown as { assertTargetPlanBelongs: (target: unknown) => Promise<void> }).assertTargetPlanBelongs;
    await assert.rejects(check.call(stageController, { kind: "plan", planId: WED.id, serviceTypeId: "1" }), /Planning Center has no plan p-wed in service type 1/);
  });
});

// The manual picker lists the last 30 days beside the upcoming plans. A failed
// read of the last 30 days still leaves the upcoming ones, which is what the
// picker wants, but it said nothing: the operator lost last week's plans from
// the list and the log had no line to explain it.
describe("the last 30 days failing to read", () => {
  it("still lists the upcoming plans, and says so once per outage and once when it reads again", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    // Settles at once, so the recovery is said on the first good read.
    ctl.reads.outages = new OutageLog(0);
    pco.listRecentPlans = async () => {
      throw new Error("Planning Center returned 503");
    };
    for (let i = 0; i < 3; i++) {
      assert.deepEqual((await stageController.listPlans("1")).map((p) => p.id), [HELD.id], "a failed read of the last 30 days lost the upcoming plans too");
    }
    const said = lines.filter((l) => l.includes("[plans] the last 30 days of plans could not be read"));
    assert.equal(said.length, 1, `said ${said.length} times over three reads in one outage: ${JSON.stringify(said)}`);
    assert.match(said[0]!, /service type 1.*503/);

    pco.listRecentPlans = async () => [];
    await stageController.listPlans("1");
    await stageController.listPlans("1");
    const back = lines.filter((l) => l.includes("[plans] the last 30 days of plans for service type 1 can be read again"));
    assert.equal(back.length, 1, `the recovery was said ${back.length} times`);
  });
});
