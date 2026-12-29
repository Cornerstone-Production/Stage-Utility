// The names the slots last showed, shown again after a restart until Planning Center
// answers (last-roster.ts): when they may be, what takes them for news, and what
// replaces them. first-refresh-boot.test.ts has the real start. Planning Center is
// stubbed, being the network.

// The host's day is not the app's: these tests hold the one the app keeps.
process.env.TZ = "UTC";

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, it, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const heard = recordConsole();
const dir = tempDataDir("stage-saved-roster-", { home: true });
const write = (file: string, v: unknown): void => writeFileSync(path.join(dir, file), JSON.stringify(v));
const slot = (id: string, order: number, link: object) => ({ id, channel: `0${order + 1}`, order, link: { kind: "pco", ...link } });
write("settings.json", { serviceTypeId: "1", serviceTypeName: "Sunday", planMode: "manual", planId: "p-1", timezone: "America/Chicago", outputs: [{ id: "display-1", name: "Wall", viewId: "display-1" }] });
write("views.json", [{ id: "display-1", name: "Wall", kind: "slots", surface: "display", createdAt: "", boardId: "b-1" }]);
write("slots.json", {
  version: 4,
  boards: { "b-1": { name: "Wall", columnWidthIn: null, createdAt: "" } },
  defaults: {
    "b-1": {
      "1": [
        slot("s-1", 0, { matchBy: "position", positions: [{ name: "Vocals", notesStartsWith: "1" }] }),
        slot("s-2", 1, { matchBy: "position", positions: [{ name: "Vocals", notesStartsWith: "10" }] }),
        slot("s-3", 2, { matchBy: "person", personId: "77" }),
      ],
    },
  },
  overrides: {},
});

const { stageController } = await import("./stage-controller.js");
const { lastRoster } = await import("./last-roster.js");
const { pcoHttp, PcoNotFoundError } = await import("./pco-http.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { pcoLive } = await import("./pco-live.js");

const NOW = Date.parse("2026-11-15T14:00:00Z");
const PLAN = { id: "p-1", title: "Sunday", seriesTitle: null, sortDate: "2026-11-15T15:00:00Z", dates: "Nov 15" };
const member = (id: string, name: string, notes: string) => ({ id, name, personId: `9${id}`, photoUrl: null, teamPositionName: "Vocals", teamName: "Band", status: "C", notes });
// Listed first, so only the exact note finds the other one for "1".
const TEN = member("2", "B. Person", "10");
const ONE = member("1", "A. Person", "1");
const GUEST = { name: "C. Person", photoUrl: "https://example.org/c.jpg" };

const ctl = stageController as unknown as {
  state: Record<string, unknown> & { slotsByView: Record<string, { displayName: string | null }[]> };
  teamMembers: unknown[];
  teamMembersKey: string | null;
  rosterIsSaved: boolean;
  rosterReadWith: unknown;
  currentPlanSortDate: string | null;
  firstRefreshFailedAt: number | null;
  prepTags: { reset(): void };
  personDirectory: { reset(): void };
  pcoAccountSet(changed: boolean): void;
  recomputeResolved(): void;
};
let roster: () => Promise<unknown[]>;
let person: () => Promise<unknown>;
const names = () => ctl.state.slotsByView["display-1"]!.map((s) => s.displayName);
const NAMES = ["A. Person", "B. Person", "C. Person"];
const NONE = [null, null, null];
/** The saves, which the controller starts and does not wait for. */
const saves: Promise<void>[] = [];
for (const name of ["keep", "forget"] as const) {
  const real = lastRoster[name] as (next?: unknown) => Promise<void>;
  lastRoster[name] = (next?: unknown) => {
    const save = real(next);
    saves.push(save);
    return save;
  };
}
/** Until the reads the resolver starts have landed, and every save has; the controller says one that failed. */
const settle = async (): Promise<void> => {
  for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r));
  await Promise.allSettled(saves.splice(0));
};
/** What a new process holds: the plan and the boards from disk, and no roster. */
const restart = (): void => {
  Object.assign(ctl, { teamMembers: [], teamMembersKey: null, rosterIsSaved: false, rosterReadWith: null, currentPlanSortDate: null, firstRefreshFailedAt: null, lastBroadcastSig: null });
  ctl.prepTags.reset();
  ctl.personDirectory.reset();
  ctl.recomputeResolved();
  // Again: resolving asked for the person, which is for the start under test to do.
  ctl.personDirectory.reset();
};
const down = async (): Promise<never> => {
  throw new Error("Planning Center returned 503");
};
const file = (): string => readFileSync(path.join(dir, "last-roster.json"), "utf8");

await stageController.init();
stageController.stopUpdateChecks();
stageController.stopSlotsPruning();
// The account the start sets.
ctl.pcoAccountSet(true);

