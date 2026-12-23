// A scan for the next plan that lands after the operator took over.
//
// Auto mode's scan reads every allowed service type's upcoming plans, about 43
// sequential requests on a large account (12.7 s measured). Started without the
// plan it began from, it applied its answer whatever had happened meanwhile: an
// operator who switched to Manual and picked a plan by hand had the pick replaced
// by the scan's, in memory and in settings.json, with the mode still Manual, so
// nothing moved it back and a restart kept it. All three of its starters did it:
// clicking Auto (the background re-selection), the hourly refresh and Refresh now.
//
// Real controller, real settings store on a temp dir. Planning Center's reads
// are faked; the scan's first read is held on a deferred promise while the
// operator acts, then let go. Asserted on what the displays are sent and what
// settings.json holds.

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { within } from "./fixtures/within.js";
import { jsonApi, restorePcoRequest, setPcoAccount, stubPcoRequest } from "./fixtures/pco-request.js";
import type { StageState } from "../types/stage.js";

tempDataDir("scan-overtaken-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { settingsStore } = await import("./settings-store.js");
const { addBroadcastListener } = await import("./broadcaster.js");

// Set up and awaited, never asserted on.
const ctl = stageController as unknown as { state: StageState; reselectInFlight: Promise<void> | null };
const pco = pcoServicesApi as unknown as Record<string, unknown>;
const live = pcoLive as unknown as Record<string, unknown>;
const real = {
  listServiceTypes: pco.listServiceTypes,
  listUpcomingPlans: pco.listUpcomingPlans,
  listRecentPlans: pco.listRecentPlans,
  listTeamMembers: pco.listTeamMembers,
  getServiceEnd: live.getServiceEnd,
};

const HELD = { id: "2001", title: "Followed", seriesTitle: null, sortDate: "2026-12-20T15:00:00Z", dates: "Dec 20" };
const NEXT = { id: "2002", title: "Next by date", seriesTitle: null, sortDate: "2026-12-27T15:00:00Z", dates: "Dec 27" };
const PICK = { id: "2003", title: "Picked by hand", seriesTitle: null, sortDate: "2026-12-31T23:00:00Z", dates: "Dec 31" };

let releaseTypes: () => void = () => {};
let typesAsked: Promise<void> = Promise.resolve();
let lines: string[] = [];
let frames: { planId: string | null; planMode: string }[] = [];
addBroadcastListener((channel, payload) => {
  if (channel !== "stage:state-changed") return;
  const s = payload as StageState;
  frames.push({ planId: s.planId, planMode: s.planMode });
});

before(() => {
  setPcoAccount(pcoHttp, "app", "secret");
  // Calendar, service windows, prep tags: an empty answer, never the network.
  stubPcoRequest(pcoHttp, () => jsonApi([]));
  pco.listUpcomingPlans = async () => [NEXT, PICK];
  // The followed plan is in the past: the manual picker offers it from here.
  pco.listRecentPlans = async () => [HELD];
  pco.listTeamMembers = async () => [];
  live.getServiceEnd = async () => null;
});
after(() => {
  Object.assign(pco, real);
  Object.assign(live, { getServiceEnd: real.getServiceEnd });
  restorePcoRequest(pcoHttp);
  stageController.pauseBackgroundWork();
});

beforeEach(async (t) => {
  lines = captureConsole(t, "log", "warn", "error");
  let asked!: () => void;
  typesAsked = new Promise((r) => (asked = r));
  const gate = new Promise<void>((r) => (releaseTypes = r));
  // Only the scan reads the service types; a pick by hand does not.
  pco.listServiceTypes = async () => {
    asked();
    await gate;
    return [{ id: "1", name: "Sunday" }];
  };
  const followed = { serviceTypeId: "1", serviceTypeName: "Sunday", planId: HELD.id, planTitle: HELD.title, planSeriesTitle: null, planDates: HELD.dates };
  ctl.state = { ...ctl.state, ...followed, pcoConfigured: true, allowedServiceTypeIds: [], planMode: "manual" };
  await settingsStore.patch({ ...followed, planMode: "manual" });
  frames = [];
});

/** The scan is out, held on its first read. In a box: an async function
 *  returning the scan's promise would wait for the scan itself. */
async function scanOut(start: () => Promise<unknown>): Promise<{ scan: Promise<unknown> }> {
  const scan = start();
  await within(typesAsked, "the scan's first read");
  return { scan };
}

async function manualPick(id: string): Promise<void> {
  await within(stageController.setPlanMode("manual"), "the switch to Manual");
  await within(stageController.setPlan(id), `the pick of plan ${id}`);
  assert.equal(stageController.getState().planId, id, "precondition: the pick is applied");
}

async function assertFollows(planId: string, planMode: "auto" | "manual", what: string): Promise<void> {
  const saved = await settingsStore.load();
  const s = stageController.getState();
  assert.deepEqual(frames.at(-1), { planId, planMode }, `${what}: the displays were last sent ${JSON.stringify(frames.at(-1))}; every frame: ${JSON.stringify(frames)}`);
  assert.deepEqual({ planId: s.planId, planMode: s.planMode }, { planId, planMode }, `${what}: a page loading now is served plan ${String(s.planId)}, ${s.planMode}`);
  assert.deepEqual({ planId: saved.planId, planMode: saved.planMode }, { planId, planMode }, `${what}: settings.json holds plan ${String(saved.planId)}, ${saved.planMode}, so a restart follows it`);
}

const DROPPED = /^\[stage-controller\] plan scan from plan (\S+) dropped: the plan or the mode changed while Planning Center was read \(now plan (\S+), (auto|manual) mode\); leaving what was chosen$/;
function assertDropSaid(from: string, now: string, mode: string): void {
  const said = lines.filter((l) => l.startsWith("[stage-controller] plan scan from"));
  assert.equal(said.length, 1, `one line says why the scan did nothing: ${JSON.stringify(said)}`);
  assert.deepEqual(said[0]!.match(DROPPED)?.slice(1), [from, now, mode], said[0]);
}

/** Auto mode as a boot that saved it leaves it, without the scan Auto's click starts. */
async function inAuto(): Promise<void> {
  ctl.state = { ...ctl.state, planMode: "auto" };
  await settingsStore.patch({ planMode: "auto" });
}

const starters: { name: string; start: () => Promise<unknown>; settled: (scan: Promise<unknown>) => Promise<unknown> }[] = [
  {
    name: "clicking Auto (the background re-selection)",
    start: async () => stageController.setPlanMode("auto"),
    settled: async () => ctl.reselectInFlight,
  },
  {
    name: "the hourly refresh",
    start: async () => {
      await inAuto();
      return stageController.refresh(false);
    },
    settled: (scan) => scan,
  },
  {
    name: "Refresh now",
    start: async () => {
      await inAuto();
      return stageController.refresh(true);
    },
    settled: (scan) => scan,
  },
];

for (const starter of starters) {
  describe(`a scan started by ${starter.name}`, () => {
    it("never replaces a plan the operator picked by hand while it ran", async () => {
      const { scan } = await scanOut(starter.start);
      await manualPick(PICK.id);
      releaseTypes();
      await within(Promise.resolve(starter.settled(scan)), "the scan");
      await assertFollows(PICK.id, "manual", "the operator went Manual and picked");
      assertDropSaid(HELD.id, PICK.id, "manual");
    });

    it("leaves the plan it started on when the operator only switched to Manual", async () => {
      const { scan } = await scanOut(starter.start);
      await within(stageController.setPlanMode("manual"), "the switch to Manual");
      releaseTypes();
      await within(Promise.resolve(starter.settled(scan)), "the scan");
      await assertFollows(HELD.id, "manual", "the operator went Manual");
    });

    it("leaves the plan it started on when the operator picked that same plan by hand", async () => {
      const { scan } = await scanOut(starter.start);
      await manualPick(HELD.id);
      releaseTypes();
      await within(Promise.resolve(starter.settled(scan)), "the scan");
      await assertFollows(HELD.id, "manual", "the operator went Manual and picked the plan followed");
    });

    it("moves on when the operator picked by hand and turned Auto back on before it landed", async () => {
      // The scan that started before the pick does nothing; turning Auto on scans
      // again from the picked plan, and that answer is applied.
      const { scan } = await scanOut(starter.start);
      await manualPick(PICK.id);
      await within(stageController.setPlanMode("auto"), "the switch to Auto");
      releaseTypes();
      await within(Promise.resolve(starter.settled(scan)), "the scan");
      await within(Promise.resolve(ctl.reselectInFlight), "the re-selection Auto started");
      await assertFollows(NEXT.id, "auto", "the operator picked, then turned Auto back on");
    });

    it("applies its answer when nobody touched anything", async () => {
      // The control: a scan that never applies would pass every case above.
      const { scan } = await scanOut(starter.start);
      releaseTypes();
      await within(Promise.resolve(starter.settled(scan)), "the scan");
      await assertFollows(NEXT.id, "auto", "nobody touched anything");
    });
  });
}

describe("auto mode's rollover from an ended plan", () => {
  it("still leaves a plan picked by hand while it ran", async () => {
    await inAuto();
    const { scan } = await scanOut(() => stageController.selectGlobalNextPlan({ from: HELD.id }));
    await manualPick(PICK.id);
    releaseTypes();
    await within(scan, "the scan");
    await assertFollows(PICK.id, "manual", "the rollover");
  });
});
