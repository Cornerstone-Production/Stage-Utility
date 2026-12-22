// "Is a service under way?" — asked by everything that restarts this server, a
// Mac helper, or reloads the public ServiceCue page. Driven through the real
// singletons and the real wiring, so each consumer is held to the one answer:
//
//   the update lock       GET /api/update/lock (Update now, Restart, Switch track)
//   the auto-update       stageController.shouldAutoApply
//   the page deploy       deployerDeps.serviceActivity, what servicecue-deployer.ts reads
//   the machine updates   GET /api/machine-updates/check, for a Mac helper
//
// The bug this pins: Planning Center reports "preservice" whenever a plan has a
// service time and no item is live, days ahead. The auto-update, the page deploy
// and the machine updates counted that as live, so all three were held all week
// while the update lock (which never did) said nothing was live.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { scanSource, sourceFiles } from "./fixtures/ast-scan.js";
import ts from "typescript";
import type { PcoLiveDTO } from "../types/live.js";

tempDataDir("stage-service-activity-", { home: true });

const { RECENTLY_RECORDING, restartLock, serviceActivity, serviceActivityOf } = await import("./service-activity.js");
const { SERVICE_GAP_MS } = await import("./service-recorder.js");
const { updater } = await import("./updater.js");
const { STATE_UNKNOWN, UNKNOWN_HOLD_MS } = await import("./stage-controller.js");
const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
// As integrationManager.init() does at boot: Planning Center's credentials are loaded (none here).
pcoHttp.configure(null, null);
const { splRecorder } = await import("./spl-recorder.js");
const { attendanceRecorder } = await import("./attendance-recorder.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { serviceWindow } = await import("./service-window.js");
const { zonedParts } = await import("./app-timezone.js");
const { deployerDeps } = await import("./servicecue-publisher-instance.js");
const { systemRoutes } = await import("./routes/system-routes.js");
const { kioskDeviceRoutes } = await import("./routes/kiosk-device-routes.js");
const { callRoute } = await import("./routes/route-harness.js");
const { pkgVersion } = await import("./updater.js");
const { captureConsole } = await import("./fixtures/capture-console.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");

type Ctl = { lastLive: unknown; liveStale: boolean; state: Record<string, unknown> };
const ctl = stageController as unknown as Ctl;
const recorders = [splRecorder, attendanceRecorder, serviceTimelineRecorder] as unknown as { current: unknown; lastLiveAt: number }[];

const NOW = new Date();
const DAY = 24 * 60 * 60_000;
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

/** Sunday's service, two days out: what Planning Center reported on a Friday. */
const COUNTDOWN_DAYS_AHEAD = {
  mode: "preservice", currentItemId: null, label: "Service starts", lengthSec: null, liveStartAt: null,
  targetAt: at(2 * DAY), serverNow: NOW.toISOString(), currentItemTitle: null, nextItemTitle: null,
  serviceTimeId: "st-1", serviceTimeStartsAt: at(2 * DAY),
};
/** The same countdown, minutes from the start. Still not a service under way: nothing is on air yet. */
const COUNTDOWN_MINUTES_AHEAD = { ...COUNTDOWN_DAYS_AHEAD, targetAt: at(10 * 60_000), serviceTimeStartsAt: at(10 * 60_000) };
const IN_AN_ITEM = {
  ...COUNTDOWN_DAYS_AHEAD, mode: "item", currentItemId: "item-1", label: "Welcome", liveStartAt: at(-60_000),
  targetAt: null, serviceTimeStartsAt: at(-10 * 60_000),
};
const OPEN_RECORD = { endedAt: null };
const CLOSED_RECORD = { endedAt: at(-60_000) };

let saved: { lastLive: unknown; liveStale: boolean; state: Record<string, unknown>; account: [string | null, string | null]; current: unknown[]; ticks: number[] };

beforeEach(() => {
  saved = { lastLive: ctl.lastLive, liveStale: ctl.liveStale, state: ctl.state, account: [null, null], current: recorders.map((r) => r.current), ticks: recorders.map((r) => r.lastLiveAt) };
  // No Planning Center credentials: the service times count as known, so only "under way" can hold anything.
  saved.account = setPcoAccount(pcoHttp, null, null);
  ctl.state = {
    ...ctl.state,
    autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(NOW.getTime()).hour },
    autoUpdateMachines: true,
  };
  serviceWindow.setWindows([]);
  for (const r of recorders) {
    r.current = null;
    // No recorder has ticked: a recent tick is a hold of its own (RECENTLY_RECORDING), set by the tests that mean it.
    r.lastLiveAt = 0;
  }
});

