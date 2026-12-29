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
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { recordConsole, type ConsoleRecord } from "./fixtures/console-record.js";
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
let heard: ConsoleRecord;
/** Everything the code logged since the test began, at the levels the old capture read. */
const lines = (): string[] => heard.text("log", "warn", "error");
let frames: { planId: string | null; planMode: string }[] = [];
addBroadcastListener((channel, payload) => {
  if (channel !== "stage:state-changed") return;
  const s = payload as StageState;
  frames.push({ planId: s.planId, planMode: s.planMode });
});

// A refresh also re-reads the service windows from the same upcoming plans; that
// read is not a scan, and would take the gates the scans are held on.
const windows = stageController as unknown as { refreshServiceWindows: () => Promise<void> };
const realWindows = windows.refreshServiceWindows;

before(() => {
  windows.refreshServiceWindows = async () => {};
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
  windows.refreshServiceWindows = realWindows;
  Object.assign(pco, real);
  Object.assign(live, { getServiceEnd: real.getServiceEnd });
  restorePcoRequest(pcoHttp);
  stageController.pauseBackgroundWork();
});

beforeEach(async (t) => {
  heard = recordConsole(t);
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

/** The one line a dropped scan says, with why. */
function assertDropSaid(line: string): void {
  const said = lines().filter((l) => l.startsWith("[stage-controller] plan scan from"));
  assert.deepEqual(said, [line], "one line says why the scan did nothing");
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
      assertDropSaid(`[stage-controller] plan scan from plan ${HELD.id} dropped: auto mode was turned off while Planning Center was read`);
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
  // The rollover is the one scan started by the live tick: the followed plan
  // ended over an hour ago, so it reads that end first, then scans.
  const rollover = ctl as unknown as {
    maybeAutoAdvance: () => Promise<void>;
    autoAdvancedFromPlanId: string | null;
    rolloverRetry: unknown;
  };
  const OVER = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
  async function followEnded(): Promise<void> {
    await inAuto();
    rollover.autoAdvancedFromPlanId = null;
    rollover.rolloverRetry = null;
  }
  afterEach(() => {
    live.getServiceEnd = async () => null;
  });

  it("does not roll over a plan picked by hand while the ended plan's end was read", async () => {
    // What the rollover's own plan check was for: the operator picks before its
    // scan begins. The rollover stops at once, and no scan starts.
    await followEnded();
    // Answered at once: a scan that wrongly starts lands, and shows.
    pco.listServiceTypes = async () => [{ id: "1", name: "Sunday" }];
    const endRead = gate();
    live.getServiceEnd = async () => {
      endRead.ask();
      await endRead.wait;
      return OVER;
    };
    const advancing = rollover.maybeAutoAdvance();
    await within(endRead.asked, "the ended plan's end");
    await within(stageController.setPlan(PICK.id), "the pick, in Auto");
    endRead.release();
    await within(advancing, "the rollover");
    await assertFollows(PICK.id, "auto", "a pick while the rollover read the end");
    assert.deepEqual(lines().filter((l) => l.includes("selectGlobalNextPlan — scanning")), [], "a scan started after the pick");
  });

  for (const first of ["the hourly scan", "the rollover"] as const) {
    it(`follows the rollover (newer) over an older hourly scan when ${first} lands first`, async () => {
      await followEnded();
      live.getServiceEnd = async (_type: string, planId: string) => (planId === HELD.id ? OVER : null);
      let typeReads = 0;
      let bothAsked!: () => void;
      const asked = new Promise<void>((r) => (bothAsked = r));
      pco.listServiceTypes = async () => {
        if (++typeReads === 2) bothAsked();
        return [{ id: "1", name: "Sunday" }];
      };
      // The hourly scan reads first and saw NEXT; the rollover, PICK.
      const reads = [gate(), gate()];
      let n = 0;
      pco.listUpcomingPlans = async () => {
        const i = n++;
        const g = reads[i];
        if (g) {
          g.ask();
          await g.wait;
        }
        return i === 0 ? [NEXT] : [PICK];
      };
      try {
        const hourly = stageController.refresh(false);
        const advancing = rollover.maybeAutoAdvance();
        await within(asked, "both scans");
        await within(Promise.all([reads[0]!.asked, reads[1]!.asked]), "both scans' plan reads");
        const order = first === "the hourly scan" ? [0, 1] : [1, 0];
        const done: Promise<unknown>[] = [hourly, advancing];
        reads[order[0]!]!.release();
        await within(done[order[0]!]!, "the first to land");
        reads[order[1]!]!.release();
        await within(done[order[1]!]!, "the second to land");
        await assertFollows(PICK.id, "auto", `the rollover and an older hourly scan, ${first} first`);
      } finally {
        await restoreReads();
      }
    });
  }
});

// ── Scans that overlap one another ──────────────────────────────────────
//
// The newer scan wins, whichever lands first: the older one's answer is applied
// only while nothing newer has been. Two service types: type 1 answers with
// ONE, type 2 with TWO, sooner, so a scan that still allows type 2 follows TWO.

const ONE = { id: "2002", title: "Type 1's next", seriesTitle: null, sortDate: "2026-12-27T15:00:00Z", dates: "Dec 27" };
const TWO = { id: "3001", title: "Type 2's next, sooner", seriesTitle: null, sortDate: "2026-12-24T15:00:00Z", dates: "Dec 24" };

type Gate = { asked: Promise<void>; ask: () => void; release: () => void; wait: Promise<void> };
function gate(): Gate {
  let release!: () => void;
  let ask!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  const asked = new Promise<void>((r) => (ask = r));
  return { asked, ask, release, wait };
}

/** Each scan's read of type 1, in the order the scans make it, held on its own gate. */
let typeOneReads: Gate[] = [];
async function overlapping(allowed: string[], answers: ((typeId: string) => Promise<typeof ONE[]>) | null = null): Promise<void> {
  const followed = { serviceTypeId: "1", serviceTypeName: "Sunday", planId: HELD.id, planTitle: HELD.title, planSeriesTitle: null, planDates: HELD.dates };
  ctl.state = { ...ctl.state, ...followed, pcoConfigured: true, allowedServiceTypeIds: allowed, planMode: "auto" };
  await settingsStore.patch({ ...followed, planMode: "auto", allowedServiceTypeIds: allowed });
  pco.listServiceTypes = async () => [{ id: "1", name: "Sunday" }, { id: "2", name: "Youth" }];
  typeOneReads = [gate(), gate()];
  let n = 0;
  pco.listUpcomingPlans =
    answers ??
    (async (typeId: string) => {
      if (typeId !== "1") return [TWO];
      const g = typeOneReads[n++];
      if (g) {
        g.ask();
        await g.wait;
      }
      return [ONE];
    });
  frames = [];
}
async function restoreReads(): Promise<void> {
  pco.listUpcomingPlans = async () => [NEXT, PICK];
}

describe("an allowed-service-type change while the hourly refresh is scanning", () => {
  for (const first of ["the hourly scan", "the change's scan"] as const) {
    it(`follows the change's answer when ${first} lands first`, async () => {
      await overlapping(["1", "2"]);
      try {
        const hourly = stageController.refresh(false);
        await within(typeOneReads[0]!.asked, "the hourly scan's read");
        // Youth turned off while the hourly scan, on the old list, is out.
        await within(stageController.setAllowedServiceTypes(["1"]), "the change");
        await within(typeOneReads[1]!.asked, "the change's scan's read");
        const [a, b] = first === "the hourly scan" ? [0, 1] : [1, 0];
        typeOneReads[a]!.release();
        await within(Promise.resolve(a === 0 ? hourly : ctl.reselectInFlight), "the first scan to land");
        typeOneReads[b]!.release();
        await within(Promise.resolve(b === 0 ? hourly : ctl.reselectInFlight), "the second scan to land");
        await within(hourly, "the hourly scan");
        await assertFollows(ONE.id, "auto", `Youth turned off, ${first} landed first`);
        assert.equal(stageController.getState().serviceTypeId, "1");
        if (first === "the change's scan") {
          assertDropSaid(`[stage-controller] plan scan from plan ${HELD.id} dropped: superseded by a newer scan (now plan ${ONE.id})`);
        }
      } finally {
        await restoreReads();
      }
    });
  }
});

describe("Refresh now while the hourly refresh is scanning", () => {
  for (const first of ["the hourly scan", "Refresh now"] as const) {
    it(`follows Refresh now's answer when ${first} lands first`, async () => {
      // Planning Center changed between the two reads: the hourly one saw TWO
      // soonest, Refresh now sees it gone. Type 2 is read first, and held.
      let n = 0;
      const hourlyRead = gate();
      const nowRead = gate();
      await overlapping(["1", "2"], async (typeId: string) => {
        if (typeId === "1") return [ONE];
        const mine = n++;
        const g = mine === 0 ? hourlyRead : nowRead;
        g.ask();
        await g.wait;
        return mine === 0 ? [TWO] : [];
      });
      pco.listServiceTypes = async () => [{ id: "2", name: "Youth" }, { id: "1", name: "Sunday" }];
      try {
        const hourly = stageController.refresh(false);
        await within(hourlyRead.asked, "the hourly scan's read");
        const now = stageController.refresh(true);
        await within(nowRead.asked, "Refresh now's read");
        const order = first === "the hourly scan" ? [hourlyRead, nowRead] : [nowRead, hourlyRead];
        const done = first === "the hourly scan" ? [hourly, now] : [now, hourly];
        order[0]!.release();
        await within(done[0]!, "the first scan to land");
        order[1]!.release();
        await within(done[1]!, "the second scan to land");
        await assertFollows(ONE.id, "auto", `${first} landed first`);
      } finally {
        await restoreReads();
      }
    });
  }

  for (const first of ["the hourly scan", "Refresh now's failure"] as const) {
    it(`a Refresh now that fails leaves the hourly scan's answer applied, when ${first} lands first`, async () => {
      // The decided rule: only a newer scan that APPLIED supersedes an older one.
      // A newer one that fails applies nothing, so the older answer stands rather
      // than leaving the screens on the plan both scans meant to move off.
      let n = 0;
      const hourlyRead = gate();
      const nowRead = gate();
      await overlapping(["1"], async (typeId: string) => {
        const mine = n++;
        const g = mine === 0 ? hourlyRead : nowRead;
        g.ask();
        await g.wait;
        if (mine > 0) throw new Error("Planning Center answered 503");
        return typeId === "1" ? [ONE] : [];
      });
      try {
        const hourly = stageController.refresh(false);
        await within(hourlyRead.asked, "the hourly scan's read");
        const now = stageController.refresh(true);
        await within(nowRead.asked, "Refresh now's read");
        if (first === "the hourly scan") {
          hourlyRead.release();
          await within(hourly, "the hourly scan");
          nowRead.release();
          await assert.rejects(within(now, "Refresh now"), /could not read the upcoming plans/);
        } else {
          nowRead.release();
          await assert.rejects(within(now, "Refresh now"), /could not read the upcoming plans/);
          hourlyRead.release();
          await within(hourly, "the hourly scan");
        }
        await assertFollows(ONE.id, "auto", `Refresh now failed, ${first} landed first`);
      } finally {
        await restoreReads();
      }
    });
  }
});

describe("a pick by hand in Auto mode beside a scan", () => {
  it("is followed when the scan, started first, lands before the pick's lookup answers", async () => {
    // The other order (the scan landing after the pick) is each starter's first case above.
    await inAuto();
    const pickRead = gate();
    let n = 0;
    pco.listUpcomingPlans = async () => {
      if (n++ === 0) {
        pickRead.ask();
        await pickRead.wait;
      }
      return [NEXT, PICK];
    };
    try {
      const { scan } = await scanOut(() => stageController.refresh(false));
      const picking = stageController.setPlan(PICK.id);
      releaseTypes();
      await within(pickRead.asked, "the pick's lookup");
      await within(scan, "the scan");
      assert.equal(stageController.getState().planId, NEXT.id, "precondition: the scan applied first");
      pickRead.release();
      await within(picking, "the pick");
      await assertFollows(PICK.id, "auto", "the pick answered after the scan landed");
    } finally {
      await restoreReads();
    }
  });
});

describe("a scan superseded half-way through moving to another service type", () => {
  it("never leaves Auto mode following no plan", async (t) => {
    // The hourly scan (Youth still allowed) moves to type 2, which follows no plan
    // until its plan lands; while it saves that, Youth is turned off and the
    // change's scan applies type 1's plan. The hourly scan then stops, and must
    // not leave the type it half-applied with no plan.
    await overlapping(["1", "2"]);
    const real = settingsStore.patch.bind(settingsStore);
    const typeTwoSaved = gate();
    t.mock.method(settingsStore, "patch", (p: Parameters<typeof real>[0]) => {
      const written = real(p);
      if (p.serviceTypeId !== "2") return written;
      // Written in its turn; the scan that asked waits to hear so.
      typeTwoSaved.ask();
      return typeTwoSaved.wait.then(() => written);
    });
    try {
      const hourly = stageController.refresh(false);
      typeOneReads[0]!.release();
      await within(typeTwoSaved.asked, "the hourly scan's move to type 2");
      typeOneReads[1]!.release();
      await within(stageController.setAllowedServiceTypes(["1"]), "the change");
      await within(Promise.resolve(ctl.reselectInFlight), "the change's scan");
      typeTwoSaved.release();
      await within(hourly, "the hourly scan");
      await assertFollows(ONE.id, "auto", "the hourly scan was superseded mid-move");
      assert.equal(stageController.getState().serviceTypeId, "1");
      assert.equal((await settingsStore.load()).serviceTypeId, "1");
    } finally {
      await restoreReads();
    }
  });
});

// ── A pick whose service type a scan moves while the pick is looked up ──
//
// The pick wins (a hand pick is not replaced by a scan that started before it
// applied, and this one applies last), and it is a plan of the type it was
// looked up in: that type comes back with it. Never a plan of one type followed
// under another, in memory, on any display, or in settings.json.

const TYPE_TWO_PLAN = { id: "3001", title: "Type 2's next", seriesTitle: null, sortDate: "2026-12-23T15:00:00Z", dates: "Dec 23" };
let typedFrames: { t: string | null; p: string | null }[] = [];
addBroadcastListener((channel, payload) => {
  if (channel !== "stage:state-changed") return;
  const s = payload as StageState;
  typedFrames.push({ t: s.serviceTypeId, p: s.planId });
});

describe("a pick looked up in type 1 while a scan moves to type 2", () => {
  /** Type 1's first upcoming read (the pick's lookup) is held; everything else answers. */
  async function pickTypeOne(): Promise<Gate> {
    await overlapping(["1", "2"]);
    const lookup = gate();
    let n = 0;
    pco.listUpcomingPlans = async (typeId: string) => {
      if (typeId === "2") return [TYPE_TWO_PLAN];
      if (n++ === 0) {
        lookup.ask();
        await lookup.wait;
      }
      return [NEXT, PICK];
    };
    typedFrames = [];
    return lookup;
  }
  const typeOfPlan = (p: string | null): string | null => (p === null ? null : p.startsWith("3") ? "2" : "1");
  function assertNeverCrossed(): void {
    const crossed = typedFrames.filter((f) => f.p !== null && typeOfPlan(f.p) !== f.t);
    assert.deepEqual(crossed, [], `a display was sent a plan under another type: ${JSON.stringify(typedFrames)}`);
  }
  async function assertTyped(t: string, p: string, what: string): Promise<void> {
    const s = stageController.getState();
    const saved = await settingsStore.load();
    assert.deepEqual({ t: s.serviceTypeId, p: s.planId }, { t, p }, `${what}: following ${s.serviceTypeId}:${s.planId}; ${JSON.stringify(lines().filter((l) => l.includes("dropped") || l.includes("puts back")))}`);
    assert.deepEqual({ t: saved.serviceTypeId, p: saved.planId }, { t, p }, `${what}: settings.json holds ${saved.serviceTypeId}:${saved.planId}`);
    assert.deepEqual(typedFrames.at(-1), { t, p }, `${what}: the displays were last sent ${JSON.stringify(typedFrames.at(-1))}`);
    assertNeverCrossed();
  }

  for (const how of ["setPlan", "Next plan"] as const) {
    const choose = () => (how === "setPlan" ? stageController.setPlan(PICK.id) : stageController.selectNextPlan());
    // Next after the followed plan (HELD, not in the upcoming list) is the first.
    const chosen = how === "setPlan" ? PICK.id : NEXT.id;

    it(`${how}: the scan lands first, then the pick: the pick is followed, with its own type`, async () => {
      const lookup = await pickTypeOne();
      try {
        const picking = choose();
        await within(lookup.asked, "the pick's lookup");
        await within(stageController.selectGlobalNextPlan(), "the scan to type 2");
        assert.deepEqual({ t: stageController.getState().serviceTypeId, p: stageController.getState().planId }, { t: "2", p: TYPE_TWO_PLAN.id }, "precondition: the scan moved to type 2");
        lookup.release();
        await within(picking, "the pick");
        await assertTyped("1", chosen, `${how} after the scan landed`);
        assert.ok(lines().some((l) => l === `[stage-controller] ${how === "setPlan" ? `setPlan ${PICK.id}` : "selectNextPlan"} puts back its service type 1: a scan moved to 2 while it read Planning Center`), JSON.stringify(lines()));
      } finally {
        await restoreReads();
      }
    });

    it(`${how}: the pick lands first, then the scan: the scan (newer) is followed, with its own type`, async () => {
      const lookup = await pickTypeOne();
      const scanRead = gate();
      const held = pco.listUpcomingPlans as (t: string) => Promise<unknown>;
      pco.listUpcomingPlans = async (typeId: string) => {
        if (typeId === "2") {
          scanRead.ask();
          await scanRead.wait;
        }
        return held(typeId);
      };
      try {
        const picking = choose();
        await within(lookup.asked, "the pick's lookup");
        const scan = stageController.selectGlobalNextPlan();
        await within(scanRead.asked, "the scan's read of type 2");
        lookup.release();
        await within(picking, "the pick");
        assert.deepEqual({ t: stageController.getState().serviceTypeId, p: stageController.getState().planId }, { t: "1", p: chosen }, "precondition: the pick applied");
        scanRead.release();
        await within(scan, "the scan");
        await assertTyped("2", TYPE_TWO_PLAN.id, `${how} before the scan landed`);
      } finally {
        await restoreReads();
      }
    });
  }

  /** Hold the caller of the first settings save that names type 1 (a pick
   *  bringing its type back), faithful to the write queue: the write lands in
   *  call order, only the caller hears late. */
  function holdTypeOneSave(t: { mock: { method: (o: object, m: string, f: unknown) => unknown } }): Gate {
    const real = settingsStore.patch.bind(settingsStore);
    const held = gate();
    let once = false;
    t.mock.method(settingsStore, "patch", async (p: Parameters<typeof real>[0]) => {
      const written = real(p);
      if (p.serviceTypeId === "1" && !once) {
        once = true;
        held.ask();
        await held.wait;
      }
      return written;
    });
    return held;
  }
  /** A scan started now, held on its read of the service types. */
  function newerScan(): { scan: Promise<unknown>; out: Promise<void>; release: () => void } {
    const types = gate();
    pco.listServiceTypes = async () => {
      types.ask();
      await types.wait;
      return [{ id: "1", name: "Sunday" }, { id: "2", name: "Youth" }];
    };
    const scan = stageController.selectGlobalNextPlan();
    return { scan, out: types.asked, release: types.release };
  }
  async function assertWhole(t: string, p: string | null, what: string): Promise<void> {
    const s = stageController.getState();
    const saved = await settingsStore.load();
    assert.deepEqual({ t: s.serviceTypeId, p: s.planId }, { t, p }, `${what}: memory follows ${s.serviceTypeId}:${s.planId}`);
    assert.deepEqual(typedFrames.at(-1), { t, p }, `${what}: the displays were last sent ${JSON.stringify(typedFrames.at(-1))}`);
    assert.deepEqual({ t: saved.serviceTypeId, p: saved.planId }, { t, p }, `${what}: settings.json holds ${saved.serviceTypeId}:${saved.planId}`);
    assertNeverCrossed();
  }

  for (const how of ["setPlan", "Next plan"] as const) {
    const older = () => (how === "setPlan" ? stageController.setPlan(PICK.id) : stageController.selectNextPlan());
    const newerPick = how === "setPlan" ? NEXT.id : PICK.id;

    it(`${how}: a newer scan that lands while the pick saves its type back is followed whole`, async (t) => {
      const lookup = await pickTypeOne();
      try {
        const picking = older();
        await within(lookup.asked, "the pick's lookup");
        await within(stageController.selectGlobalNextPlan(), "the first scan, to type 2");
        const s2 = newerScan();
        await within(s2.out, "the newer scan");
        pco.listServiceTypes = async () => [{ id: "1", name: "Sunday" }, { id: "2", name: "Youth" }];
        const save = holdTypeOneSave(t);
        lookup.release();
        await within(save.asked, "the pick's save of its type");
        s2.release();
        await within(s2.scan, "the newer scan");
        save.release();
        await within(picking, "the pick");
        await assertWhole("2", TYPE_TWO_PLAN.id, `${how} overtaken by a newer scan mid-save`);
      } finally {
        await restoreReads();
      }
    });

    it(`${how}: a newer pick that lands while the older pick saves its type back stays`, async (t) => {
      const lookup = await pickTypeOne();
      try {
        const picking = older();
        await within(lookup.asked, "the pick's lookup");
        await within(stageController.selectGlobalNextPlan(), "the scan, to type 2");
        const save = holdTypeOneSave(t);
        lookup.release();
        await within(save.asked, "the older pick's save of its type");
        await within(stageController.setPlan(newerPick), "the newer pick");
        save.release();
        await within(picking, "the older pick");
        await assertWhole("1", newerPick, `${how} overtaken by a newer pick mid-save`);
      } finally {
        await restoreReads();
      }
    });
  }

  it("Next plan to no plan: a newer scan that lands while it saves its type back is followed whole", async (t) => {
    await overlapping(["1", "2"]);
    // Type 1 has no upcoming plans; Next plan's look-up of it is held.
    const lookup = gate();
    let n = 0;
    pco.listUpcomingPlans = async (typeId: string) => {
      if (typeId === "2") return [TYPE_TWO_PLAN];
      if (n++ === 0) {
        lookup.ask();
        await lookup.wait;
      }
      return [];
    };
    typedFrames = [];
    try {
      const next = stageController.selectNextPlan();
      await within(lookup.asked, "Next plan's lookup");
      await within(stageController.selectGlobalNextPlan(), "the first scan, to type 2");
      const s2 = newerScan();
      await within(s2.out, "the newer scan");
      pco.listServiceTypes = async () => [{ id: "1", name: "Sunday" }, { id: "2", name: "Youth" }];
      const save = holdTypeOneSave(t);
      lookup.release();
      await within(save.asked, "Next plan's save of type 1 with no plan");
      s2.release();
      await within(s2.scan, "the newer scan");
      save.release();
      await within(next, "Next plan");
      await assertWhole("2", TYPE_TWO_PLAN.id, "Next plan to no plan overtaken by a newer scan mid-save");
    } finally {
      await restoreReads();
    }
  });

  it("a pick of a service type turned off while it was looked up is followed, and Auto's next scan moves off it", async () => {
    // A decision on record: a pick, like any plan picked by hand, ignores the
    // allowed list; it is Auto's next scan that keeps to it.
    const lookup = await pickTypeOne();
    try {
      const picking = stageController.setPlan(PICK.id);
      await within(lookup.asked, "the pick's lookup");
      await within(stageController.setAllowedServiceTypes(["2"]), "type 1 turned off");
      await within(Promise.resolve(ctl.reselectInFlight), "the scan the change starts");
      lookup.release();
      await within(picking, "the pick");
      await assertTyped("1", PICK.id, "the pick of a type turned off");
      await within(stageController.refresh(false), "Auto's next scan");
      await assertTyped("2", TYPE_TWO_PLAN.id, "Auto's next scan after the pick");
    } finally {
      await restoreReads();
    }
  });

  it("a pick whose save fails is followed and shown, said as failed, and settings.json keeps one whole choice", async (t) => {
    // The type and plan are one write: a failed save leaves settings.json on the
    // scan's type AND plan (a restart follows that pair), while memory and every
    // display show the pick, and the caller hears it failed.
    const lookup = await pickTypeOne();
    try {
      const picking = stageController.setPlan(PICK.id);
      await within(lookup.asked, "the pick's lookup");
      await within(stageController.selectGlobalNextPlan(), "the scan to type 2");
      const real = settingsStore.patch.bind(settingsStore);
      t.mock.method(settingsStore, "patch", (p: Parameters<typeof real>[0]) =>
        p.planId === PICK.id ? Promise.reject(new Error("ENOSPC: no space left on device")) : real(p),
      );
      typedFrames = [];
      lookup.release();
      await assert.rejects(within(picking, "the pick"), /ENOSPC/);
      t.mock.restoreAll();
      const s = stageController.getState();
      const saved = await settingsStore.load();
      assert.deepEqual({ t: s.serviceTypeId, p: s.planId }, { t: "1", p: PICK.id }, "memory follows the pick");
      assert.deepEqual(typedFrames.at(-1), { t: "1", p: PICK.id }, `the displays were not shown what memory follows: ${JSON.stringify(typedFrames)}`);
      assert.deepEqual({ t: saved.serviceTypeId, p: saved.planId }, { t: "2", p: TYPE_TWO_PLAN.id }, "settings.json holds one whole choice, the scan's");
      assert.ok(lines().some((l) => l.startsWith(`[stage-controller] followed, but settings.json could not record it, so a restart follows what it holds: plan ${PICK.id}`)), JSON.stringify(lines()));
      assertNeverCrossed();
    } finally {
      await restoreReads();
    }
  });
});

// ── An operator's choice made in Auto, beside a scan already running ────
//
// Every case above that picks switches to Manual first, and Manual alone stops
// the scan: these stay in Auto, so only the choice itself can set the scan aside.

describe("an operator's choice in Auto while a scan runs", () => {
  /** Hold the caller of the first settings save naming type 2; the write lands in call order. */
  function holdTypeTwoSave(t: { mock: { method: (o: object, m: string, f: unknown) => unknown } }): Gate {
    const real = settingsStore.patch.bind(settingsStore);
    const held = gate();
    let once = false;
    t.mock.method(settingsStore, "patch", async (p: Parameters<typeof real>[0]) => {
      const written = real(p);
      if (p.serviceTypeId === "2" && !once) {
        once = true;
        held.ask();
        await held.wait;
      }
      return written;
    });
    return held;
  }

  it("a plan picked by hand stays when the scan lands after it", async () => {
    await inAuto();
    const { scan } = await scanOut(() => stageController.selectGlobalNextPlan());
    await within(stageController.setPlan(PICK.id), "the pick, in Auto");
    releaseTypes();
    await within(scan, "the scan");
    await assertFollows(PICK.id, "auto", "a pick in Auto, then the older scan landed");
  });

  it("Next plan stays when the scan lands after it", async () => {
    // Followed: NEXT, so Next plan moves to PICK and the scan would move back.
    await inAuto();
    ctl.state = { ...ctl.state, planId: NEXT.id, planTitle: NEXT.title, planDates: NEXT.dates };
    await settingsStore.patch({ planId: NEXT.id, planTitle: NEXT.title, planDates: NEXT.dates });
    const { scan } = await scanOut(() => stageController.selectGlobalNextPlan());
    await within(stageController.selectNextPlan(), "Next plan, in Auto");
    assert.equal(stageController.getState().planId, PICK.id, "precondition: Next plan moved on");
    releaseTypes();
    await within(scan, "the scan");
    await assertFollows(PICK.id, "auto", "Next plan in Auto, then the older scan landed");
  });

  it("a service type picked by hand stays when the scan lands after it", async (t) => {
    // The scan (types 1 and 2) wants type 1's plan. The operator picks type 2,
    // which applies with its own nearest plan (its save held), and the scan
    // lands meanwhile.
    const LATER_TWO = { ...TYPE_TWO_PLAN, sortDate: "2027-01-10T15:00:00Z", dates: "Jan 10" };
    await inAuto();
    let typeReads = 0;
    let releaseScanTypes!: () => void;
    const scanTypesHeld = new Promise<void>((r) => (releaseScanTypes = r));
    let scanAsked!: () => void;
    const scanOutNow = new Promise<void>((r) => (scanAsked = r));
    pco.listServiceTypes = async () => {
      if (typeReads++ === 0) {
        scanAsked();
        await scanTypesHeld;
      }
      return [{ id: "1", name: "Sunday" }, { id: "2", name: "Youth" }];
    };
    pco.listUpcomingPlans = async (typeId: string) => (typeId === "2" ? [LATER_TWO] : [NEXT, PICK]);
    try {
      const scan = stageController.selectGlobalNextPlan();
      await within(scanOutNow, "the scan's first read");
      const save = holdTypeTwoSave(t);
      const picking = stageController.setServiceType("2");
      await within(save.asked, "the service type's save");
      releaseScanTypes();
      await within(scan, "the scan");
      const s = stageController.getState();
      assert.deepEqual({ t: s.serviceTypeId, p: s.planId }, { t: "2", p: LATER_TWO.id }, `the older scan replaced the service type picked by hand: following ${s.serviceTypeId}:${s.planId}`);
      save.release();
      await within(picking, "the service type pick");
      assert.deepEqual({ t: stageController.getState().serviceTypeId, p: stageController.getState().planId }, { t: "2", p: LATER_TWO.id });
    } finally {
      await restoreReads();
    }
  });
});
