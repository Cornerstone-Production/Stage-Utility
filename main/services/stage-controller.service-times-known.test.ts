// Whether the service times are known well enough to restart a Mac helper's
// outputs on (machine-updates.ts). Not knowing must never read as "nothing is
// on": right after the server starts, while Planning Center fails, and when only
// some of a schedule could be read.
//
// Planning Center is stubbed: it is the network. What is pinned is what
// refreshServiceWindows and serviceTimesKnown make of what it answers.

import assert from "node:assert/strict";
import { describe, it, beforeEach, after, type TestContext } from "node:test";
import { recordConsole, type ConsoleRecord } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { setPcoAccount } from "./fixtures/pco-request.js";
import type { AutoApplyBlocked } from "../types/state.js";

tempDataDir("stage-service-times-", { home: true });

const { stageController, StageController, UNKNOWN_HOLD_MS } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
// As integrationManager.init() does at boot: Planning Center's credentials are loaded (none here).
pcoHttp.configure(null, null);
// Wires the controller's auto-update to the update lock's check, as server.ts does.
const { restartLock } = await import("./service-activity.js");
const { serviceWindow } = await import("./service-window.js");
const { setAppTimeZone, zonedParts } = await import("./app-timezone.js");
const { updater } = await import("./updater.js");
const { Refused } = await import("./refused.js");

type Mutable = {
  state: Record<string, unknown>;
  lastLive: unknown;
  liveStale: boolean;
};
const ctl = stageController as unknown as Mutable;
const pco = pcoServicesApi as unknown as Record<string, unknown>;
const liveSvc = pcoLive as unknown as Record<string, unknown>;
const real = {
  listServiceTypes: pco.listServiceTypes,
  listUpcomingPlans: pco.listUpcomingPlans,
  listPlanTimes: liveSvc.listPlanTimes,
  getLive: liveSvc.getLive,
};

const soon = Date.now() + 3_600_000;
function answering(opts: { plans?: "fail"; times?: "fail" } = {}) {
  pco.listServiceTypes = async () => [{ id: "1", name: "Sunday" }];
  pco.listUpcomingPlans = async () => {
    if (opts.plans === "fail") throw new Error("429");
    return [{ id: "p1" }];
  };
  liveSvc.listPlanTimes = async () => {
    if (opts.times === "fail") throw new Error("timeout");
    return [{ startsAt: new Date(soon).toISOString(), endsAt: new Date(soon + 3_600_000).toISOString(), timeType: "service" }];
  };
}

describe("serviceTimesKnown", () => {
  beforeEach(() => {
    setPcoAccount(pcoHttp, "app", "secret");
    ctl.state = { ...ctl.state, serviceTypeId: null, planId: null };
    ctl.lastLive = null;
    ctl.liveStale = false;
    serviceWindow.markUnknown();
  });
  after(async () => {
    Object.assign(pco, real);
  });

  it("is known without Planning Center at all", () => {
    setPcoAccount(pcoHttp, null, null);
    assert.equal(stageController.serviceTimesKnown(), true);
  });

  it("is not known before the windows have been read", () => {
    assert.equal(stageController.serviceTimesKnown(), false);
  });

  it("is known once every plan's times were read", async () => {
    answering();
    await stageController.refreshServiceWindows();
    assert.equal(stageController.serviceTimesKnown(), true);
  });

  it("is not known when a plan list could not be read, though the rest was", async () => {
    answering({ plans: "fail" });
    await stageController.refreshServiceWindows();
    assert.equal(stageController.serviceTimesKnown(), false);
  });

  it("is not known when a plan's times could not be read", async () => {
    answering({ times: "fail" });
    await stageController.refreshServiceWindows();
    assert.equal(stageController.serviceTimesKnown(), false);
  });

  it("waits for the followed plan's live state too", async () => {
    answering();
    await stageController.refreshServiceWindows();
    ctl.state = { ...ctl.state, serviceTypeId: "1", planId: "p1" };
    assert.equal(stageController.serviceTimesKnown(), false);
    ctl.lastLive = { mode: "none" };
    assert.equal(stageController.serviceTimesKnown(), true);
  });

  it("is not known while the live state cannot be read, though an older reading said nothing was live", async (t) => {
    // A 429 or a dropped network leaves the last reading in place. It said no
    // service was live; one may have started since.
    const heard = recordConsole(t);
    const lines = (): string[] => heard.text("warn", "log");
    answering();
    await stageController.refreshServiceWindows();
    ctl.state = { ...ctl.state, serviceTypeId: "1", planId: "p1" };
    let answer: "none" | "fail" = "none";
    liveSvc.getLive = async () => {
      if (answer === "fail") throw new Error("429 Too Many Requests");
      return { mode: "none" };
    };

    await stageController.fetchLive();
    assert.equal(stageController.serviceTimesKnown(), true);

    answer = "fail";
    await assert.rejects(() => stageController.fetchLive(), /429/);
    await assert.rejects(() => stageController.fetchLive(), /429/);
    assert.equal(stageController.serviceTimesKnown(), false, "a failed live read left a stale reading counting as known");
    assert.equal(lines().filter((l) => l.startsWith("[pco] live state unknown")).length, 1, lines().join("\n"));

    answer = "none";
    await stageController.fetchLive();
    assert.equal(stageController.serviceTimesKnown(), true);
    assert.ok(lines().includes("[pco] live state known again"), lines().join("\n"));
  });
});