afterEach(() => {
  ctl.lastLive = saved.lastLive;
  ctl.liveStale = saved.liveStale;
  ctl.state = saved.state;
  setPcoAccount(pcoHttp, ...saved.account);
  recorders.forEach((r, i) => {
    r.current = saved.current[i];
    r.lastLiveAt = saved.ticks[i];
  });
  serviceWindow.setWindows([]);
});

/** The machine updates log each decision; that line is theirs to test, not this file's. */
const quiet = (t: TestContext) => captureConsole(t, "log");

/** What each consumer makes of the server as it stands. */
async function consumers(): Promise<Record<string, boolean>> {
  const lock = await callRoute(systemRoutes, "/api/update/lock");
  assert.equal(lock.status, 200);
  const machine = await callRoute(kioskDeviceRoutes, `/api/machine-updates/check?machine=mac-1&platform=macos&have=0.0.1`);
  assert.equal(machine.status, 200, machine.body);
  const auto = stageController.shouldAutoApply(1, NOW);
  return {
    "update lock": (lock.json as { active: boolean }).active,
    "auto-update": !auto.apply && auto.why === "live",
    "page deploy": deployerDeps.serviceActivity().active,
    // Held for a service, not merely for service times not known yet (that is its own answer).
    "machine update": /when the service is no longer live/.test((machine.json as { reason: string }).reason),
  };
}

/** Every consumer says `expected`, naming any that does not. */
async function allSay(expected: boolean, what: string): Promise<void> {
  const said = await consumers();
  const wrong = Object.entries(said).filter(([, v]) => v !== expected).map(([k]) => k);
  assert.deepEqual(wrong, [], `${what}: ${wrong.join(", ")} said ${expected ? "nothing is under way" : "a service is under way"} (${JSON.stringify(said)})`);
}

