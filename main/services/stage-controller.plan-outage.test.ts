// Auto mode keeps the plan it follows while Planning Center cannot be read.
//
// selectGlobalNextPlan reads each allowed service type's upcoming plans and
// catches each type's failure, so one bad type does not stop the others. With
// every type failing it used to reach "no upcoming plans" and clear the plan:
// /patch, /stageplots and every slot board fell back to their defaults on one
// failed poll, and back again on the next good one. A read that failed for
// every type is a failed read, not an empty week.
//
// A partial failure is the same question one level down. When the type the
// followed plan belongs to cannot be read and another type answers with a plan,
// that answer says nothing about the followed plan: the controller holds it, and
// moves only on positive information, a plan another type reports LIVE now (in
// a plan item, near now: what a recorder would start on).
//
// Planning Center is stubbed: it is the network. Driven through the real
// controller.

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-plan-outage-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoService } = await import("./pco-service.js");
const { captureConsole } = await import("./fixtures/capture-console.js");
const { OutageLog } = await import("./repeat-log.js");

const ctl = stageController as unknown as {
  state: Record<string, unknown>;
  pcoAppId: string | null;
  pcoSecret: string | null;
  broadcast: () => void;
  lastLive: unknown;
  liveStale: boolean;
  plansOutage: InstanceType<typeof OutageLog>;
  autoAdvancedFromPlanId: string | null;
  rolloverRetry: unknown;
  rolloverWaitSaidFor: string | null;
};
const pco = pcoService as unknown as Record<string, unknown>;
const real = {
  listServiceTypes: pco.listServiceTypes,
  listUpcomingPlans: pco.listUpcomingPlans,
  getServiceEnd: pco.getServiceEnd,
  getLive: pco.getLive,
  listTeamMembers: pco.listTeamMembers,
  listPersonPrepTags: pco.listPersonPrepTags,
};

const WED = { id: "p-wed", title: "Midweek", seriesTitle: null, sortDate: "2026-11-18T00:00:00Z", dates: "Nov 18" };

/** A live reading for a plan another type follows. `item` is a plan item running
 *  now; `preservice` is the countdown Planning Center gives every plan with a
 *  service time, which says nothing about whether it is happening. */
function liveReading(mode: "item" | "preservice" | "none", startsAt: string | null = new Date(Date.now() - 30 * 60_000).toISOString()) {
  return { mode, currentItemId: mode === "item" ? "item-1" : null, liveStartAt: null, serviceTimeStartsAt: startsAt };
}

let liveProbes: string[] = [];
const realBroadcast = ctl.broadcast;

let broadcasts = 0;
beforeEach(() => {
  ctl.pcoAppId = "app";
  ctl.pcoSecret = "secret";
  ctl.state = { ...ctl.state, allowedServiceTypeIds: [], serviceTypeId: "1", planId: "p-held", planTitle: "Held plan", planDates: "Nov 16", planMode: "auto" };
  ctl.autoAdvancedFromPlanId = null;
  ctl.rolloverRetry = null;
  ctl.rolloverWaitSaidFor = null;
  ctl.lastLive = null;
  ctl.liveStale = false;
  // Settles at once, so a recovery is said on the first good read.
  ctl.plansOutage = new OutageLog(0);
  broadcasts = 0;
  liveProbes = [];
  ctl.broadcast = () => {
    broadcasts++;
  };
  pco.listServiceTypes = async () => [
    { id: "1", name: "Sunday" },
    { id: "2", name: "Wednesday" },
  ];
  pco.getServiceEnd = async () => null;
  pco.getLive = async (_a: string, _s: string, typeId: string, planId: string) => {
    liveProbes.push(`${typeId}:${planId}`);
    return liveReading("none");
  };
  pco.listTeamMembers = async () => [];
  pco.listPersonPrepTags = async () => [];
});
after(async () => {
  Object.assign(pco, real);
  ctl.broadcast = realBroadcast;
});

