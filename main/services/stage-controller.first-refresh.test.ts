// The start's refresh of Planning Center, retried until one succeeds.
//
// The roster is held in memory only. A server that restarted while Planning Center did
// not answer came up with every slot unnamed, and asked again at the next auto-refresh:
// up to a day later, as the roster's own minute runs only inside a service window,
// unknown after a failed start. Driven through the timer the server arms, on a mocked
// clock; Planning Center is stubbed, being the network.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const heard = recordConsole();
tempDataDir("stage-first-refresh-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoHttp, PcoNotFoundError } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { serviceWindow } = await import("./service-window.js");
const { settingsStore } = await import("./settings-store.js");

const MIN = 60_000;
const NOW = Date.parse("2026-11-15T14:00:00Z");
const PLAN = { id: "p-1", title: "Sunday", seriesTitle: null, sortDate: "2026-11-15T15:00:00Z", dates: "Nov 15" };
const PERSON = { id: "tm-1", name: "A. Person", personId: null, photoUrl: null, teamPositionName: null, teamName: null, status: "C", notes: null };

const ctl = stageController as unknown as {
  state: Record<string, unknown>;
  teamMembers: { name: string }[];
  teamMembersKey: string | null;
  firstRefreshFailedAt: number | null;
  refreshesRunning: number;
  broadcast: () => void;
};
const pco = pcoServicesApi as unknown as Record<string, unknown>;

/** Roster reads asked for, how many are out, and the most that ever were at once. */
let reads = 0;
let out = 0;
let mostOut = 0;
/** What a roster read answers. */
let roster: () => Promise<unknown[]>;
/** Answers the roster read a test holds. */
let holding: ((members: unknown[]) => void) | null = null;
const held = (): Promise<unknown[]> => new Promise((resolve) => (holding = resolve));
const answer = (members: unknown[]): void => {
  holding!(members);
  holding = null;
};
const down = async (): Promise<never> => {
  throw new Error("Planning Center returned 503");
};
const names = (): string[] => ctl.teamMembers.map((m) => m.name);
const said = (what: RegExp): string[] => heard.text("log", "warn", "error").filter((l) => what.test(l));

/** Until no refresh runs, or the one running waits on a roster read the test holds. */
const settle = async (): Promise<void> => {
  const deadline = performance.now() + 5_000;
  while (ctl.refreshesRunning > 0 && !holding) {
    assert.ok(performance.now() < deadline, "a refresh never ended");
    await new Promise((r) => setImmediate(r));
  }
  await new Promise((r) => setImmediate(r));
};

describe("the first refresh", () => {
  beforeEach((context) => {
    // Each test's own context, so its mocks end with it.
    const t = context as TestContext;
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: NOW });
    heard.lines.length = 0;
    reads = out = mostOut = 0;
    roster = down;
    setPcoAccount(pcoHttp, "app", "secret");
    ctl.state = { ...ctl.state, pcoConfigured: true, planMode: "manual", allowedServiceTypeIds: [], serviceTypeId: "1", planId: PLAN.id };
    ctl.teamMembers = [];
    ctl.teamMembersKey = null;
    ctl.firstRefreshFailedAt = null;
    t.mock.method(pcoServicesApi, "listTeamMembers", async () => {
      reads++;
      mostOut = Math.max(mostOut, ++out);
      try {
        return await roster();
      } finally {
        out--;
      }
    });
    t.mock.method(pcoServicesApi, "listPersonPrepTags", async () => []);
    t.mock.method(pcoServicesApi, "listServiceTypes", async () => [
      { id: "1", name: "Sunday" },
      { id: "2", name: "Midweek" },
    ]);
    t.mock.method(pcoServicesApi, "listUpcomingPlans", async (typeId: string) => (typeId === "1" ? [PLAN] : []));
    t.mock.method(pcoLive, "getServiceEnd", async () => null);
    t.mock.method(pcoLive, "getLive", async () => ({ mode: "none", currentItemId: null, liveStartAt: null, serviceTimeStartsAt: null }));
    // As integration-manager.init() does, before the first refresh.
    stageController.startAutoRefresh(24 * 60 * MIN);
  });
  afterEach(() => stageController.stopAutoRefresh());

  it("is tried again each minute until one succeeds, said once when it starts and once when it recovers", async (t) => {
    await stageController.firstRefresh();
    assert.equal(reads, 1);
    assert.equal(said(/trying again every minute/).length, 1);

    for (const minute of [1, 2, 3]) {
      t.mock.timers.tick(MIN);
      await settle();
      assert.equal(reads, 1 + minute, `minute ${minute} did not ask again`);
    }
    assert.equal(said(/trying again every minute/).length, 1, "a retry that failed said again that retrying began");
    assert.deepEqual(names(), []);

    roster = async () => [PERSON];
    t.mock.timers.tick(MIN);
    await settle();
    assert.deepEqual(names(), ["A. Person"]);
    assert.deepEqual(said(/after the first refresh failed/), ["[stage-controller] Planning Center refreshed, 4 min after the first refresh failed"]);

    t.mock.timers.tick(5 * MIN);
    await settle();
    assert.equal(reads, 5, "it went on asking every minute after one succeeded");
  });

  it("asks no more when the first one succeeds", async (t) => {
    roster = async () => [PERSON];
    await stageController.firstRefresh();
    t.mock.timers.tick(5 * MIN);
    await settle();
    assert.equal(reads, 1);
    assert.deepEqual(said(/first Planning Center refresh failed|after the first refresh failed/), []);
  });

  it("tries again in auto mode until the plan is chosen", async (t) => {
    roster = async () => [PERSON];
    ctl.state = { ...ctl.state, planMode: "auto" };
    pco.listServiceTypes = down;
    await stageController.firstRefresh();
    assert.equal(said(/trying again every minute/).length, 1);

    // No type's plans can be read, and the roster can: the names are shown, and the
    // plan is still to be chosen.
    pco.listServiceTypes = async () => [{ id: "1", name: "Sunday" }, { id: "2", name: "Midweek" }];
    pco.listUpcomingPlans = down;
    t.mock.timers.tick(MIN);
    await settle();
    assert.deepEqual(names(), ["A. Person"], "the plan it still follows has no names");
    assert.deepEqual(said(/after the first refresh failed/), [], "a scan that failed was taken for a refresh");

    // Somebody is swapped while the plans still cannot be read.
    roster = async () => [{ ...PERSON, name: "B. Person" }];
    const told = t.mock.method(ctl, "broadcast");
    t.mock.timers.tick(MIN);
    await settle();
    assert.deepEqual(names(), ["B. Person"], "a change of roster waits for the plans to be read");
    assert.ok(told.mock.callCount() > 0, "the screens were not told");

    pco.listUpcomingPlans = async (typeId: string) => (typeId === "1" ? [PLAN] : []);
    t.mock.timers.tick(MIN);
    await settle();
    assert.equal(said(/after the first refresh failed/).length, 1);
  });

  it("still chooses the plan after Auto is turned off and on between two tries", async (t) => {
    roster = async () => [PERSON];
    ctl.state = { ...ctl.state, planMode: "auto" };
    pco.listUpcomingPlans = down;
    await stageController.firstRefresh();
    await stageController.setPlanMode("manual");
    await stageController.setPlanMode("auto");
    await settle();
    pco.listUpcomingPlans = async (typeId: string) => (typeId === "1" ? [{ ...PLAN, id: "p-2" }] : []);
    t.mock.timers.tick(MIN);
    await settle();
    assert.equal(ctl.state.planId, "p-2");
  });

  it("reads the roster once a try in auto mode, the plan chosen already", async (t) => {
    ctl.state = { ...ctl.state, planMode: "auto" };
    await stageController.firstRefresh();
    assert.equal(reads, 1);
    t.mock.timers.tick(MIN);
    await settle();
    assert.equal(reads, 2);
  });

  it("reads a held plan's roster, which the scan does not, and is then done", async (t) => {
    // The followed plan's type fails for good and another answers: the plan is held.
    ctl.state = { ...ctl.state, planMode: "auto" };
    pco.listUpcomingPlans = async (typeId: string) => (typeId === "1" ? down() : [{ ...PLAN, id: "p-2" }]);
    await stageController.firstRefresh();
    roster = async () => [PERSON];
    t.mock.timers.tick(MIN);
    await settle();
    assert.equal(ctl.state.planId, PLAN.id);
    assert.deepEqual(names(), ["A. Person"]);
    assert.equal(said(/after the first refresh failed/).length, 1);
    const asked = reads;
    t.mock.timers.tick(5 * MIN);
    await settle();
    assert.equal(reads, asked, "a held plan was scanned for every minute with its names on screen");
  });

  it("does not ask again about a plan that is not there", async (t) => {
    roster = async () => {
      throw new PcoNotFoundError("PCO API error 404");
    };
    await stageController.firstRefresh();
    t.mock.timers.tick(5 * MIN);
    await settle();
    assert.equal(reads, 1);
    assert.deepEqual(said(/trying again every minute/), []);
  });

  it("does not ask Planning Center again because this box could not save", async (t) => {
    roster = async () => [PERSON];
    ctl.state = { ...ctl.state, planMode: "auto" };
    t.mock.method(settingsStore, "patch", async () => {
      throw new Error("ENOSPC: no space left on device");
    });
    await stageController.firstRefresh();
    t.mock.timers.tick(5 * MIN);
    await settle();
    assert.equal(reads, 1);
    assert.deepEqual(names(), ["A. Person"]);
    assert.deepEqual(said(/trying again every minute/), []);
    assert.equal(said(/Planning Center was read, but the refresh did not finish: .*ENOSPC/).length, 1);
  });

  it("holds the hourly refresh and the roster's minute off while an operator's refresh runs", async (t) => {
    serviceWindow.setWindows([{ open: NOW - 30 * MIN, close: NOW + 240 * MIN }]);
    t.after(() => serviceWindow.setWindows([]));
    t.mock.method(stageController, "refreshServiceWindows", async () => {});
    stageController.startAutoRefresh(MIN);
    roster = held;
    const asked = stageController.refresh();
    await settle();
    t.mock.timers.tick(MIN);
    await settle();
    assert.equal(mostOut, 1, "a timer read the roster beside Refresh now");
    answer([PERSON]);
    await asked;
    t.mock.timers.tick(MIN);
    await settle();
    assert.ok(reads > 1, "neither timer reads the roster at all, so this test proves nothing");
  });

  it("never runs beside another refresh", async (t) => {
    await stageController.firstRefresh();
    roster = held;

    // A retry that is still out when the next minutes come.
    t.mock.timers.tick(MIN);
    await settle();
    t.mock.timers.tick(MIN);
    t.mock.timers.tick(MIN);
    await settle();
    assert.equal(mostOut, 1, "a second retry started beside the first");
    answer([]);
    await settle();

    // Refresh now, still out when a retry is due.
    ctl.teamMembersKey = null;
    roster = down;
    await stageController.firstRefresh();
    roster = held;
    const asked = stageController.refresh();
    await settle();
    t.mock.timers.tick(MIN);
    await settle();
    assert.equal(mostOut, 1, "a retry started beside Refresh now");
    answer([PERSON]);
    await asked;
  });

  it("stops for a config restore, and goes on if the restore fails", async (t) => {
    await stageController.firstRefresh();
    const resume = stageController.pauseBackgroundWork();
    t.mock.timers.tick(3 * MIN);
    await settle();
    assert.equal(reads, 1, "it wrote on under a restore");

    resume();
    roster = async () => [PERSON];
    t.mock.timers.tick(MIN);
    await settle();
    assert.deepEqual(names(), ["A. Person"]);
  });

  it("asks nothing while Planning Center is switched off", async (t) => {
    await stageController.firstRefresh();
    ctl.state = { ...ctl.state, pcoConfigured: false };
    t.mock.timers.tick(3 * MIN);
    await settle();
    assert.equal(reads, 1);
  });
});