describe("whether a service is under way, as every restart and deploy asks it", () => {
  it("is not, for a preservice countdown two days ahead", async (t) => {
    quiet(t);
    ctl.lastLive = COUNTDOWN_DAYS_AHEAD;
    assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
    await allSay(false, "a countdown two days ahead");
  });

  it("minutes before the start, the auto-update still waits: inside the service window, not because a service is under way", async (t) => {
    quiet(t);
    ctl.lastLive = COUNTDOWN_MINUTES_AHEAD;
    // Nothing is on air yet: the update lock, and so Update now, has nothing to name.
    assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
    // The window the plan's times open around the service: the scheduled auto-update waits it out.
    serviceWindow.setWindows([{ open: NOW.getTime() - 60 * 60_000, close: NOW.getTime() + 3 * 60 * 60_000 }]);
    assert.deepEqual(stageController.shouldAutoApply(1, NOW), { apply: false, why: "window" }, "the auto-update would restart the server minutes before a service");
    // Outside every window, the scheduled hour applies.
    serviceWindow.setWindows([{ open: NOW.getTime() + 2 * DAY, close: NOW.getTime() + 2 * DAY + 3 * 60 * 60_000 }]);
    assert.deepEqual(stageController.shouldAutoApply(1, NOW), { apply: true });
  });

  it("is not, with nothing live and no record open", async (t) => {
    quiet(t);
    ctl.lastLive = { ...COUNTDOWN_DAYS_AHEAD, mode: "none", targetAt: null };
    await allSay(false, "nothing live");
    ctl.lastLive = null;
    await allSay(false, "no reading yet");
  });

  it("is not, for a record left open when the plan was unfollowed or Planning Center's credentials cleared: nothing will tick it closed", async (t) => {
    quiet(t);
    // With no plan followed, or no credentials, the controller holds no reading, and the reading it has counts as current.
    ctl.lastLive = null;
    for (const r of recorders) r.current = OPEN_RECORD;
    assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
    await allSay(false, "a record open with no reading to close it");
  });

  it("is, while Planning Center is in an item", async (t) => {
    quiet(t);
    ctl.lastLive = IN_AN_ITEM;
    assert.deepEqual(serviceActivity(), { active: true, reasons: ["A PCO service is live"] });
    await allSay(true, "an item live");
  });

  it("is, while a recorder holds a record open after Planning Center has left its item", async (t) => {
    quiet(t);
    ctl.lastLive = COUNTDOWN_DAYS_AHEAD;
    for (const [i, reason] of ["SPL is recording", "Attendance is recording", "Service history is recording"].entries()) {
      recorders[i].current = OPEN_RECORD;
      assert.deepEqual(serviceActivity(), { active: true, reasons: [reason] });
      await allSay(true, reason);
      recorders[i].current = CLOSED_RECORD;
      await allSay(false, `${reason}, closed`);
    }
  });

  it("is not, while Planning Center is parked on an item past SERVICE END: the recorders and the rollover call that over too", async (t) => {
    quiet(t);
    ctl.lastLive = { ...IN_AN_ITEM, label: "Stream Buffer", serviceEnded: true };
    assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
    await allSay(false, "parked past SERVICE END");
  });

  describe("through a Planning Center outage that began mid-service", () => {
    /** Planning Center set up and a plan followed, its last reading kept while reads fail. */
    const outage = (live: unknown) => {
      setPcoAccount(pcoHttp, "app", "secret");
      ctl.state = { ...ctl.state, serviceTypeId: "1", planId: "p1" };
      ctl.lastLive = live;
      ctl.liveStale = true;
    };

    it("holds while the kept reading's service is near now: a failing read is not evidence the service stopped", async (t) => {
      quiet(t);
      outage(IN_AN_ITEM);
      assert.deepEqual(serviceActivity(), { active: true, reasons: ["A PCO service is live"] });
      await allSay(true, "an outage an hour into a service");
    });

    it("does not hold once that service is hours past: nor does a record no tick can close", async (t) => {
      quiet(t);
      const started = at(-14 * 60 * 60_000);
      outage({ ...IN_AN_ITEM, serviceTimeStartsAt: started, liveStartAt: started });
      for (const r of recorders) r.current = OPEN_RECORD;
      assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
      // Not a service under way. But while the reads fail the state is not known, and a
      // restart holds for that alone: the update lock and the auto-update say so, and the
      // deploy and the machine updates decline it by their own unknown answer.
      assert.deepEqual(restartLock(), { active: true, reasons: [STATE_UNKNOWN] });
      assert.deepEqual(await consumers(), { "update lock": true, "auto-update": true, "page deploy": false, "machine update": false });
    });
  });

  it("names every reason, in order", () => {
    assert.deepEqual(
      serviceActivityOf({ live: IN_AN_ITEM as never, stale: false, nowMs: NOW.getTime(), spl: OPEN_RECORD, attendance: OPEN_RECORD, timeline: OPEN_RECORD, ticks: { spl: 0, attendance: 0, timeline: 0 } }).reasons,
      ["A PCO service is live", "SPL is recording", "Attendance is recording", "Service history is recording"],
    );
  });

  it("is what the machine update reads, not merely the switch: a machine behind this server updates when nothing is under way", async (t) => {
    quiet(t);
    ctl.lastLive = COUNTDOWN_DAYS_AHEAD;
    const r = await callRoute(kioskDeviceRoutes, `/api/machine-updates/check?machine=mac-2&platform=macos&have=0.0.1`);
    assert.deepEqual(r.json, { version: pkgVersion(), update: true, reason: "Helper 0.0.1. Updating to " + pkgVersion() });
  });
});