// The server's own updater (shouldAutoApply) waits out the cached service windows
// whether or not Planning Center answers, and while the service state is not known
// (no read since start, or the last one failed) it waits too: a restart inside the
// scheduled hour ran its first check before Planning Center was read and applied
// mid-service. What it held is owed, and applies once the state is known.
describe("shouldAutoApply and the cached service windows", () => {
  const now = new Date();
  beforeEach(() => {
    setPcoAccount(pcoHttp, "app", "secret");
    ctl.state = {
      ...ctl.state,
      serviceTypeId: "1",
      planId: "p1",
      autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(now.getTime()).hour },
    };
    ctl.lastLive = { mode: "none" };
    ctl.liveStale = false;
  });
  after(() => {
    Object.assign(pco, real);
    serviceWindow.setWindows([]);
  });

  async function liveReadFails(): Promise<void> {
    liveSvc.getLive = async () => { throw new Error("429 Too Many Requests"); };
    await assert.rejects(() => stageController.fetchLive(), /429/);
  }

  it("waits inside a cached service window, whether the live state is known or not", async (t) => {
    serviceWindow.setWindows([{ open: now.getTime() - 60_000, close: now.getTime() + 3_600_000 }]);
    assert.deepEqual(stageController.shouldAutoApply(1, now), { apply: false, why: "window" }, "a current reading of nothing live let it restart inside the window");
    recordConsole(t);
    await liveReadFails();
    // A failed read leaves the state unknown, which holds it before the window is asked.
    assert.deepEqual(stageController.shouldAutoApply(1, now), { apply: false, why: "live" });
  });

  it("says once, on a tagged line, that it is waiting", async (t) => {
    serviceWindow.setWindows([{ open: now.getTime() - 60_000, close: now.getTime() + 3_600_000 }]);
    const heard = recordConsole(t);
    await liveReadFails();
    // What the update check says is read from here: the failed read above is not part of it.
    heard.lines.length = 0;
    const lines = (): string[] => heard.text("log", "warn", "error");
    const u = updater as unknown as Record<string, unknown>;
    const realCheck = u.checkForUpdate;
    const realApply = u.applyUpdate;
    let applied = 0;
    u.checkForUpdate = async () => ({ behind: 1 });
    u.applyUpdate = async () => { applied++; };
    t.after(() => { u.checkForUpdate = realCheck; u.applyUpdate = realApply; });
    await (stageController as unknown as { updateCheckTick(): Promise<void> }).updateCheckTick();
    assert.equal(applied, 0);
    assert.equal(lines().filter((l) => l.startsWith("[stage-controller] auto-update waits:")).length, 1, lines().join("\n"));
  });

  it("THE GUARD: at boot in the scheduled hour, with Planning Center not yet read, applies nothing until a read says nothing is live", async (t) => {
    recordConsole(t);
    ctl.lastLive = null;
    serviceWindow.markUnknown();
    assert.deepEqual(stageController.shouldAutoApply(1, now), { apply: false, why: "live" }, "applied before Planning Center was read");
    serviceWindow.setWindows([]);
    assert.equal(stageController.shouldAutoApply(1, now).apply, false, "applied with the windows read but the live state not");
    liveSvc.getLive = async () => ({ mode: "none" });
    await stageController.fetchLive();
    assert.equal(stageController.shouldAutoApply(1, now).apply, true);
  });

  // update.sh moves the checkout before it builds, so once the offer counts from the
  // running version, a build that always fails would be rebuilt at every scheduled hour.
  it("does not apply the release whose update failed, says so once, and applies a newer one", async (t) => {
    setPcoAccount(pcoHttp, null, null);
    serviceWindow.setWindows([]);
    const heard = recordConsole(t);
    const lines = (): string[] => heard.text("log", "warn", "error");
    const u = updater as unknown as Record<string, unknown>;
    const realCheck = u.checkForUpdate;
    const realApply = u.applyUpdate;
    const applied: string[] = [];
    // A controller of its own: nothing owed or said by an earlier case can stand in
    // for what this one must show (off its hour the schedule declines for "schedule").
    const own = new StageController() as unknown as { state: Record<string, unknown>; lastLive: unknown; updateCheckTick(now: Date): Promise<void>; setServiceActivitySource: typeof stageController.setServiceActivitySource };
    // Wired as service-activity.ts wires the app's own when it loads.
    own.setServiceActivitySource(restartLock, () => {});
    own.state = { ...own.state, autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(now.getTime()).hour } };
    own.lastLive = { mode: "none" };
    const failedUpdate = { tag: "v2.0.0", failedAt: new Date(now.getTime() - 3_600_000).toISOString(), dismissed: false };
    let targetTag = "v2.0.0";
    // As the updater reports it: held while the release on offer is the one that failed (Updater.autoApplyRefusal).
    u.checkForUpdate = async () => ({ behind: 3, targetTag, failedUpdate, autoApplyBlocked: targetTag === failedUpdate.tag ? { why: "failed", tag: targetTag } : undefined });
    u.applyUpdate = async () => { applied.push(targetTag); };
    t.after(() => { u.checkForUpdate = realCheck; u.applyUpdate = realApply; });
    const tick = own.updateCheckTick.bind(own);
    // Its scheduled hour today, the hours after it, and the same hour on the next two days.
    const hour = 3_600_000;
    for (const at of [0, 0, hour, 2 * hour, 24 * hour, 25 * hour, 48 * hour]) await tick(new Date(now.getTime() + at));
    assert.deepEqual(applied, [], "the schedule applied the release that failed again");
    assert.deepEqual(lines().filter((l) => /update check failed/.test(l)), [], "the tick itself failed");
    assert.deepEqual(
      lines().filter((l) => l.includes("not retrying")).map((l) => l.replace(/failed at .*;/, "failed at <time>;")),
      ["[updater] not retrying v2.0.0 automatically, it failed at <time>; Try again in Settings"],
      "said once per failed release, not at every scheduled hour",
    );
    targetTag = "v2.1.0";
    await tick(now);
    assert.deepEqual(applied, ["v2.1.0"], "a newer release is a different version, and the schedule applies it");
  });

  // Every reason the updater holds the schedule for (Updater.autoApplyRefusal), through the
  // controller's own tick: nothing applied, and its sentence said once on [updater]
  // however many ticks pass. A Record, so a new reason does not compile until it has a row.
  it("says why automatic updates wait, once per reason, and applies nothing", async (t) => {
    setPcoAccount(pcoHttp, null, null);
    serviceWindow.setWindows([]);
    const SAID: Record<AutoApplyBlocked["why"], [AutoApplyBlocked, string]> = {
      build: [{ why: "build" }, "Automatic updates wait: whether the last build finished cannot be read. They resume once it can; an update you start here writes that record again when its install and build finish."],
      check: [{ why: "check" }, "Automatic updates wait until a check completes."],
      failed: [{ why: "failed", tag: "v2.1.0" }, "Automatic updates will not apply v2.1.0 again: it did not install here. Try again installs it; a newer release is applied as usual."],
      orphan: [{ why: "orphan" }, "Automatic updates wait: the last update's result names no release. The next update you start here resumes them."],
      record: [{ why: "record" }, "Automatic updates wait: the record of past updates was found corrupt and set aside. The next update you start here resumes them."],
      restart: [{ why: "restart", tag: "v2.1.0" }, "Automatic updates wait: v2.1.0 is installed and waits for a restart."],
      // Said by the updater (once per change, as it refuses Update now too), not by the tick.
      unreadable: [{ why: "unreadable", file: "update-notices.json", error: "EACCES: permission denied" }, ""],
      unwritable: [{ why: "unwritable", file: "update-notices.json", error: "EROFS: read-only file system" }, ""],
      setaside: [{ why: "setaside" }, ""],
    };
    const u = updater as unknown as Record<string, unknown>;
    const realCheck = u.checkForUpdate;
    const realApply = u.applyUpdate;
    t.after(() => { u.checkForUpdate = realCheck; u.applyUpdate = realApply; });
    const heard = recordConsole(t);
    for (const [why, [blocked, sentence]] of Object.entries(SAID)) {
      heard.lines.length = 0;
      const own = new StageController() as unknown as { state: Record<string, unknown>; lastLive: unknown; updateCheckTick(now: Date): Promise<void>; setServiceActivitySource: typeof stageController.setServiceActivitySource };
      own.setServiceActivitySource(restartLock, () => {});
      own.state = { ...own.state, autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(now.getTime()).hour } };
      own.lastLive = { mode: "none" };
      let applied = 0;
      u.checkForUpdate = async () => ({ behind: 2, targetTag: "v2.1.0", autoApplyBlocked: blocked });
      u.applyUpdate = async () => { applied++; };
      await own.updateCheckTick(now);
      await own.updateCheckTick(new Date(now.getTime() + 60_000));
      const lines = heard.text("log");
      assert.equal(applied, 0, `the schedule applied while ${why}`);
      assert.deepEqual(lines.filter((l) => l.startsWith("[updater] auto-update waits:")), sentence ? [`[updater] auto-update waits: ${sentence}`] : [], `${why}: ${JSON.stringify(lines)}`);
    }
  });

  // applyUpdate asks the hold again after its awaits and refuses a scheduled run it no
  // longer allows: the tick says so as that, never as a failed check.
  it("says a scheduled run refused on its second look as that, not as a failed check", async (t) => {
    setPcoAccount(pcoHttp, null, null);
    serviceWindow.setWindows([]);
    const heard = recordConsole(t);
    const lines = (): string[] => heard.text("log", "warn", "error");
    const u = updater as unknown as Record<string, unknown>;
    const realCheck = u.checkForUpdate;
    const realApply = u.applyUpdate;
    t.after(() => { u.checkForUpdate = realCheck; u.applyUpdate = realApply; });
    const own = new StageController() as unknown as { state: Record<string, unknown>; lastLive: unknown; updateCheckTick(now: Date): Promise<void>; setServiceActivitySource: typeof stageController.setServiceActivitySource };
    own.setServiceActivitySource(restartLock, () => {});
    own.state = { ...own.state, autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(now.getTime()).hour } };
    own.lastLive = { mode: "none" };
    const asked: unknown[] = [];
    u.checkForUpdate = async () => ({ behind: 1, targetTag: "v2.1.0" });
    u.applyUpdate = async (opts: unknown) => { asked.push(opts); throw new Refused("The scheduled update to v2.1.0 was not applied: Automatic updates wait until a check completes."); };
    await own.updateCheckTick(now);
    assert.deepEqual(asked, [{ deferRestart: false, scheduled: { tag: "v2.1.0" } }], "the tick did not name the release it decided on");
    assert.ok(lines().includes("[updater] The scheduled update to v2.1.0 was not applied: Automatic updates wait until a check completes."), JSON.stringify(lines()));
    assert.deepEqual(lines().filter((l) => l.includes("update check failed")), []);
  });

  it("applies nothing while a check cannot be completed (a fetch of the tags failing included), in its hour or owed, even an update confirmed before", async (t) => {
    setPcoAccount(pcoHttp, null, null);
    serviceWindow.setWindows([]);
    recordConsole(t);
    const u = updater as unknown as Record<string, unknown>;
    const realCheck = u.checkForUpdate;
    const realApply = u.applyUpdate;
    let applied = 0;
    let checkIncomplete: { since: string; lastCompleteAt: string | null; cause: string } | undefined = { since: now.toISOString(), lastCompleteAt: null, cause: "fetch" };
    u.checkForUpdate = async () => ({ behind: 2, targetTag: "v2.0.0", checkIncomplete, autoApplyBlocked: checkIncomplete ? { why: "check" } : undefined });
    u.applyUpdate = async () => { applied++; };
    t.after(() => { u.checkForUpdate = realCheck; u.applyUpdate = realApply; });
    const tick = (stageController as unknown as { updateCheckTick(now: Date): Promise<void> }).updateCheckTick.bind(stageController);
    await tick(now);
    assert.equal(applied, 0, "the schedule applied an update while the check could not be completed");
    // Owed (an earlier hour held for a service window): still nothing, off its hour.
    (stageController as unknown as { updateOwed: unknown }).updateOwed = "window";
    await tick(new Date(now.getTime() + 3_600_000));
    assert.equal(applied, 0, "the schedule applied an owed update while the check could not be completed");
    (stageController as unknown as { updateOwed: unknown }).updateOwed = null;
    checkIncomplete = undefined;
    await tick(now);
    assert.equal(applied, 1, "the schedule stayed off once the releases could be read again");
  });

  it("THE GUARD: with Planning Center not set up, nothing is unknown and nothing is held, boot included", () => {
    setPcoAccount(pcoHttp, null, null);
    ctl.lastLive = null;
    serviceWindow.markUnknown();
    assert.equal(stageController.shouldAutoApply(1, now).apply, true, "a box with no Planning Center was held as if a service might be live");
  });

  it("outside every cached window, waits while the live state cannot be read, and applies once it can", async (t) => {
    serviceWindow.setWindows([{ open: now.getTime() + 86_400_000, close: now.getTime() + 90_000_000 }]);
    recordConsole(t);
    await liveReadFails();
    assert.deepEqual(stageController.shouldAutoApply(1, now), { apply: false, why: "live" });
    liveSvc.getLive = async () => ({ mode: "none" });
    await stageController.fetchLive();
    assert.equal(stageController.shouldAutoApply(1, now).apply, true);
  });
});