describe("selectGlobalNextPlan during an outage", () => {
  it("keeps the plan, and says why, when every service type's plans fail to read", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    pco.listUpcomingPlans = async () => {
      throw new Error("Planning Center returned 503");
    };
    await assert.rejects(stageController.selectGlobalNextPlan(), /could not read the upcoming plans of 2 of 2 service types/);
    assert.equal(ctl.state.planId, "p-held", "one failed poll cleared the plan the screens follow");
    assert.equal(broadcasts, 0, "a failed read broadcast a changed state");
    assert.ok(!lines.some((l) => l.includes("no upcoming plans found")), "a failed read was logged as an empty week");
  });

  it("keeps the plan when one type fails and the others answer with no plans", async (t) => {
    captureConsole(t, "log", "warn", "error");
    // The failed type may be the one whose plan the screens follow: an empty
    // answer from the others does not say the week is empty.
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [];
    };
    await assert.rejects(stageController.selectGlobalNextPlan(), /could not read the upcoming plans/);
    assert.equal(ctl.state.planId, "p-held", "a partial failure cleared the plan the screens follow");
    assert.equal(broadcasts, 0);
  });

  it("still clears the plan when Planning Center answers that no type has one", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listUpcomingPlans = async () => [];
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, null);
  });

  // Changed with the hold: this used to pin the switch. The followed plan's own
  // type failing while another answers with a plan that is merely next now holds.
  it("holds the followed plan when its own type fails and another answers with a plan that is not live", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    // The countdown every plan with a service time gets: not live.
    pco.getLive = async (_a: string, _s: string, typeId: string, planId: string) => {
      liveProbes.push(`${typeId}:${planId}`);
      return liveReading("preservice");
    };
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-held", "a next plan from another type displaced the plan whose type failed");
    assert.equal(ctl.state.serviceTypeId, "1");
    assert.equal(broadcasts, 0, "a hold broadcast a changed state");
  });

  it("follows the types that answered when a type other than the followed plan's fails", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listServiceTypes = async () => [
      { id: "1", name: "Sunday" },
      { id: "2", name: "Wednesday" },
      { id: "3", name: "Youth" },
    ];
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "3") throw new Error("Planning Center returned 503");
      if (typeId === "1") return [{ id: "p-sun", title: "Sunday", seriesTitle: null, sortDate: "2026-11-22T00:00:00Z", dates: "Nov 22" }];
      return [WED];
    };
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-wed");
    assert.deepEqual(liveProbes, [], "a poll with the followed type readable probed other types' live state");
  });

  it("switches to another type's plan when Planning Center reports it live now", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    pco.getLive = async (_a: string, _s: string, typeId: string, planId: string) => {
      liveProbes.push(`${typeId}:${planId}`);
      return liveReading("item");
    };
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-wed", "a plan live now on another type did not displace the held plan");
    assert.equal(ctl.state.serviceTypeId, "2");
  });

  it("holds when another type's plan is parked past its SERVICE END", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    pco.getLive = async () => ({ ...liveReading("item"), serviceEnded: true });
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-held", "a service already over on another type displaced the held plan");
  });

  it("holds when another type's plan is in an item but its service is days away", async (t) => {
    captureConsole(t, "log", "warn", "error");
    // Somebody stepping through next week's plan in Planning Center Live.
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    pco.getLive = async () => liveReading("item", new Date(Date.now() + 5 * 24 * 60 * 60_000).toISOString());
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-held", "a plan stepped through days ahead displaced the held plan");
  });

  it("holds, and says so, when another type's live state cannot be read", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    pco.getLive = async () => {
      throw new Error("Planning Center returned 429");
    };
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-held", "an unreadable live state was taken as live");
    assert.ok(
      lines.some((l) => l.includes("[plans]") && l.includes("Planning Center returned 429")),
      `the failed live read went unsaid: ${lines.join(" | ")}`,
    );
  });

  it("keeps the followed plan while it is itself live, whatever another type reports", async (t) => {
    captureConsole(t, "log", "warn", "error");
    // Switching away from a running service would stop its recording.
    ctl.lastLive = liveReading("item");
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    pco.getLive = async (_a: string, _s: string, typeId: string, planId: string) => {
      liveProbes.push(`${typeId}:${planId}`);
      return liveReading("item");
    };
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-held", "a second live service displaced the followed one mid-service");
  });

  it("does not hold for a type the operator no longer allows", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.state = { ...ctl.state, allowedServiceTypeIds: ["2"] };
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-wed");
  });

  it("says the hold once, not once per poll, and says when it ends", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    let sundayDown = true;
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") {
        if (sundayDown) throw new Error("Planning Center returned 503");
        return [{ id: "p-held", title: "Held plan", seriesTitle: null, sortDate: "2026-11-16T00:00:00Z", dates: "Nov 16" }];
      }
      return [WED];
    };
    await stageController.selectGlobalNextPlan();
    await stageController.selectGlobalNextPlan();
    await stageController.selectGlobalNextPlan();
    const holds = lines.filter((l) => l.includes("[plans] holding the followed plan"));
    assert.equal(holds.length, 1, `the hold was said ${holds.length} times over three polls`);
    sundayDown = false;
    await stageController.selectGlobalNextPlan();
    await stageController.selectGlobalNextPlan();
    const ends = lines.filter((l) => l.includes("[plans]") && l.includes("can be read again"));
    assert.equal(ends.length, 1, `the end of the hold was said ${ends.length} times: ${lines.join(" | ")}`);
    assert.equal(ctl.state.planId, "p-held");
  });

  it("says the hold again when the reason it cannot read changes mid-outage, and not when it repeats", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    let reason = "PCO API error 429: Too Many Requests";
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error(reason);
      return [WED];
    };
    const holds = () => lines.filter((l) => l.includes("[plans] holding the followed plan"));
    await stageController.selectGlobalNextPlan();
    await stageController.selectGlobalNextPlan();
    assert.equal(holds().length, 1, "one reason, said once");
    reason = "PCO API error 503: Service Unavailable";
    await stageController.selectGlobalNextPlan();
    await stageController.selectGlobalNextPlan();
    assert.equal(holds().length, 2, `a new reason is a new decision: ${holds().join(" | ")}`);
    assert.match(holds()[0] ?? "", /429/);
    assert.match(holds()[1] ?? "", /503/);
  });

  it("keeps the followed plan when its own live reading went stale while its service is near now", async (t) => {
    captureConsole(t, "log", "warn", "error");
    // The followed type failing is exactly when its live read fails too.
    ctl.lastLive = liveReading("item");
    ctl.liveStale = true;
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    pco.getLive = async () => liveReading("item");
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-held", "a stale reading of a followed plan in a live item let another live plan displace it");
  });

  it("does not count a stale live reading from a service days ago", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.lastLive = liveReading("item", new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString());
    ctl.liveStale = true;
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    pco.getLive = async () => liveReading("item");
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-wed", "a two-day-old live reading kept the followed plan from a service live now");
  });
});