// A plan switch drops the reading of the plan left: it is not the new plan's live
// state, so nothing shows, records or publishes it. The recorders' records of that
// plan stay open until a read of the new plan closes them. While the reads fail,
// nothing closes them, and past the unknown hold the update guard must still see the
// reading they belong to, or an update or restart cuts the recording.
describe("a plan switch while Planning Center's reads fail, a record of the plan left still open", () => {
  const MIN = 60_000;
  const svc = pcoServicesApi as unknown as Record<string, unknown>;
  const liveSvc = pcoLive as unknown as Record<string, unknown>;
  const planDto = (id: string) => ({ id, title: `Plan ${id}`, seriesTitle: null, sortDate: "2099-11-01T15:00:00Z", dates: "November 1, 2099" });
  /** Planning Center has left its item; the record of the service is still open, its last samples not saved. */
  const AFTER_THE_ITEM = { ...IN_AN_ITEM, mode: "none", currentItemId: null, label: null, liveStartAt: null };

  /** Followed plan-a, read it, switch to plan-b, every read of it failing, the clock past the unknown hold. */
  async function switchedAndFailing(t: TestContext, left: unknown = AFTER_THE_ITEM): Promise<number> {
    captureConsole(t, "log", "warn", "error");
    const real = { ...svc, getLive: liveSvc.getLive };
    // The good read below moves the hold's clock; the lapse line is said once per hold, so it goes back.
    const { lastKnownAt } = ctl as unknown as { lastKnownAt: number };
    t.after(() => {
      Object.assign(svc, real);
      liveSvc.getLive = real.getLive;
      Object.assign(ctl, { leftLive: null, lastLiveFor: null, lastKnownAt });
    });
    svc.listUpcomingPlans = async () => [planDto("plan-a"), planDto("plan-b")];
    svc.listRecentPlans = async () => [];
    svc.listTeamMembers = async () => [];
    svc.listPersonPrepTags = async () => [];
    setPcoAccount(pcoHttp, "app", "secret");
    t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
    ctl.state = { ...ctl.state, serviceTypeId: "1", planId: "plan-a", planMode: "manual" };
    liveSvc.getLive = async () => left;
    await stageController.fetchLive();
    await stageController.setPlan("plan-b");
    assert.equal(stageController.getLastLive(), null, "the switch kept the reading of the plan left, for the displays and the page");
    liveSvc.getLive = async () => {
      throw new Error("Planning Center is down");
    };
    await assert.rejects(stageController.fetchLive());
    const now = stageController.unknownHoldEndsAt() + MIN;
    t.mock.timers.setTime(now);
    ctl.state = { ...ctl.state, autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(now).hour } };
    return now;
  }

  /** Each update and restart, as it would go now. */
  async function held(now: number): Promise<Record<string, boolean>> {
    const lock = (await callRoute(systemRoutes, "/api/update/lock")).json as { active: boolean };
    const restart = (await callRoute(systemRoutes, "/api/update/may-restart")).json as { mayRestart: boolean };
    const auto = stageController.shouldAutoApply(1, new Date(now));
    return {
      "update lock (Update now, Restart)": lock.active,
      "update script restart": !restart.mayRestart,
      "auto-update": !auto.apply,
      "page deploy": deployerDeps.serviceActivity().active,
    };
  }

  it("holds every update and restart while the record is open", async (t) => {
    const now = await switchedAndFailing(t);
    for (const r of recorders) r.current = OPEN_RECORD;
    assert.deepEqual(serviceActivity(), { active: true, reasons: ["SPL is recording", "Attendance is recording", "Service history is recording"] });
    assert.deepEqual(await held(now), {
      "update lock (Update now, Restart)": true,
      "update script restart": true,
      "auto-update": true,
      "page deploy": true,
    });
    const apply = await callRoute(systemRoutes, "/api/update/apply", { method: "POST", body: {} });
    assert.equal(apply.status, 409, "Update now went ahead with a recording open");
  });

  it("holds none of them for that reason once the record has closed", async (t) => {
    const now = await switchedAndFailing(t);
    for (const r of recorders) r.current = CLOSED_RECORD;
    assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
    assert.deepEqual(await held(now), {
      "update lock (Update now, Restart)": false,
      "update script restart": false,
      "auto-update": false,
      "page deploy": false,
    });
  });

  /** What the controller keeps of the plan left, read off its private field. */
  const kept = () => (ctl as unknown as { leftLive: Record<string, unknown> | null }).leftLive;

  it("keeps only whether the plan left's service was running and when it started: no title, label, item or plan", async (t) => {
    await switchedAndFailing(t, IN_AN_ITEM);
    assert.deepEqual(Object.keys(kept() ?? {}).sort(), ["anchorMs", "leftPlan", "running"]);
    assert.doesNotMatch(JSON.stringify(kept()), /Welcome|item-1|plan-a|st-1/);
    // @ts-expect-error what is kept of the plan left is not a live reading: nothing that shows, records or publishes one takes it
    const asReading: PcoLiveDTO = stageController.getLeftPlanService()!;
    assert.ok(asReading);
  });

  it("within 12 hours of its start, the plan left still in an item says a service is live", async (t) => {
    await switchedAndFailing(t, IN_AN_ITEM);
    assert.deepEqual(serviceActivity(), { active: true, reasons: ["A PCO service is live"] });
  });

  it("switching back to the plan left, reads still failing, still holds", async (t) => {
    await switchedAndFailing(t);
    for (const r of recorders) r.current = OPEN_RECORD;
    await stageController.setPlan("plan-a");
    assert.equal(stageController.getLastLive(), null);
    assert.equal(serviceActivity().active, true, "switching back let go of the open records");
  });

  // IN_AN_ITEM's service started ten minutes before NOW.
  for (const [what, afterStartMin, holds] of [
    ["11h59 after the service started, holds", 11 * 60 + 59, true],
    ["13 hours after the service started, does not", 13 * 60, false],
  ] as const) {
    it(`${what}: the 12-hour bound of any kept reading`, async (t) => {
      await switchedAndFailing(t);
      for (const r of recorders) r.current = OPEN_RECORD;
      t.mock.timers.setTime(NOW.getTime() - 10 * MIN + afterStartMin * MIN);
      assert.equal(serviceActivity().active, holds);
    });
  }

  for (const [what, then] of [
    ["Planning Center's credentials cleared", () => setPcoAccount(pcoHttp, null, null)],
    ["the plan unfollowed", () => (ctl.state = { ...ctl.state, planId: null })],
  ] as const) {
    it(`${what} after the switch, then a poll: what was kept goes, and the open record holds nothing`, async (t) => {
      await switchedAndFailing(t);
      for (const r of recorders) r.current = OPEN_RECORD;
      then();
      await stageController.fetchLive();
      assert.equal(kept(), null, "kept with nothing left to close the record");
      assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
    });
  }

  it("a good read of the plan switched to lets what was kept go", async (t) => {
    // The plan left was in an item: kept, that alone would name a service live.
    await switchedAndFailing(t, IN_AN_ITEM);
    for (const r of recorders) r.current = OPEN_RECORD;
    liveSvc.getLive = async () => ({ ...AFTER_THE_ITEM, serviceTimeStartsAt: at(DAY) });
    await stageController.fetchLive();
    assert.equal(kept(), null);
    // The new plan's reading is current: its open records count until a tick closes them, and nothing of the plan left does.
    assert.deepEqual(serviceActivity(), { active: true, reasons: ["SPL is recording", "Attendance is recording", "Service history is recording"] });
    for (const r of recorders) r.current = null;
    assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
  });

  // Today's behaviour, the same as main's for a stale reading with no time: with no
  // start to bound it by, the kept value fails open (isServiceNearNow), and holds
  // until something clears it.
  describe("a plan left with no start time (today's behaviour, as main's stale reading with no time)", () => {
    const NO_TIME = { ...AFTER_THE_ITEM, serviceTimeStartsAt: null, liveStartAt: null };
    for (const [what, clear] of [
      ["a good read of the plan switched to", () => (liveSvc.getLive = async () => ({ ...AFTER_THE_ITEM, serviceTimeStartsAt: at(DAY) }))],
      ["Planning Center switched off", () => setPcoAccount(pcoHttp, null, null)],
      ["no plan followed", () => (ctl.state = { ...ctl.state, planId: null })],
    ] as const) {
      it(`holds days later, until ${what} and a poll`, async (t) => {
        await switchedAndFailing(t, NO_TIME);
        assert.deepEqual(kept(), { leftPlan: true, running: false, anchorMs: null });
        for (const r of recorders) r.current = OPEN_RECORD;
        t.mock.timers.setTime(NOW.getTime() + 3 * DAY);
        assert.equal(serviceActivity().active, true, "a kept value with no start time stopped holding");
        for (const r of recorders) r.current = null;
        clear();
        await stageController.fetchLive();
        assert.equal(kept(), null);
        for (const r of recorders) r.current = OPEN_RECORD;
        assert.equal(serviceActivity().reasons.includes("A PCO service is live"), false);
        if (what !== "a good read of the plan switched to") assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
      });
    }
  });

  // What is kept is for the update guard only. Every call of the accessor in the
  // server's source, parsed rather than grepped (a comment naming it is no call),
  // one entry per line. Tests are not walked.
  // Any reference to the member, not only a call: `x.getLeftPlanService` (a call, or
  // `.bind` taking it), `x["getLeftPlanService"]`, and `{ getLeftPlanService } = x`.
  const NAME = "getLeftPlanService";
  const references = (n: ts.Node): boolean =>
    (ts.isPropertyAccessExpression(n) && n.name.text === NAME) ||
    (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === NAME) ||
    (ts.isBindingElement(n) && (n.propertyName ?? n.name).getText() === NAME);
  it("is read by service-activity.ts alone", () => {
    const callers = sourceFiles("main")
      .flatMap((f) => scanSource(f, references).map((c) => c.at))
      .sort();
    assert.deepEqual(callers, [
      "main/services/service-activity.ts:serviceActivity",
    ]);
  });
});