// A schedule that always falls in a window must not silently never apply: the
// update it declined is owed, and goes at the first check after the window closes.
describe("an update a service window held at its scheduled time", () => {
  // In Chicago: the window opens Thursday 26 Nov 17:00 (a rehearsal) and closes Sunday 29 Nov 13:15.
  const OPEN = Date.parse("2026-11-26T23:00:00Z");
  const CLOSE = Date.parse("2026-11-29T19:15:00Z");
  /** Sunday 29 Nov in Chicago, at `hh`:00. */
  const sunday = (hh: number) => new Date(Date.UTC(2026, 10, 29, hh + 6));
  const IN_AN_ITEM = { mode: "item", currentItemId: "item-1", serviceTimeStartsAt: sunday(14).toISOString(), liveStartAt: sunday(14).toISOString() };
  let applied: number;
  let heard: ConsoleRecord;
  const lines = (): string[] => heard.text("log", "warn", "error");
  const tick = (at: Date) => (stageController as unknown as { updateCheckTick(now: Date): Promise<void> }).updateCheckTick(at);

  /** Each test's world: called first in every test, with its own context, so the mocks undo with it. */
  function setup(t: TestContext): void {
    setAppTimeZone("America/Chicago");
    // No Planning Center credentials: the live reading counts as current, so only the window and "under way" hold it.
    setPcoAccount(pcoHttp, null, null);
    ctl.lastLive = null;
    ctl.liveStale = false;
    ctl.state = { ...ctl.state, autoUpdate: { mode: "auto-full", dayOfWeek: 0, hour: 3 } };
    (stageController as unknown as { updateOwed: unknown }).updateOwed = null;
    serviceWindow.setWindows([{ open: OPEN, close: CLOSE }]);
    heard = recordConsole(t);
    const u = updater as unknown as Record<string, unknown>;
    const realCheck = u.checkForUpdate;
    const realApply = u.applyUpdate;
    applied = 0;
    u.checkForUpdate = async () => ({ behind: 1 });
    u.applyUpdate = async () => { applied++; };
    t.after(() => {
      u.checkForUpdate = realCheck;
      u.applyUpdate = realApply;
      setAppTimeZone(null);
      serviceWindow.setWindows([]);
    });
  }

  it("a Sunday 03:00 schedule inside a Thursday-to-Sunday-13:15 window applies at the first check after 13:15", async (t) => {
    setup(t);
    await tick(sunday(3));
    assert.equal(applied, 0, "applied inside the window");
    const owed = lines().filter((l) => l.startsWith("[stage-controller] auto-update waits:"));
    assert.deepEqual(owed, ["[stage-controller] auto-update waits: its scheduled time fell inside a planned service window, open until 13:15; it applies at the first check after the window closes, with no service under way"]);
    await tick(sunday(13));
    assert.equal(applied, 0, "applied before the window closed");
    assert.equal(lines().filter((l) => l.startsWith("[stage-controller] auto-update waits:")).length, 1, "said again on every check inside the window");
    await tick(sunday(14));
    assert.equal(applied, 1, "the owed update did not apply after the window closed: the schedule never applies");
    assert.ok(lines().includes("[stage-controller] auto-update applying late: what held it at its scheduled time is over"), lines().join("\n"));
    // Applied: nothing is owed, and the next check off-schedule does nothing.
    await tick(sunday(15));
    assert.equal(applied, 1);
  });

  it("does not apply while a service is under way after the window, and applies once it is not", async (t) => {
    setup(t);
    await tick(sunday(3));
    ctl.lastLive = IN_AN_ITEM;
    await tick(sunday(14));
    assert.equal(applied, 0, "applied through a service under way");
    ctl.lastLive = { ...IN_AN_ITEM, mode: "none", currentItemId: null };
    await tick(sunday(16));
    assert.equal(applied, 1);
  });

  it("a scheduled time a service ran over is owed too, said once, and applies once the service is over", async (t) => {
    setup(t);
    serviceWindow.setWindows([]);
    ctl.lastLive = IN_AN_ITEM;
    await tick(sunday(3));
    await tick(sunday(4));
    assert.equal(applied, 0, "applied through a service under way");
    const said = lines().filter((l) => l.startsWith("[stage-controller] auto-update waits:"));
    assert.deepEqual(said, ["[stage-controller] auto-update waits: a service is under way (A PCO service is live); it applies at the first check after it is not, outside a service window"]);
    ctl.lastLive = { ...IN_AN_ITEM, mode: "none", currentItemId: null };
    await tick(sunday(5));
    assert.equal(applied, 1, "the slot a service ran over was lost for the week");
  });

  it("is no longer owed once the mode goes manual", async (t) => {
    setup(t);
    await tick(sunday(3));
    ctl.state = { ...ctl.state, autoUpdate: { mode: "manual", dayOfWeek: 0, hour: 3 } };
    await tick(sunday(14));
    ctl.state = { ...ctl.state, autoUpdate: { mode: "auto-full", dayOfWeek: 0, hour: 3 } };
    await tick(sunday(15));
    assert.equal(applied, 0, "an update owed before the switch to manual applied after it");
  });

  it("is no longer owed once nothing is behind, even if a release comes out again", async (t) => {
    setup(t);
    await tick(sunday(3));
    const u = updater as unknown as Record<string, unknown>;
    u.checkForUpdate = async () => ({ behind: 0 });
    await tick(sunday(13));
    u.checkForUpdate = async () => ({ behind: 1 });
    await tick(sunday(14));
    assert.equal(applied, 0, "an update owed while behind applied a later release off its schedule, after nothing had been behind");
  });

  it("is no longer owed once the schedule changes: the new day and hour decide", async (t) => {
    setup(t);
    await tick(sunday(3));
    await stageController.setAutoUpdate({ hour: 5 });
    await tick(sunday(14));
    assert.equal(applied, 0, "an update owed by the old schedule applied off the new one");
    await stageController.setAutoUpdate({ hour: 3 });
    await tick(sunday(3));
    await stageController.setAutoUpdate({ dayOfWeek: 6 });
    await tick(sunday(15));
    assert.equal(applied, 0, "an update owed by the old day applied after the day changed");
  });
});