describe("a followed plan that is already over", () => {
  const ENDED = () => new Date(Date.now() - 3 * 60 * 60_000).toISOString();

  it("is not held while its type cannot be read", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.getServiceEnd = async (_a: string, _s: string, _t: string, planId: string) => (planId === "p-held" ? ENDED() : null);
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-wed", "a plan that ended three hours ago was held over the next one");
  });

  it("is not kept by a failed type when its own type says it is over", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listServiceTypes = async () => [
      { id: "1", name: "Sunday" },
      { id: "2", name: "Wednesday" },
      { id: "3", name: "Youth" },
    ];
    pco.getServiceEnd = async () => ENDED();
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "3") throw new Error("Planning Center returned 503");
      if (typeId === "1") return [{ id: "p-held", title: "Held plan", seriesTitle: null, sortDate: "2026-11-16T00:00:00Z", dates: "Nov 16" }];
      return [];
    };
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, null, "an ended plan was kept because an unrelated type failed");
  });

  it("rolls over to the next plan while its type cannot be read", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.getServiceEnd = async (_a: string, _s: string, _t: string, planId: string) => (planId === "p-held" ? ENDED() : null);
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-wed", "the rollover held the plan that had ended");
  });

  it("a rollover that moves nothing is tried again, after a backoff, not on every tick", async (t) => {
    captureConsole(t, "log", "warn", "error");
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    pco.getServiceEnd = async (_a: string, _s: string, _t: string, planId: string) => (planId === "p-held" ? new Date(now - 3 * 60 * 60_000).toISOString() : null);
    let typeReads = 0;
    let down = true;
    pco.listServiceTypes = async () => {
      typeReads++;
      if (down) throw new Error("Planning Center returned 503");
      return [{ id: "1", name: "Sunday" }, { id: "2", name: "Wednesday" }];
    };
    pco.listUpcomingPlans = async () => [WED];

    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-held");
    assert.equal(typeReads, 1);
    await stageController.maybeAutoAdvance();
    assert.equal(typeReads, 1, "a rollover that failed was tried again on the very next tick");

    now += 61_000;
    await stageController.maybeAutoAdvance();
    assert.equal(typeReads, 2, "a rollover that moved nothing was spent, and never tried again");

    now += 61_000;
    await stageController.maybeAutoAdvance();
    assert.equal(typeReads, 2, "the second retry did not back off further");

    down = false;
    now += 2 * 61_000;
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-wed", "the retry did not roll over once Planning Center answered");
  });
});