// Henry's rule, for every update while the service state is unknown: this server's
// restart and update, a Mac helper's update, and the ServiceCue page's deploy. Each
// is held for UNKNOWN_HOLD_MS after boot or the last good Planning Center read, then
// goes ahead, and the lapse is said once on [updater], whichever caller asks first.
describe("an unknown service state holds every update for 30 minutes, then none", () => {
  const MIN = 60_000;
  const LAPSE = /^\[updater\] service state unknown for 30 min .*; updates and restarts go ahead$/;
  /** Planning Center set up and not read: the state is unknown. The clock is this many minutes into the hold. */
  const unknownAt = (t: TestContext, minutes: number): number => {
    setPcoAccount(pcoHttp, "app", "secret");
    ctl.lastLive = null;
    serviceWindow.markUnknown();
    const now = stageController.unknownHoldEndsAt() - UNKNOWN_HOLD_MS + minutes * MIN;
    t.mock.timers.enable({ apis: ["Date"], now });
    // The auto-update's scheduled hour is the faked one, so only the hold can stop it.
    ctl.state = { ...ctl.state, autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(now).hour } };
    return now;
  };
  const machine = async (id: string) =>
    (await callRoute(kioskDeviceRoutes, `/api/machine-updates/check?machine=${id}&platform=macos&have=0.0.1`)).json as { update: boolean; reason: string };
  const lock = async () => (await callRoute(systemRoutes, "/api/update/lock")).json as { active: boolean; reasons: string[] };

  it("at 29 minutes each caller holds: the update lock, the auto-update, a Mac helper and the page deploy", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const now = unknownAt(t, 29);
    assert.deepEqual(await lock(), { active: true, reasons: [STATE_UNKNOWN] });
    assert.deepEqual(stageController.shouldAutoApply(1, new Date(now)), { apply: false, why: "live" });
    assert.equal((await machine("mac-hold")).update, false, "a Mac helper updated inside the 30 minutes");
    assert.equal(deployerDeps.unknownHolds(), true, "the page deploy went ahead inside the 30 minutes");
    assert.deepEqual(lines.filter((l) => LAPSE.test(l)), []);
  });

  it("at 31 minutes none holds, and the lapse is said once across all of them", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const now = unknownAt(t, 31);
    assert.deepEqual(await lock(), { active: false, reasons: [] });
    assert.equal(stageController.shouldAutoApply(1, new Date(now)).apply, true, "the auto-update stayed held past the 30 minutes");
    assert.deepEqual(await machine("mac-go"), { version: pkgVersion(), update: true, reason: "Helper 0.0.1. Updating to " + pkgVersion() });
    assert.equal(deployerDeps.unknownHolds(), false, "the page deploy stayed held past the 30 minutes");
    await lock();
    assert.equal(lines.filter((l) => LAPSE.test(l)).length, 1, lines.join("\n"));
  });

  it("past the 30 minutes, a service known live still holds the machines and the page", async (t) => {
    captureConsole(t, "log", "warn", "error");
    const now = unknownAt(t, 90);
    // Planning Center said a service started ten minutes ago, then stopped answering.
    const iso = (ms: number) => new Date(now + ms).toISOString();
    ctl.lastLive = { ...IN_AN_ITEM, liveStartAt: iso(-MIN), serviceTimeStartsAt: iso(-10 * MIN), serverNow: iso(0) };
    ctl.liveStale = true;
    serviceWindow.setWindows([]);
    const m = await machine("mac-live");
    assert.equal(m.update, false, m.reason);
    assert.equal(deployerDeps.serviceActivity().active, true);
  });
});