describe("the names saved before a restart", () => {
  beforeEach(async (context) => {
    const t = context as TestContext;
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    setPcoAccount(pcoHttp, "app", "secret");
    ctl.state = { ...ctl.state, pcoConfigured: true, planMode: "manual", serviceTypeId: "1", planId: "p-1" };
    roster = async () => [TEN, ONE];
    person = async () => GUEST;
    t.mock.method(pcoServicesApi, "listTeamMembers", () => roster());
    t.mock.method(pcoServicesApi, "getPerson", () => person());
    t.mock.method(pcoServicesApi, "listPersonPrepTags", async () => [{ tagName: "Capsule: KSM9", personIds: ["91", "92", "500"] }]);
    t.mock.method(pcoServicesApi, "listServiceTypes", async () => [{ id: "1", name: "Sunday" }]);
    t.mock.method(pcoServicesApi, "listUpcomingPlans", async () => [PLAN]);
    t.mock.method(pcoLive, "listPlanTimes", async () => []);
    t.mock.method(pcoLive, "getServiceEnd", async () => null);
    await lastRoster.forget();
    restart();
    // The run before the restart, which reads and saves.
    await stageController.firstRefresh();
    await settle();
    assert.deepEqual(names(), NAMES);
    restart();
    assert.deepEqual(names(), NONE);
    heard.lines.length = 0;
  });

  it("are shown, and an equal refresh changes no slot", async (t) => {
    assert.equal(await stageController.restoreRoster(), true);
    assert.deepEqual(names(), NAMES);
    assert.deepEqual(heard.matching("[last-roster]"), ["[last-roster] the slots show the 3 names saved at 2026-11-15T14:00:00.000Z until Planning Center answers"]);
    const shown = JSON.stringify(ctl.state.slotsByView);
    assert.match(shown, /KSM9/, "the prep tags are not in the saved names");
    const saved = file();
    // A later read: when it was read is no reason to write.
    t.mock.timers.setTime(NOW + 60_000);
    await stageController.firstRefresh();
    await settle();
    assert.equal(JSON.stringify(ctl.state.slotsByView), shown);
    assert.equal(file(), saved, "an equal roster was written again");
  });

  it("say nothing of a note, and only of the people the slots show", async () => {
    roster = async () => [TEN, { ...ONE, notes: "1 - call before nine" }];
    await stageController.firstRefresh();
    await settle();
    assert.match(file(), /"notes": "1…"/);
    assert.doesNotMatch(file(), /call before/);
    assert.doesNotMatch(file(), /"500"/);
    assert.doesNotMatch(heard.everything(), /[ABC]\. Person/, "a name is on the log");
  });

  it("of a team past the bound are not saved, which is said once", async () => {
    const saved = file();
    roster = async () => Array.from({ length: 1001 }, (_, n) => member(String(n), "A. Person", "1"));
    await stageController.firstRefresh();
    await settle();
    ctl.state = { ...ctl.state, serviceTypeName: "Sunday, later" };
    (stageController as unknown as { broadcast(): void }).broadcast();
    await settle();
    assert.equal(file(), saved);
    assert.equal(heard.matching("[last-roster] could not be saved:").length, 1);
  });

  for (const [what, change] of [
    ["another plan", { planId: "p-2" }],
    ["another service type", { serviceTypeId: "2" }],
  ] as const) {
    it(`are not shown on ${what}`, async () => {
      ctl.state = { ...ctl.state, ...change };
      assert.equal(await stageController.restoreRoster(), false);
      assert.deepEqual(names(), NONE);
    });
  }

  it("are not shown, nor kept, for another account", async () => {
    setPcoAccount(pcoHttp, "another-app", "secret");
    assert.equal(await stageController.restoreRoster(), false);
    assert.deepEqual(names(), NONE);
    await settle();
    assert.equal(file(), "null");
  });

  it("go when the account changes, and a read made with the old one does not bring them back", async () => {
    await stageController.firstRefresh();
    await settle();
    setPcoAccount(pcoHttp, "another-app", "secret");
    ctl.pcoAccountSet(true);
    await settle();
    ctl.state = { ...ctl.state, serviceTypeName: "Sunday again" };
    (stageController as unknown as { broadcast(): void }).broadcast();
    await settle();
    assert.equal(file(), "null");
  });

  it("are shown until the plan's day is over where the app is, not where the server's clock is", async (t) => {
    // Past midnight UTC, still the plan's evening in the app's zone.
    t.mock.timers.setTime(Date.parse("2026-11-16T03:00:00Z"));
    assert.equal(await stageController.restoreRoster(), true);
    restart();
    t.mock.timers.setTime(Date.parse("2026-11-16T06:30:00Z"));
    assert.equal(await stageController.restoreRoster(), false);
    assert.deepEqual(names(), NONE);
  });

  it("are gone for somebody taken off since", async () => {
    let answer!: (gone: null) => void;
    person = () => new Promise((resolve) => (answer = resolve));
    await stageController.restoreRoster();
    assert.deepEqual(names(), NAMES);
    answer(null);
    roster = async () => [TEN];
    await stageController.firstRefresh();
    await settle();
    // "10" begins with "1", so the one left fills both.
    assert.deepEqual(names(), ["B. Person", "B. Person", null]);
  });

  it("are nobody to an automation until Planning Center has answered", async () => {
    await stageController.restoreRoster();
    assert.deepEqual(stageController.getTeamMembers(), []);
    await stageController.firstRefresh();
    assert.equal(stageController.getTeamMembers().length, 2);
  });

  it("stay through a failed refresh, which is still tried again", async () => {
    await stageController.restoreRoster();
    roster = down;
    await stageController.firstRefresh();
    assert.deepEqual(names(), NAMES);
    assert.equal(heard.matching(/trying again every minute/).length, 1);
  });

  it("do not stay for a plan that is not there, which is not asked for again", async () => {
    await stageController.restoreRoster();
    roster = async () => {
      throw new PcoNotFoundError("PCO API error 404");
    };
    await stageController.firstRefresh();
    assert.deepEqual(names().slice(0, 2), [null, null]);
    assert.equal(heard.matching(/trying again every minute/).length, 0);
  });
});