describe("a rollover that cannot move", () => {
  /** A rollover from an ended plan while every service type fails, with the
   *  clock under the test's hand. Returns the clock and how often the types were asked. */
  function failingRollover(t: { mock: { method: (o: object, n: string, f: () => number) => unknown } }) {
    const clock = { now: Date.now(), typeReads: 0, down: true };
    t.mock.method(Date, "now", () => clock.now);
    pco.getServiceEnd = async (_a: string, _s: string, _t: string, planId: string) =>
      planId === "p-held" ? new Date(clock.now - 3 * 60 * 60_000).toISOString() : null;
    pco.listServiceTypes = async () => {
      clock.typeReads++;
      if (clock.down) throw new Error("Planning Center returned 503");
      return [{ id: "1", name: "Sunday" }, { id: "2", name: "Wednesday" }];
    };
    pco.listUpcomingPlans = async () => [WED];
    return clock;
  }

  it("waits no more than fifteen minutes between tries, however long it fails", async (t) => {
    captureConsole(t, "log", "warn", "error");
    const clock = failingRollover(t);
    await stageController.maybeAutoAdvance();
    // Waits of 60, 120, 240 and 480 s; the fifth would be 960 s uncapped.
    for (const wait of [60, 120, 240, 480]) {
      clock.now += wait * 1000 + 1000;
      await stageController.maybeAutoAdvance();
    }
    assert.equal(clock.typeReads, 5);
    clock.now += 15 * 60_000 + 1000;
    await stageController.maybeAutoAdvance();
    assert.equal(clock.typeReads, 6, "the wait between tries grew past fifteen minutes");
  });

  it("tries again at once when Planning Center's live state is known again", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const clock = failingRollover(t);
    await stageController.maybeAutoAdvance();
    for (const wait of [60, 120, 240]) {
      clock.now += wait * 1000 + 1000;
      await stageController.maybeAutoAdvance();
    }
    assert.equal(clock.typeReads, 4);
    // Planning Center answers the live poller again.
    ctl.liveStale = true;
    pco.getLive = async () => liveReading("none");
    await stageController.fetchLive();
    assert.ok(lines.some((l) => l.includes("[pco] live state known again")));
    clock.down = false;
    clock.now += 1000;
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-wed", "the rollover waited out its backoff after Planning Center answered again");
  });
});