// An open record whose reading no longer counts (more than 12 hours past its start;
// Planning Center off, its credentials cleared or the plan unfollowed) still holds every update and restart
// while its recorder ticked within SERVICE_GAP_MS, the gap that separates one
// occurrence from the next (isRecording reads the same). Past the gap it stops, so a
// record nothing ticks (3411959f6: "is not, for a record left open when the plan was
// unfollowed ...") never holds for good.
describe("an open record nothing reads any more holds while its recorder ticked within the gap", () => {
  const MIN = 60_000;
  const GAP_MIN = SERVICE_GAP_MS / MIN;
  /** Each update and restart, as it would go at `now`: held is true. */
  async function held(t: TestContext, now: number): Promise<Record<string, boolean>> {
    const u = updater as unknown as Record<string, unknown>;
    const realRestart = u.restart;
    u.restart = () => ({ phase: "idle" });
    t.after(() => (u.restart = realRestart));
    const lock = (await callRoute(systemRoutes, "/api/update/lock")).json as { active: boolean };
    const restart = await callRoute(systemRoutes, "/api/update/restart", { method: "POST", body: {}, headers: { host: "127.0.0.1:8788" } });
    const script = (await callRoute(systemRoutes, "/api/update/may-restart")).json as { mayRestart: boolean };
    const machine = await callRoute(kioskDeviceRoutes, `/api/machine-updates/check?machine=mac-gap&platform=macos&have=0.0.1`);
    return {
      "update lock": lock.active,
      restart: restart.status === 409,
      "update script restart": !script.mayRestart,
      "auto-update": !stageController.shouldAutoApply(1, new Date(now)).apply,
      "page deploy": deployerDeps.serviceActivity().active,
      "machine update": (machine.json as { update: boolean }).update === false,
    };
  }
  const all = (v: boolean) => ({ "update lock": v, restart: v, "update script restart": v, "auto-update": v, "page deploy": v, "machine update": v });

  /** The clock past the unknown hold, so not knowing holds nothing; the scheduled hour is this one. */
  const clockPastHold = (t: TestContext): number => {
    const now = Math.max(Date.now(), stageController.unknownHoldEndsAt()) + MIN;
    t.mock.timers.enable({ apis: ["Date"], now });
    ctl.state = { ...ctl.state, autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(now).hour } };
    return now;
  };
  const iso = (now: number, ms: number) => new Date(now + ms).toISOString();

  const CASES: [string, (t: TestContext, now: number) => void][] = [
    ["a kept reading more than 12 hours past its start", (_t, now) => {
      setPcoAccount(pcoHttp, "app", "secret");
      ctl.state = { ...ctl.state, serviceTypeId: "1", planId: "p1" };
      ctl.lastLive = { ...IN_AN_ITEM, serviceTimeStartsAt: iso(now, -14 * 60 * MIN), liveStartAt: iso(now, -14 * 60 * MIN) };
      ctl.liveStale = true;
    }],
    ["Planning Center turned off, its credentials cleared or the plan unfollowed", () => {
      setPcoAccount(pcoHttp, null, null);
      ctl.lastLive = null;
    }],
  ];

  for (const [what, setUp] of CASES) {
    describe(what, () => {
      const at = (t: TestContext, tickedMinAgo: number | null, recordOpen: boolean) => {
        captureConsole(t, "log", "warn", "error");
        const now = clockPastHold(t);
        setUp(t, now);
        t.after(() => serviceWindow.setWindows([]));
        for (const r of recorders) {
          r.current = recordOpen ? OPEN_RECORD : CLOSED_RECORD;
          r.lastLiveAt = tickedMinAgo === null ? 0 : now - tickedMinAgo * MIN;
        }
        return now;
      };

      it("holds every update and restart, record open and its recorder ticked a minute ago", async (t) => {
        const now = at(t, 1, true);
        assert.deepEqual(serviceActivity(), { active: true, reasons: [RECENTLY_RECORDING] });
        assert.deepEqual(await held(t, now), all(true));
      });

      it(`holds none, record open and its recorder last ticked ${GAP_MIN + 1} minutes ago: nothing is ticking it`, async (t) => {
        const now = at(t, GAP_MIN + 1, true);
        assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
        assert.deepEqual(await held(t, now), all(false));
      });

      it("holds none with no record open, however recent the tick", async (t) => {
        const now = at(t, 1, false);
        assert.deepEqual(serviceActivity(), { active: false, reasons: [] });
        assert.deepEqual(await held(t, now), all(false));
      });
    });
  }

  it(`says it was recording within the last ${GAP_MIN} minutes`, () => {
    assert.equal(RECENTLY_RECORDING, "A recording was active within the last 10 minutes");
  });
});

