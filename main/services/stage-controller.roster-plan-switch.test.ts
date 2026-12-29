// A roster read that settles after the followed plan moved on.
//
// The plan moves while a roster read is out: the operator picks another plan, or
// auto mode rolls over, and inside a service window the roster tick fires every
// minute, so the two overlap by design. A late SUCCESS was already dropped; a late
// FAILURE went on to blank the roster of the plan now followed, so every display
// was sent the new plan with no names or photos on its mic slots. Inside a window
// the next good tick healed it (unless it failed too: nothing was remembered);
// outside one it stayed blank until the plan refresh, an hour by default.
//
// Every case drives the real controller, with a real slots screen on a real board,
// and asserts on what the displays are SENT (stage:state-changed frames) and what
// settings.json holds. Only Planning Center is faked: each roster read is a
// deferred promise the test settles, so the order is chosen, never timed.

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { recordConsole, type ConsoleRecord } from "./fixtures/console-record.js";
import { within } from "./fixtures/within.js";
import { jsonApi, restorePcoRequest, setPcoAccount, stubPcoRequest } from "./fixtures/pco-request.js";
import type { Slot, StageState, TeamMemberDTO } from "../types/stage.js";

tempDataDir("roster-plan-switch-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { settingsStore } = await import("./settings-store.js");
const { addBroadcastListener } = await import("./broadcaster.js");
const { serviceWindow, DEFAULT_RECONNECT_SCHEDULE } = await import("./service-window.js");

// Driven, never asserted on: the tick is what the minute timer calls, and the
// state is set up the way a boot that followed plan A leaves it.
const ctl = stageController as unknown as {
  state: StageState;
  rosterRefreshTick: () => Promise<void>;
};
const pco = pcoServicesApi as unknown as Record<string, unknown>;
const real = { listTeamMembers: pco.listTeamMembers, listUpcomingPlans: pco.listUpcomingPlans, listRecentPlans: pco.listRecentPlans, listServiceTypes: pco.listServiceTypes };

const MIN = 60_000;
const TYPE = "1001";
const A = "2001";
const B = "2002";
const plan = (id: string) => ({ id, title: `Plan ${id}`, seriesTitle: null, sortDate: `2026-12-27T15:00:00Z`, dates: "Dec 27" });

function person(id: string, name: string): TeamMemberDTO {
  return { id, personId: id, name, photoUrl: `https://example.invalid/${id}.jpg`, teamPositionName: "Vocals", teamName: "Band", status: "C", notes: null };
}
const PERSON_A = person("31", "Person A");
const PERSON_B = person("32", "Person B");
const PHOTO_B = "https://example.invalid/32.jpg";

/** One mic slot filled by whoever sings in the plan followed. */
const VOCALS = {
  id: "s1",
  channel: "01",
  order: 0,
  link: { kind: "pco", matchBy: "position", positions: [{ name: "Vocals", notesStartsWith: null }] },
  deviceBinding: null,
  device: { status: "none", rf: null, battery: null, freq: null, audioLevel: null, charge: null, iemCharge: null, label: null, iemLabel: null },
} as unknown as Slot;

/** Each roster read Planning Center was asked for, held until the test settles it. */
type Read = { plan: string; ok: (members: TeamMemberDTO[]) => void; fail: (err: Error) => void };
let reads: Read[] = [];
let readWaiters: (() => void)[] = [];

/** Plans whose roster reads answer at once rather than being held. */
let answered = new Map<string, TeamMemberDTO[]>();
const heldRoster = (_type: string, planId: string): Promise<TeamMemberDTO[]> =>
  new Promise<TeamMemberDTO[]>((ok, fail) => {
    const now = answered.get(planId);
    if (now) return ok(now);
    reads.push({ plan: planId, ok, fail });
    for (const w of readWaiters.splice(0)) w();
  });

function rosterRead(planId: string, nth = 1): Promise<Read> {
  const found = (): Read | undefined => reads.filter((r) => r.plan === planId)[nth - 1];
  return within(
    new Promise<Read>((resolve) => {
      const check = (): void => {
        const r = found();
        if (r) resolve(r);
        else readWaiters.push(check);
      };
      check();
    }),
    `roster read ${nth} of plan ${planId}`,
  );
}

/** What a display is sent for the one mic slot, frame by frame. */
type Shown = { planId: string | null; name: string | null; photo: string | null };
let frames: Shown[] = [];
/** The channels of the mic slots each frame put on the screen. */
let boards: string[][] = [];
let viewId = "";
addBroadcastListener((channel, payload) => {
  if (channel !== "stage:state-changed") return;
  frames.push(shownOf(payload as StageState));
  boards.push(channelsOf(payload as StageState));
});
const channelsOf = (s: StageState): string[] => (s.slotsByView[viewId] ?? []).map((slot) => slot.channel);
/** The photo without the crop the resolver asks Planning Center for. */
function shownOf(s: StageState): Shown {
  const slot = s.slotsByView[viewId]?.[0];
  return { planId: s.planId, name: slot?.displayName ?? null, photo: slot?.photoUrl?.split("?")[0] ?? null };
}
const shownNow = (): Shown => shownOf(stageController.getState());

function inWindow(yes: boolean): void {
  const now = Date.now();
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  serviceWindow.setWindows(yes ? [{ open: now - 30 * MIN, close: now + 240 * MIN }] : []);
}

before(async () => {
  setPcoAccount(pcoHttp, "app", "secret");
  // Prep tags, and anything else not stubbed below: an empty answer, never the network.
  stubPcoRequest(pcoHttp, () => jsonApi([]));
  pco.listUpcomingPlans = async () => [plan(A), plan(B)];
  pco.listRecentPlans = async () => [];
  pco.listTeamMembers = heldRoster;
  // Manual: nothing in this file starts a scan for the next plan.
  await stageController.setPlanMode("manual");
  ctl.state = { ...ctl.state, pcoConfigured: true, serviceTypeId: TYPE, serviceTypeName: "Sunday", planId: null };
  viewId = (await stageController.createView("Stage left", "slots")).views.at(-1)!.id;
  await stageController.setViewSlots(viewId, [VOCALS], { kind: "default", serviceTypeId: TYPE });
});

after(() => {
  Object.assign(pco, real);
  restorePcoRequest(pcoHttp);
  stageController.pauseBackgroundWork();
  serviceWindow.setWindows([]);
});

/** Follow plan A, its roster on screen, through the operator's own pick. */
async function followA(): Promise<void> {
  const picking = stageController.setPlan(A);
  (await rosterRead(A)).ok([PERSON_A]);
  await picking;
  assert.equal(shownNow().name, "Person A", "precondition: plan A's vocalist is on screen");
}

let heard: ConsoleRecord;
/** Everything the code logged since the test began, at the levels the old capture read. */
const lines = (): string[] => heard.text("log", "warn", "error");
beforeEach(async (t) => {
  heard = recordConsole(t);
  reads = [];
  readWaiters = [];
  answered = new Map();
  frames = [];
  stubPcoRequest(pcoHttp, () => jsonApi([]));
  ctl.state = { ...ctl.state, planId: null };
  inWindow(false);
  await followA();
  reads = [];
  frames = [];
  boards = [];
});

// A test that fails part-way leaves its reads out, and a tick still out holds
// every later tick off: settle them so one failure does not cascade.
afterEach(async () => {
  for (const r of reads) r.fail(new Error("settled by the test's teardown"));
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
});

/** The tick for plan A is out; the operator picks plan B, whose roster loads. */
async function tickForAThenPickB(): Promise<{ tick: Promise<void>; a: Read }> {
  inWindow(true);
  const tick = ctl.rosterRefreshTick();
  const a = await rosterRead(A);
  const picking = stageController.setPlan(B);
  (await rosterRead(B)).ok([PERSON_B]);
  await picking;
  assert.deepEqual(shownNow(), { planId: B, name: "Person B", photo: PHOTO_B }, "precondition: plan B's vocalist is on screen");
  return { tick, a };
}

async function assertBShown(what: string): Promise<void> {
  const last = frames.at(-1);
  assert.deepEqual(last, { planId: B, name: "Person B", photo: PHOTO_B }, `${what}: the displays were last sent ${JSON.stringify(last)}; every frame: ${JSON.stringify(frames)}`);
  assert.deepEqual(shownNow(), { planId: B, name: "Person B", photo: PHOTO_B }, `${what}: a page loading now is served ${JSON.stringify(shownNow())}`);
  assert.equal((await settingsStore.load()).planId, B, `${what}: settings.json does not follow plan B`);
}

describe("a roster read for the plan just left", () => {
  it("failing after plan B's roster loaded leaves plan B's names on every display", async () => {
    const { tick, a } = await tickForAThenPickB();
    a.fail(new Error("Planning Center answered 503"));
    await within(tick, "the roster tick");
    await assertBShown("plan A's read failed after plan B loaded");
    // Dropped, but not silent: an outage during a switch still reaches /log.
    assert.deepEqual(lines().filter((l) => l.includes("changed mid-window")), [], "the dropped read was reported as a roster change");
    const said = lines().filter((l) => l.includes("discarding"));
    assert.equal(said.length, 1, JSON.stringify(said));
    assert.ok(
      said[0]!.startsWith(`[stage-controller] discarding a failed roster read for a plan that is no longer selected: ${TYPE}:${A} Error: Planning Center answered 503`),
      said[0],
    );
  });

  it("failing before plan B's roster loads never sends plan B blank or with plan A's names", async () => {
    inWindow(true);
    const tick = ctl.rosterRefreshTick();
    const a = await rosterRead(A);
    const picking = stageController.setPlan(B);
    const b = await rosterRead(B);
    a.fail(new Error("Planning Center answered 503"));
    await within(tick, "the roster tick");
    b.ok([PERSON_B]);
    await within(picking, "the pick of plan B");
    await assertBShown("plan A's read failed before plan B loaded");
    const wrong = frames.filter((f) => f.planId === B && f.name !== "Person B");
    assert.deepEqual(wrong, [], "a display was sent plan B with another plan's names, or none");
  });

  it("succeeding after plan B's roster loaded is dropped, not shown on plan B", async () => {
    const { tick, a } = await tickForAThenPickB();
    a.ok([PERSON_A]);
    await within(tick, "the roster tick");
    await assertBShown("plan A's read succeeded late");
    // The tick read plan A's roster, which was dropped: it changed nothing, so it says nothing changed.
    assert.deepEqual(lines().filter((l) => l.includes("changed mid-window")), [], "the dropped read was reported as a roster change");
    // Plan A's roster equals what the tick started from, so nothing is re-sent
    // whether or not it was kept: the next re-resolve (any one) shows which.
    stageController.setConnectionNames(new Map());
    await assertBShown("plan A's read succeeded late, after the next re-resolve");
  });

  it("failing at Planning Center's door, through the real roster read, leaves plan B's names", async () => {
    pco.listTeamMembers = real.listTeamMembers;
    pcoServicesApi.clearCache();
    let failA!: () => void;
    const aHeld = new Promise<void>((r) => (failA = r));
    let aAsked!: () => void;
    const aOut = new Promise<void>((r) => (aAsked = r));
    stubPcoRequest(pcoHttp, async (url) => {
      if (url.includes(`/plans/${A}/team_members`)) {
        aAsked();
        await aHeld;
        throw new Error("Planning Center answered 503");
      }
      if (url.includes(`/plans/${B}/team_members`)) {
        return jsonApi([
          { type: "PlanPerson", id: "32", attributes: { name: "Person B", status: "C", team_position_name: "Vocals", notes: null, photo_thumbnail: PHOTO_B }, relationships: { person: { data: { type: "Person", id: "32" } } } },
        ]);
      }
      return jsonApi([]);
    });
    try {
      inWindow(true);
      const tick = ctl.rosterRefreshTick();
      await within(aOut, "plan A's roster request");
      await within(stageController.setPlan(B), "the pick of plan B");
      const bShown = shownNow();
      assert.equal(bShown.name, "Person B", "precondition: plan B's roster read through the real request");
      failA();
      await within(tick, "the roster tick");
      assert.deepEqual(frames.at(-1), bShown, `the displays were last sent ${JSON.stringify(frames.at(-1))}`);
      assert.deepEqual(shownNow(), bShown);
    } finally {
      pco.listTeamMembers = heldRoster;
      pcoServicesApi.clearCache();
    }
  });

  it("failing after the operator's own pick of B, away from any service, leaves plan B's names", async () => {
    // Outside a window nothing re-reads the roster for an hour: this one has to hold.
    ctl.state = { ...ctl.state, planId: null };
    const pickA = stageController.setPlan(A);
    const a = await rosterRead(A);
    const pickB = stageController.setPlan(B);
    (await rosterRead(B)).ok([PERSON_B]);
    await within(pickB, "the pick of plan B");
    a.fail(new Error("Planning Center answered 503"));
    await within(pickA, "the pick of plan A");
    await assertBShown("plan A's read failed after the pick of plan B");
  });
});

describe("a roster read for the plan still followed", () => {
  it("failing keeps the names it had (the read is not proof nobody is scheduled)", async () => {
    inWindow(true);
    const tick = ctl.rosterRefreshTick();
    (await rosterRead(A)).fail(new Error("Planning Center answered 503"));
    await within(tick, "the roster tick");
    assert.equal(shownNow().name, "Person A");
    assert.ok(frames.every((f) => f.name === "Person A"), JSON.stringify(frames));
  });

  it("failing with no roster of its own remembered still shows nobody, as before", async () => {
    // Plan B picked while its read fails: the roster held is plan A's, which is
    // worse than nothing on plan B's slots.
    const picking = stageController.setPlan(B);
    (await rosterRead(B)).fail(new Error("Planning Center answered 503"));
    await within(picking, "the pick of plan B");
    assert.deepEqual(shownNow(), { planId: B, name: null, photo: null });
    assert.deepEqual(frames.at(-1), { planId: B, name: null, photo: null });
  });
});

describe("plan A's own board, saved for it alone", () => {
  // The screen shows a different board on plan A: a pick of A that is still
  // reading its roster when the operator moves on to B must not put it up.
  const A_ONLY = { ...VOCALS, id: "s7", channel: "07" } as Slot;
  before(async () => {
    await stageController.setViewSlots(viewId, [A_ONLY], { kind: "plan", planId: A, serviceTypeId: TYPE });
  });
  after(async () => {
    await stageController.clearSlotsOverride("view", viewId, A);
  });

  for (const outcome of ["succeeds", "fails"] as const) {
    it(`stays off the screen when plan A's roster read ${outcome} after the pick of plan B`, async () => {
      ctl.state = { ...ctl.state, planId: null };
      const pickA = stageController.setPlan(A);
      const a = await rosterRead(A);
      const pickB = stageController.setPlan(B);
      (await rosterRead(B)).ok([PERSON_B]);
      await within(pickB, "the pick of plan B");
      assert.deepEqual(channelsOf(stageController.getState()), ["01"], "precondition: plan B shows the type's board");
      if (outcome === "succeeds") a.ok([PERSON_A]);
      else a.fail(new Error("Planning Center answered 503"));
      await within(pickA, "the pick of plan A");
      assert.deepEqual(boards.at(-1), ["01"], `plan A's board was sent while plan B is followed; every frame: ${JSON.stringify(boards)}`);
      assert.deepEqual(channelsOf(stageController.getState()), ["01"], "a page loading now is served plan A's board under plan B");
      await assertBShown(`plan A's read ${outcome} after the pick of plan B`);
    });
  }

  it("is on the screen while plan A is followed", async () => {
    // The control: without it, a board that never loads would pass the cases above.
    ctl.state = { ...ctl.state, planId: null };
    const pickA = stageController.setPlan(A);
    (await rosterRead(A)).ok([PERSON_A]);
    await within(pickA, "the pick of plan A");
    assert.deepEqual(boards.at(-1), ["07"]);
  });
});

describe("two quick picks, A then B", () => {
  it("follow B when A's plan lookup answers after B's whole pick", async () => {
    // Both picks look the plan up in the same list: the first lookup is held.
    let releaseA!: () => void;
    const aHeld = new Promise<void>((r) => (releaseA = r));
    let lookups = 0;
    pco.listUpcomingPlans = async () => {
      if (++lookups === 1) await aHeld;
      return [plan(A), plan(B)];
    };
    try {
      ctl.state = { ...ctl.state, planId: null };
      const pickA = stageController.setPlan(A);
      const pickB = stageController.setPlan(B);
      (await rosterRead(B)).ok([PERSON_B]);
      await within(pickB, "the pick of plan B");
      answered.set(A, [PERSON_A]);
      releaseA();
      await within(pickA, "the pick of plan A");
      await assertBShown("plan A's lookup answered after the pick of plan B");
    } finally {
      pco.listUpcomingPlans = async () => [plan(A), plan(B)];
    }
  });

  it("follow the Next plan button when a pick's lookup answers after it", async () => {
    // The other way the operator picks: Next plan, from plan A to plan B, while a
    // pick of plan C is still being looked up.
    const C = "2003";
    let releaseC!: () => void;
    const cHeld = new Promise<void>((r) => (releaseC = r));
    let lookups = 0;
    pco.listUpcomingPlans = async () => {
      if (++lookups === 1) await cHeld;
      return [plan(A), plan(B), plan(C)];
    };
    try {
      const pickC = stageController.setPlan(C);
      const next = stageController.selectNextPlan();
      (await rosterRead(B)).ok([PERSON_B]);
      await within(next, "Next plan");
      answered.set(C, [PERSON_A]);
      releaseC();
      await within(pickC, "the pick of plan C");
      await assertBShown("the pick of plan C answered after Next plan");
    } finally {
      pco.listUpcomingPlans = async () => [plan(A), plan(B)];
    }
  });

  /** Plan A's pick, its lookup held until `later` has run to its end. */
  async function slowPickOfAThen(later: () => Promise<unknown>): Promise<void> {
    let releaseA!: () => void;
    const aHeld = new Promise<void>((r) => (releaseA = r));
    let lookups = 0;
    pco.listUpcomingPlans = async () => {
      if (++lookups === 1) await aHeld;
      return [plan(A), plan(B)];
    };
    try {
      const pickA = stageController.setPlan(A);
      await later();
      answered.set(A, [PERSON_A]);
      releaseA();
      await within(pickA, "the pick of plan A");
    } finally {
      pco.listUpcomingPlans = async () => [plan(A), plan(B)];
    }
  }

  it("follow A when a later pick of a plan that does not exist fails", async () => {
    // The later click did nothing, so the earlier one is the operator's choice.
    ctl.state = { ...ctl.state, planId: null };
    await slowPickOfAThen(() => assert.rejects(within(stageController.setPlan("2999"), "the pick of a missing plan"), /not found/));
    assert.equal(shownNow().planId, A, `the first click was lost: following ${String(shownNow().planId)}`);
    assert.equal((await settingsStore.load()).planId, A);
  });

  it("follow A when Next plan, pressed after it, is already at the last plan", async () => {
    const pickB = stageController.setPlan(B);
    (await rosterRead(B)).ok([PERSON_B]);
    await within(pickB, "the pick of plan B, the last one");
    await slowPickOfAThen(() => within(stageController.selectNextPlan(), "Next plan"));
    assert.equal(shownNow().planId, A, `the first click was lost: following ${String(shownNow().planId)}`);
    assert.equal((await settingsStore.load()).planId, A);
  });

  it("do not put a plan of the type just left under the service type picked after it", async () => {
    pco.listServiceTypes = async () => [{ id: TYPE, name: "Sunday" }, { id: "1002", name: "Youth" }];
    try {
      await slowPickOfAThen(() => within(stageController.setServiceType("1002"), "the pick of another service type"));
      const s = stageController.getState();
      assert.deepEqual({ type: s.serviceTypeId, plan: s.planId }, { type: "1002", plan: null }, `plan ${String(s.planId)} of type ${TYPE} is followed under type ${String(s.serviceTypeId)}`);
      const saved = await settingsStore.load();
      assert.deepEqual({ type: saved.serviceTypeId, plan: saved.planId }, { type: "1002", plan: null });
    } finally {
      pco.listServiceTypes = real.listServiceTypes;
      ctl.state = { ...ctl.state, serviceTypeId: TYPE, serviceTypeName: "Sunday" };
    }
  });

  it("follow B when A's roster read finishes after B's whole pick", async () => {
    ctl.state = { ...ctl.state, planId: null };
    const pickA = stageController.setPlan(A);
    const a = await rosterRead(A);
    const pickB = stageController.setPlan(B);
    (await rosterRead(B)).ok([PERSON_B]);
    await within(pickB, "the pick of plan B");
    a.ok([PERSON_A]);
    await within(pickA, "the pick of plan A");
    await assertBShown("plan A's roster read finished after the pick of plan B");
  });
});

describe("a save of several boards while the plan moves", () => {
  // The decided rule for a board that names no plan: the plan followed when the
  // save ARRIVED, the one the page was showing. Were it the plan followed when
  // the write lands, UNTARGETED_PLAN below would be B; nothing else changes.
  const UNTARGETED_PLAN = A;

  it("saves every board that names no plan under one plan, the one followed when it arrived", async () => {
    const { slotsStore } = await import("./slots-store.js");
    const second = (await stageController.createView("Stage right", "slots")).views.at(-1)!;
    const first = stageController.getState().views.find((v) => v.id === viewId)!;
    const C = "2003";
    // The middle board names plan C: checking it reads Planning Center, held,
    // and the operator moves from plan A to plan B meanwhile.
    let releaseC!: () => void;
    const cHeld = new Promise<void>((r) => (releaseC = r));
    let cAsked!: () => void;
    const cOut = new Promise<void>((r) => (cAsked = r));
    let holdNext = true;
    pco.listUpcomingPlans = async () => {
      if (holdNext) {
        holdNext = false;
        cAsked();
        await cHeld;
      }
      return [plan(A), plan(B), plan(C)];
    };
    try {
      const saving = stageController.saveBoards([
        { boardId: first.boardId!, slots: [{ ...VOCALS, id: "u1", channel: "11" } as Slot] },
        { boardId: second.boardId!, slots: [{ ...VOCALS, id: "c1", channel: "33" } as Slot], target: { kind: "plan", planId: C, serviceTypeId: TYPE } },
        { boardId: second.boardId!, slots: [{ ...VOCALS, id: "u2", channel: "22" } as Slot] },
      ]);
      await within(cOut, "plan C's check");
      answered.set(B, [PERSON_B]);
      await within(stageController.setPlan(B), "the pick of plan B");
      releaseC();
      await within(saving, "the save");
      const channels = async (boardId: string, planId: string) => (await slotsStore.getOverride(boardId, planId))?.slots.map((s) => s.channel) ?? null;
      const saved = {
        firstUnderA: await channels(first.boardId!, A),
        firstUnderB: await channels(first.boardId!, B),
        secondUnderA: await channels(second.boardId!, A),
        secondUnderB: await channels(second.boardId!, B),
        secondUnderC: await channels(second.boardId!, C),
      };
      const there = UNTARGETED_PLAN === A ? ["11"] : null;
      const elsewhere = UNTARGETED_PLAN === A ? null : ["11"];
      assert.deepEqual(
        saved,
        {
          firstUnderA: there,
          firstUnderB: elsewhere,
          secondUnderA: there && ["22"],
          secondUnderB: elsewhere && ["22"],
          secondUnderC: ["33"],
        },
        `the boards that name no plan were saved under ${JSON.stringify(saved)}`,
      );
    } finally {
      pco.listUpcomingPlans = async () => [plan(A), plan(B)];
      await stageController.deleteView(second.id);
    }
  });
});

describe("a roster tick dropped after a plan switch", () => {
  // The tick reads the prep tags beside the roster. Prep tags are not a plan's:
  // a change the dropped tick's read brought is real for the plan followed now,
  // and the next tick compares against the map that read already left, so it
  // must be shown here or it is not shown at all.
  const svc = pcoServicesApi as unknown as { listPersonPrepTags: unknown };
  const realTags = svc.listPersonPrepTags;
  after(() => {
    svc.listPersonPrepTags = realTags;
  });
  const prepFrames: unknown[] = [];
  addBroadcastListener((channel, payload) => {
    if (channel === "stage:state-changed") prepFrames.push((payload as StageState).slotsByView[viewId]?.[0]?.prep ?? null);
  });

  it("still sends a prep-tag change its read brought for the plan followed now", async () => {
    let tickTags!: (v: { tagName: string; personIds: string[] }[]) => void;
    let tagReads = 0;
    let tickTagsAsked!: () => void;
    const tickTagsOut = new Promise<void>((r) => (tickTagsAsked = r));
    svc.listPersonPrepTags = () => {
      // The tick's read is the first, held; the switch's answers the old tags.
      if (tagReads++ === 0) {
        tickTagsAsked();
        return new Promise((r) => (tickTags = r));
      }
      return Promise.resolve([]);
    };
    try {
      const { tick, a } = await tickForAThenPickB();
      await within(tickTagsOut, "the tick's tag read");
      prepFrames.length = 0;
      a.ok([PERSON_A]);
      tickTags([{ tagName: "Capsule: KSM9", personIds: [PERSON_B.personId!] }]);
      await within(tick, "the roster tick");
      assert.deepEqual(prepFrames.at(-1), { capsule: "KSM9", ownIems: false }, `the prep change was not sent: ${JSON.stringify(prepFrames)}`);
      // And the next tick, for plan B, finds nothing new to say.
      await assertBShown("after the dropped tick");
    } finally {
      svc.listPersonPrepTags = realTags;
    }
  });
});