// A refresh whose plan reads fail must not erase the window around a service it
// read before: on a Sunday morning that window is all that holds the scheduled
// restart at 09:00 before a 10:00 service.
describe("a refresh whose plan reads fail keeps the windows it last read", () => {
  const hourNow = () => zonedParts(Date.now()).hour;
  function setup(t: TestContext): void {
    recordConsole(t);
    setPcoAccount(pcoHttp, "app", "secret");
    ctl.lastLive = { mode: "none" };
    ctl.liveStale = false;
    ctl.state = { ...ctl.state, serviceTypeId: "1", planId: "p1", autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: hourNow() } };
    (stageController as unknown as { updateOwed: unknown }).updateOwed = null;
    t.after(() => {
      Object.assign(pco, real);
      serviceWindow.setWindows([]);
    });
  }

  it("the scheduled hour before a service still waits when its times, or its plan list, fail to read again", async (t) => {
    setup(t);
    answering();
    await stageController.refreshServiceWindows();
    assert.deepEqual(stageController.shouldAutoApply(1, new Date()), { apply: false, why: "window" });
    answering({ times: "fail" });
    await stageController.refreshServiceWindows();
    assert.equal(stageController.shouldAutoApply(1, new Date()).apply, false);
    assert.notEqual(serviceWindow.activeUntil(Date.now()), null, "a failed read of the plan's times erased the window an hour before its service");
    answering({ plans: "fail" });
    await stageController.refreshServiceWindows();
    assert.equal(stageController.shouldAutoApply(1, new Date()).apply, false);
    assert.notEqual(serviceWindow.activeUntil(Date.now()), null, "a failed read of the plan list erased the window an hour before its service");
  });

  it("an owed update does not release mid-window through a failed read", async (t) => {
    setup(t);
    const u = updater as unknown as Record<string, unknown>;
    const realCheck = u.checkForUpdate;
    const realApply = u.applyUpdate;
    let applied = 0;
    u.checkForUpdate = async () => ({ behind: 1 });
    u.applyUpdate = async () => { applied++; };
    t.after(() => { u.checkForUpdate = realCheck; u.applyUpdate = realApply; });
    const tick = (at: Date) => (stageController as unknown as { updateCheckTick(now: Date): Promise<void> }).updateCheckTick(at);
    answering();
    await stageController.refreshServiceWindows();
    await tick(new Date());
    assert.equal(applied, 0);
    answering({ times: "fail" });
    await stageController.refreshServiceWindows();
    // A minute on, still inside the window: the failed read must not have opened a way through.
    await tick(new Date(Date.now() + 60_000));
    assert.equal(applied, 0, "the owed update applied inside the window its failed read had erased");
  });
});