// Ticks count from the server's start: every recorder's last tick is 0 after a boot,
// so a record resumed at boot, and not yet read since, is never held by the 10-minute
// rule (no tick to be recent). The 30-minute unknown hold covers it from the start,
// and the first reading brings the ordinary rule: an open record counts while there
// is a reading to close it by.
describe("a record open after a restart, before any tick", () => {
  const MIN = 60_000;
  it("is not held by the 10-minute rule: the unknown hold covers it, then the reading rule", (t) => {
    captureConsole(t, "log", "warn", "error");
    setPcoAccount(pcoHttp, "app", "secret");
    ctl.lastLive = null;
    serviceWindow.markUnknown();
    t.after(() => serviceWindow.setWindows([]));
    for (const r of recorders) {
      r.current = OPEN_RECORD;
      assert.equal(r.lastLiveAt, 0, "a recorder starts a server with no tick");
    }
    assert.deepEqual(serviceActivity(), { active: false, reasons: [] }, "not held by the recorders' ticks");
    assert.deepEqual(restartLock(), { active: true, reasons: [STATE_UNKNOWN] }, "held by not knowing");
    t.mock.timers.enable({ apis: ["Date"], now: stageController.unknownHoldEndsAt() + MIN });
    assert.deepEqual(restartLock(), { active: false, reasons: [] }, "past the 30 minutes, nothing holds it");
    // The first reading: the record counts while there is a reading to close it by.
    const reading = serviceActivityOf({ live: IN_AN_ITEM as never, stale: false, nowMs: Date.now(), spl: OPEN_RECORD, attendance: null, timeline: null, ticks: { spl: 0, attendance: 0, timeline: 0 } });
    assert.deepEqual(reading.reasons, ["A PCO service is live", "SPL is recording"]);
  });
});