// While Planning Center reports a service live, nothing time-based may stop it
// (CLAUDE.md). The rollover and the scan both judged "over" by the planned end
// plus an hour, so a service running long was switched away from mid-service.
describe("a service running past its planned end", () => {
  const LONG_END = () => new Date(Date.now() - 90 * 60_000).toISOString();
  const STARTED = () => new Date(Date.now() - 3 * 60 * 60_000).toISOString();
  const HELD = { id: "p-held", title: "Held plan", seriesTitle: null, sortDate: "2026-11-16T00:00:00Z", dates: "Nov 16" };

  /** This test's planned end, one per test as Planning Center gives one. */
  let end = "";

  beforeEach(() => {
    // Read fresh from the clock on every call, the end differed by a millisecond
    // between two ticks under load, which is a changed hold and a second broadcast.
    end = LONG_END();
    pco.getServiceEnd = async (_a: string, _s: string, _t: string, planId: string) => (planId === "p-held" ? end : null);
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => (typeId === "1" ? [HELD] : [WED]);
  });

  it("is not rolled over from while Planning Center reports it live, and is once it ends", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.lastLive = liveReading("item", STARTED());
    let typeReads = 0;
    pco.listServiceTypes = async () => {
      typeReads++;
      return [{ id: "1", name: "Sunday" }, { id: "2", name: "Wednesday" }];
    };
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-held", "a service still live ninety minutes past its planned end was rolled over from");
    assert.equal(typeReads, 0, "a rollover was attempted from a service Planning Center reports live");
    ctl.lastLive = liveReading("none", STARTED());
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-wed", "the service ended and the rollover never came");
  });

  it("is rolled over from once parked past its SERVICE END, though still in an item", async (t) => {
    captureConsole(t, "log", "warn", "error");
    // The normal end of a service: the operator parks on the trailing buffer
    // item below SERVICE END and Planning Center Live stays in it.
    ctl.lastLive = { ...liveReading("item", STARTED()), serviceEnded: true };
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-wed", "a service parked past its SERVICE END kept the screens on it");
  });

  it("says once, not every tick, that the rollover waits on a live service", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    ctl.lastLive = { ...liveReading("item", STARTED()), currentItemTitle: "Benediction" };
    await stageController.maybeAutoAdvance();
    await stageController.maybeAutoAdvance();
    await stageController.maybeAutoAdvance();
    const said = lines.filter((l) => l.includes("[stage-controller] auto rollover waits: plan p-held ended"));
    assert.equal(said.length, 1, `the wait was said ${said.length} times over three ticks: ${JSON.stringify(said)}`);
    assert.match(said[0]!, /ended 90 min ago, Planning Center still reports it live \(item Benediction\)/);
  });

  // Home's Needs attention says so, rather than a time limit (CLAUDE.md, "Time").
  it("is put on the state while held, once (one broadcast over several ticks), and taken off when it ends", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.lastLive = liveReading("item", STARTED());
    ctl.state = { ...ctl.state, rolloverHeld: null };
    await stageController.maybeAutoAdvance();
    await stageController.maybeAutoAdvance();
    const held = ctl.state.rolloverHeld as { planId: string; planTitle: string; planDates: string; endsAt: string } | null;
    assert.ok(held, "a plan held past its planned end because Planning Center reports it live was not put on the state");
    assert.equal(held.planId, "p-held");
    assert.equal(held.planTitle, "Held plan");
    assert.equal(held.planDates, "Nov 16");
    assert.equal(held.endsAt, end, "endsAt is not the planned end");
    assert.equal(broadcasts, 1, "every tick broadcast the same hold");
    ctl.lastLive = liveReading("none", STARTED());
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-wed");
    assert.equal(ctl.state.rolloverHeld, null, "the hold stayed on the state after the service ended");
  });

  it("is never put on the state in manual mode, nor before the planned end and its grace", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.lastLive = liveReading("item", STARTED());
    ctl.state = { ...ctl.state, rolloverHeld: null, planMode: "manual" };
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.rolloverHeld, null, "manual mode never rolls over, so there is no hold to say");
    ctl.state = { ...ctl.state, planMode: "auto" };
    pco.getServiceEnd = async () => new Date(Date.now() - 10 * 60_000).toISOString();
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.rolloverHeld, null, "said before the grace was up");
  });

  it("stays said while the planned end cannot be read", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.lastLive = liveReading("item", STARTED());
    ctl.state = { ...ctl.state, rolloverHeld: null };
    await stageController.maybeAutoAdvance();
    assert.ok(ctl.state.rolloverHeld);
    pco.getServiceEnd = async () => {
      throw new Error("Planning Center returned 503");
    };
    await stageController.maybeAutoAdvance();
    assert.ok(ctl.state.rolloverHeld, "one failed read of the plan times took the hold off Home");
  });

  it("is taken off the state when the plan changes, even to one whose end cannot be read", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.lastLive = liveReading("item", STARTED());
    ctl.state = { ...ctl.state, rolloverHeld: null };
    await stageController.maybeAutoAdvance();
    assert.ok(ctl.state.rolloverHeld);
    // Another plan, with no ends_at: getServiceEnd answers null for it.
    ctl.state = { ...ctl.state, planId: "p-other", planTitle: "Other" };
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.rolloverHeld, null, "the hold of a plan no longer followed stayed on the state");
  });

  // The end is read over the network, and the followed plan can change while it
  // is: an operator picks another plan, or the scan moves on. What it says is
  // about the plan it was asked for, not the one followed when it answers.
  describe("when the followed plan changes while its end is read", () => {
    /** Starts a tick on p-held, switches to p-new while the end read is out, then
     *  answers it: p-held ended ninety minutes ago. */
    async function switchMidRead(): Promise<void> {
      let answer!: (iso: string) => void;
      let first = true;
      pco.getServiceEnd = async (_a: string, _s: string, _t: string, planId: string) => {
        if (!first) return planId === "p-held" ? LONG_END() : null;
        first = false;
        return new Promise<string>((resolve) => (answer = resolve));
      };
      const tick = stageController.maybeAutoAdvance();
      await new Promise((resolve) => setImmediate(resolve));
      ctl.state = { ...ctl.state, planId: "p-new", planTitle: "New plan", planDates: "Nov 23" };
      answer(LONG_END());
      await tick;
    }

    it("puts no hold on the state for the plan it left", async (t) => {
      captureConsole(t, "log", "warn", "error");
      ctl.lastLive = liveReading("item", STARTED());
      ctl.state = { ...ctl.state, rolloverHeld: null };
      await switchMidRead();
      assert.equal(ctl.state.rolloverHeld, null, `a hold was recorded for the abandoned plan: ${JSON.stringify(ctl.state.rolloverHeld)}`);
    });

    /** A rollover from p-held, which ended and is not live, with the scan's read of
     *  the service types held while `meanwhile` runs. */
    async function rolloverWhile(meanwhile: () => void): Promise<void> {
      let release: (() => void) | null = null;
      const types = [{ id: "1", name: "Sunday" }, { id: "2", name: "Wednesday" }];
      pco.listServiceTypes = () => new Promise((resolve) => (release = () => resolve(types)));
      ctl.lastLive = liveReading("none", STARTED());
      const tick = stageController.maybeAutoAdvance();
      for (let i = 0; i < 50 && !release; i++) await new Promise((resolve) => setImmediate(resolve));
      assert.ok(release, "the rollover never read the service types, so this proves nothing");
      meanwhile();
      (release as () => void)();
      await tick;
      pco.listServiceTypes = async () => types;
    }

    it("leaves a plan the operator picks while the scan reads Planning Center", async (t) => {
      captureConsole(t, "log", "warn", "error");
      await rolloverWhile(() => {
        ctl.state = { ...ctl.state, planId: "p-new", planTitle: "New plan", planDates: "Nov 23" };
      });
      assert.equal(ctl.state.planId, "p-new", "the rollover overwrote the plan the operator picked while it read");
    });

    it("applies nothing once auto mode is turned off during the scan, and rolls over when it is back on", async (t) => {
      captureConsole(t, "log", "warn", "error");
      await rolloverWhile(() => {
        ctl.state = { ...ctl.state, planMode: "manual" };
      });
      assert.equal(ctl.state.planId, "p-held", "the rollover moved the plan after auto mode was turned off");
      ctl.state = { ...ctl.state, planMode: "auto" };
      await stageController.maybeAutoAdvance();
      assert.equal(ctl.state.planId, "p-wed", "back in auto mode, the ended plan was never rolled over from");
    });

    it("does not roll over from the plan just chosen", async (t) => {
      captureConsole(t, "log", "warn", "error");
      ctl.lastLive = liveReading("none", STARTED());
      await switchMidRead();
      assert.equal(ctl.state.planId, "p-new", "the end of the plan left behind rolled the screens off the one just chosen");
      assert.equal(ctl.autoAdvancedFromPlanId, null, "a rollover was spent on the plan left behind");
    });
  });

  it("is not rolled over from on a stale live reading still near now", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.lastLive = liveReading("item", STARTED());
    ctl.liveStale = true;
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-held", "a stale reading of a live service let the clock roll it over");
  });

  it("is not passed over by a refresh while it is live", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.lastLive = liveReading("item", STARTED());
    await stageController.refresh(false);
    assert.equal(ctl.state.planId, "p-held", "the refresh skipped a live service as ended and followed the next plan");
  });

  it("is held, not treated as over, while its type cannot be read", async (t) => {
    captureConsole(t, "log", "warn", "error");
    ctl.lastLive = liveReading("item", STARTED());
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    await stageController.selectGlobalNextPlan();
    assert.equal(ctl.state.planId, "p-held", "a live service was treated as over because its planned end had passed");
  });
});