// Henry's rule: an unknown service state holds a restart or update for
// UNKNOWN_HOLD_MS after boot or the last good Planning Center read, whichever is
// later; past it, unknown is not live and the update applies with one [updater]
// line saying why. Known live, or a recorder still open, holds whatever the time.
describe("the unknown-state hold lasts 30 minutes", () => {
  const MIN = 60_000;
  /** A clock this many minutes past whichever of boot and the last good read is later. */
  const at = (t: TestContext, minutes: number) => {
    const start = stageController.unknownHoldEndsAt() - UNKNOWN_HOLD_MS;
    t.mock.timers.enable({ apis: ["Date"], now: start + minutes * MIN });
    return new Date(start + minutes * MIN);
  };
  beforeEach(() => {
    setPcoAccount(pcoHttp, "app", "secret");
    ctl.state = { ...ctl.state, serviceTypeId: "1", planId: "p1", autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: 3 } };
    ctl.lastLive = null;
    ctl.liveStale = false;
    serviceWindow.markUnknown();
  });
  after(() => serviceWindow.setWindows([]));
  /** The scheduled hour, in the app's zone, on the faked day. */
  const scheduled = (now: Date) => {
    ctl.state = { ...ctl.state, autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(now.getTime()).hour } };
    return stageController.shouldAutoApply(1, now);
  };

  it("held at 29 minutes; at 31 it applies, and the update says why on [updater]", async (t) => {
    const heard = recordConsole(t);
    const lines = (): string[] => heard.text("log", "warn", "error");
    let now = at(t, 29);
    assert.deepEqual(scheduled(now), { apply: false, why: "live" });
    assert.equal(restartLock().active, true);
    t.mock.timers.setTime(now.getTime() + 2 * MIN);
    now = new Date(now.getTime() + 2 * MIN);
    assert.equal(scheduled(now).apply, true);
    assert.deepEqual(restartLock(), { active: false, reasons: [] });
    const u = updater as unknown as Record<string, unknown>;
    const realCheck = u.checkForUpdate;
    const realApply = u.applyUpdate;
    u.checkForUpdate = async () => ({ behind: 1 });
    u.applyUpdate = async () => ({});
    t.after(() => { u.checkForUpdate = realCheck; u.applyUpdate = realApply; });
    await (stageController as unknown as { updateCheckTick(n: Date): Promise<void> }).updateCheckTick(now);
    assert.equal(lines().filter((l) => /^\[updater\] service state unknown for 30 min .*; updates and restarts go ahead$/.test(l)).length, 1, lines().join("\n"));
  });

  it("a read that leaves the state known restarts the 30 minutes", async (t) => {
    recordConsole(t);
    const now = at(t, 31);
    // The schedule read, with no service near: only the hold can stop the update.
    serviceWindow.setWindows([]);
    liveSvc.getLive = async () => ({ mode: "none" });
    await stageController.fetchLive();
    assert.equal(stageController.serviceTimesKnown(), true);
    // The next live read fails: unknown again, counted from the read that left it known.
    liveSvc.getLive = async () => { throw new Error("429"); };
    await assert.rejects(() => stageController.fetchLive());
    t.mock.timers.setTime(now.getTime() + 29 * MIN);
    assert.equal(scheduled(new Date(now.getTime() + 29 * MIN)).apply, false, "the good read did not restart the hold");
    t.mock.timers.setTime(now.getTime() + 31 * MIN);
    assert.equal(scheduled(new Date(now.getTime() + 31 * MIN)).apply, true);
  });

  // Only a read that leaves the state known restarts the clock. A read that succeeds
  // while another keeps failing leaves it unknown, and must not re-arm the hold:
  // that held one partial outage for good, and re-armed another every hour.
  const LAPSE = /^\[updater\] service state unknown for 30 min .*; updates and restarts go ahead$/;
  /** Both pollers read at each minute given; the lock holds until 30, then never again, with one lapse line. */
  async function heldThenReleased(t: TestContext, heard: ConsoleRecord, fail: () => void): Promise<void> {
    // Known first, so this stretch of not knowing is its own: it starts now.
    const start = at(t, 0).getTime() + 60 * MIN;
    t.mock.timers.setTime(start);
    answering();
    liveSvc.getLive = async () => ({ mode: "none" });
    await stageController.refreshServiceWindows();
    await stageController.fetchLive();
    assert.equal(stageController.serviceTimesKnown(), true);
    fail();
    for (const [min, held] of [[1, true], [29, true], [32, false], [90, false], [150, false], [241, false]] as const) {
      t.mock.timers.setTime(start + min * MIN);
      await stageController.refreshServiceWindows();
      await stageController.fetchLive().catch(() => undefined);
      assert.equal(stageController.serviceTimesKnown(), false, `the state became known at +${min} min`);
      assert.equal(restartLock().active, held, `the lock at +${min} min`);
    }
    const lines = heard.text("log", "warn", "error");
    assert.equal(lines.filter((l) => LAPSE.test(l)).length, 1, lines.join("\n"));
  }

  it("one plan's times failing while the live poll succeeds: held 30 minutes, then released for good", async (t) => {
    const heard = recordConsole(t);
    await heldThenReleased(t, heard, () => answering({ times: "fail" }));
  });

  it("the live poll failing while the hourly refresh succeeds: held 30 minutes, then released for good", async (t) => {
    const heard = recordConsole(t);
    await heldThenReleased(t, heard, () => { liveSvc.getLive = async () => { throw new Error("429"); }; });
  });

  it("the whole refresh failing while the live poll succeeds: held 30 minutes, then released for good", async (t) => {
    const heard = recordConsole(t);
    await heldThenReleased(t, heard, () => { pco.listServiceTypes = async () => { throw new Error("503"); }; });
  });

  it("a service known live holds past 30 minutes, and so does one read live before the reads failed", async (t) => {
    serviceWindow.setWindows([]);
    const started = new Date(Date.now()).toISOString();
    ctl.lastLive = { mode: "item", currentItemId: "item-1", serviceTimeStartsAt: started, liveStartAt: started };
    let now = at(t, 90);
    assert.deepEqual(scheduled(now), { apply: false, why: "live" });
    assert.deepEqual(restartLock().reasons, ["A PCO service is live"]);
    // Planning Center stops answering mid-service: unknown, and past the 30 minutes,
    // but the reading it last gave is of a service near now, which still holds.
    ctl.liveStale = true;
    now = new Date(now.getTime() + 5 * MIN);
    t.mock.timers.setTime(now.getTime());
    assert.deepEqual(scheduled(now), { apply: false, why: "live" });
    assert.deepEqual(restartLock(), { active: true, reasons: ["A PCO service is live"] });
    // Its wait line names the service, and does not promise the 30 minutes are all it waits.
    const heard = recordConsole(t);
    const lines = (): string[] => heard.text("log", "warn", "error");
    ctl.state = { ...ctl.state, autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: zonedParts(now.getTime()).hour } };
    const u = updater as unknown as Record<string, unknown>;
    const realCheck = u.checkForUpdate;
    u.checkForUpdate = async () => ({ behind: 1 });
    t.after(() => { u.checkForUpdate = realCheck; });
    (stageController as unknown as { updateOwed: unknown }).updateOwed = null;
    await (stageController as unknown as { updateCheckTick(n: Date): Promise<void> }).updateCheckTick(now);
    const said = lines().filter((l) => l.startsWith("[stage-controller] auto-update waits:"));
    assert.deepEqual(said, ["[stage-controller] auto-update waits: a service is under way (A PCO service is live); it applies at the first check after it is not, outside a service window"]);
  });

  it("with Planning Center not set up, nothing is ever held", (t) => {
    setPcoAccount(pcoHttp, null, null);
    const now = at(t, 1);
    assert.equal(scheduled(now).apply, true);
    assert.deepEqual(restartLock(), { active: false, reasons: [] });
  });
});