// When the update lock lets an update or restart through while a recorder still
// holds a record open (nothing reads or ticks the record), [updater] says so once
// for that action, naming the recorders and nothing in the record. An override is
// one line, naming both: that the lock was overridden and which records were open.
describe("an update or restart the lock let through with a record still open says so on [updater]", () => {
  const LINE = (action: string, recorders: string, why: RegExp) =>
    new RegExp(`^\\[updater\\] ${action} let through with a record still open \\(${recorders}\\): ${why.source}$`);
  const NOT_HELD = /the update lock does not hold it: no live reading it trusts, and no recorder ticked in the last 10 minutes/;
  const u = updater as unknown as Record<string, unknown>;
  /** Every way to go ahead, stubbed short of restarting: what each said, in order. */
  async function goAhead(t: TestContext, override: boolean): Promise<void> {
    const real = { restart: u.restart, checkForUpdate: u.checkForUpdate, applyUpdate: u.applyUpdate };
    t.after(() => Object.assign(u, real));
    u.restart = () => ({ phase: "idle" });
    u.checkForUpdate = async () => ({ behind: 1 });
    u.applyUpdate = async () => ({ phase: "idle" });
    const restart = await callRoute(systemRoutes, "/api/update/restart", { method: "POST", body: override ? { override: true } : {}, headers: { host: "127.0.0.1:8788" } });
    assert.equal(restart.status, 200, restart.body);
    if (override) return;
    assert.equal(((await callRoute(systemRoutes, "/api/update/may-restart")).json as { mayRestart: boolean }).mayRestart, true);
    await (stageController as unknown as { updateCheckTick(now: Date): Promise<void> }).updateCheckTick(NOW);
  }

  it("the lock let it: Restart, an update script's restart and the auto-update each say so once", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    // Planning Center off with a record open and no recent tick: nothing holds it.
    ctl.lastLive = null;
    for (const r of recorders) r.current = OPEN_RECORD;
    await goAhead(t, false);
    const said = lines.filter((l) => / let through with a record still open /.test(l));
    assert.equal(said.length, 3, lines.join("\n"));
    const all = "SPL, attendance, service history";
    assert.match(said[0], LINE("Restart", all, NOT_HELD));
    assert.match(said[1], LINE("An update script's restart", all, NOT_HELD));
    assert.match(said[2], LINE("The scheduled auto-update", all, NOT_HELD));
  });

  it("an override is one line: the lock was overridden, and the recorders with a record open", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    ctl.lastLive = IN_AN_ITEM;
    recorders[0].current = OPEN_RECORD;
    await goAhead(t, true);
    const said = lines.filter((l) => /^\[updater\] Restart /.test(l));
    assert.deepEqual(said, ["[updater] Restart let through while a service is under way (A PCO service is live, SPL is recording): the update lock was overridden, as asked; record open: SPL"]);
  });

  it("nothing is said with no record open", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    ctl.lastLive = null;
    for (const r of recorders) r.current = CLOSED_RECORD;
    await goAhead(t, false);
    assert.deepEqual(lines.filter((l) => /record still open/.test(l)), []);
  });
});