describe("an explicit refresh during a hold", () => {
  it("says the plan is held, rather than reporting a refresh that read nothing", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    await assert.rejects(
      stageController.refresh(true),
      /holding the followed plan: Sunday could not be read — Planning Center returned 503/,
    );
    assert.equal(ctl.state.planId, "p-held");
  });

  it("while the unattended refresh tick holds quietly", async (t) => {
    captureConsole(t, "log", "warn", "error");
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => {
      if (typeId === "1") throw new Error("Planning Center returned 503");
      return [WED];
    };
    await stageController.refresh(false);
    assert.equal(ctl.state.planId, "p-held");
  });
});

// "Ended more than the grace ago" was written three times: the rollover counted
// exactly end + grace as over, the scan it then runs and followedPlanOver did
// not. At that millisecond the rollover fired, the scan picked the same plan
// back, and the rollover logged that it could not move and armed a retry.
describe("the rollover grace boundary", () => {
  const HELD = { id: "p-held", title: "Held plan", seriesTitle: null, sortDate: "2026-11-16T00:00:00Z", dates: "Nov 16" };
  const END = Date.parse("2026-11-16T12:00:00Z");
  const GRACE = 60 * 60 * 1000;

  beforeEach(() => {
    pco.getServiceEnd = async (_a: string, _s: string, _t: string, planId: string) => (planId === "p-held" ? new Date(END).toISOString() : null);
    pco.listUpcomingPlans = async (_a: string, _s: string, typeId: string) => (typeId === "1" ? [HELD] : [WED]);
  });

  it("is one answer: at exactly the end plus the grace, nothing rolls over", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    t.mock.method(Date, "now", () => END + GRACE);
    let typeReads = 0;
    pco.listServiceTypes = async () => {
      typeReads++;
      return [{ id: "1", name: "Sunday" }, { id: "2", name: "Wednesday" }];
    };
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-held");
    assert.equal(typeReads, 0, "the rollover fired at the boundary its own scan does not count as over");
    assert.equal(ctl.rolloverRetry, null, "a rollover that could not move armed a retry at the boundary");
    assert.ok(!lines.some((l) => l.includes("still on plan")), "the rollover said it could not move, at the boundary");
  });

  it("rolls over a millisecond later", async (t) => {
    captureConsole(t, "log", "warn", "error");
    t.mock.method(Date, "now", () => END + GRACE + 1);
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-wed", "a plan over by more than the grace was not rolled over from");
  });

  it("says once, not every tick, that a plan's end cannot be read, and when it can again", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    t.mock.method(Date, "now", () => END + GRACE - 1);
    const answers = pco.getServiceEnd as (...a: string[]) => Promise<string | null>;
    pco.getServiceEnd = async () => {
      throw new Error("Planning Center returned 503");
    };
    await stageController.maybeAutoAdvance();
    await stageController.maybeAutoAdvance();
    assert.equal(ctl.state.planId, "p-held", "a plan whose end could not be read was rolled over from");
    const said = lines.filter((l) => l.includes("[plans] could not read when a plan's service ends"));
    assert.equal(said.length, 1, `said ${said.length} times over two ticks: ${JSON.stringify(said)}`);
    assert.match(said[0]!, /Planning Center returned 503/);
    pco.getServiceEnd = answers;
    await stageController.maybeAutoAdvance();
    assert.ok(lines.some((l) => l.includes("[plans] plan service ends can be read again")), "the recovery was never said");
  });
});
