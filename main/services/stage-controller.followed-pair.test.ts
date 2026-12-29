// The service type and plan the screens follow change as one pair, and what
// hangs off the pair (the roster, the boards) is kept only for the pair it was
// read for.
//
// A scan used to switch the type in one step (a board load, then a save) and the
// plan in another; a board load wrote the shared rows across its awaits with
// nothing checking after; setServiceType saved after its board load. Each case
// holds one await of one actor while another applies, then lets it go, and
// checks that memory, settings.json, the last frame sent and the rows and
// roster held in memory all name the same pair, and that no frame ever showed
// a plan, names or boards under another service type.
//
// The roster and board reads are faked and tagged with the pair they were read
// for, so what memory holds can be traced to the read it came from. Ordered by
// deferred promises, never timers.

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, type TestContext } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { recordConsole, type ConsoleRecord } from "./fixtures/console-record.js";
import { within } from "./fixtures/within.js";
import { jsonApi, restorePcoRequest, setPcoAccount, stubPcoRequest } from "./fixtures/pco-request.js";
import type { StageState } from "../types/stage.js";

tempDataDir("followed-pair-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { settingsStore } = await import("./settings-store.js");
const { slotsStore } = await import("./slots-store.js");
const { addBroadcastListener } = await import("./broadcaster.js");

// Set up and read for the tags below; the assertions are on the pair, the file and the frames.
const ctl = stageController as unknown as {
  state: StageState;
  teamMembers: { id: string }[];
  rawSlotsByBoard: Map<string, unknown>;
  refreshServiceWindows: () => Promise<void>;
  selectGlobalNextPlan: () => Promise<StageState>;
};
const pco = pcoServicesApi as unknown as Record<string, unknown>;
const live = pcoLive as unknown as Record<string, unknown>;
const slots = slotsStore as unknown as Record<string, unknown>;
const real = { pco: { ...pco }, getServiceEnd: live.getServiceEnd, resolve: slots.resolve, adoptDefaultInto: slots.adoptDefaultInto, windows: ctl.refreshServiceWindows };

const P = (id: string, d: string) => ({ id, title: `Plan ${id}`, seriesTitle: null, sortDate: `2026-12-${d}T15:00:00Z`, dates: `Dec ${d}` });
const HELD = P("2001", "20");
const A = P("2002", "24");
const B = P("2003", "25");
const TWO = P("3001", "23");
const TWO_LATER = P("3002", "28");
const TYPES = [{ id: "1", name: "Sunday" }, { id: "2", name: "Youth" }];
/** A plan's service type, by its id. */
const typeOf = (p: string | null): string | null => (p === null ? null : p.startsWith("3") ? "2" : "1");

type Gate = { release: () => void; ask: () => void; asked: Promise<void>; wait: Promise<void> };
function gate(): Gate {
  let release!: () => void;
  let ask!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  const asked = new Promise<void>((r) => (ask = r));
  return { release, ask, asked, wait };
}

/** Each board read's rows, tagged with the pair it was read for. */
const readFor = new WeakMap<object, string>();
const rowsHeld = (): string[] => [...ctl.rawSlotsByBoard.values()].map((v) => readFor.get(v as object) ?? "empty");
/** Hold the first board read for `type` (of `board` only, when given), after it has read. */
let boardHold: { type: string; gate: Gate; done: boolean; board?: string } | null = null;
async function tagged(board: string, type: string, plan: string | null, read: () => Promise<unknown>): Promise<unknown> {
  const rows = [...((await read()) as unknown[])];
  readFor.set(rows, `${type}:${plan}`);
  if (boardHold && !boardHold.done && boardHold.type === type && (boardHold.board === undefined || boardHold.board === board)) {
    boardHold.done = true;
    boardHold.gate.ask();
    await boardHold.gate.wait;
  }
  return rows;
}

type Frame = { t: string | null; p: string | null; names: string[]; rows: string[] };
let frames: Frame[] = [];
addBroadcastListener((channel, payload) => {
  if (channel !== "stage:state-changed") return;
  const s = payload as StageState;
  frames.push({ t: s.serviceTypeId, p: s.planId, names: ctl.teamMembers.map((m) => m.id), rows: rowsHeld() });
});
function assertNoFrameCrossed(what: string): void {
  const crossed = frames.filter(
    (f) => (f.p !== null && typeOf(f.p) !== f.t) || f.names.some((n) => n !== `m${f.t}`) || f.rows.some((r) => r !== "empty" && r.split(":")[0] !== f.t),
  );
  assert.deepEqual(crossed, [], `${what}: a frame showed another type's plan, names or boards: ${JSON.stringify(frames)}`);
}

let heard: ConsoleRecord;
/** Everything the code logged since the test began, at the levels the old capture read. */
const lines = (): string[] => heard.text("log", "warn", "error", "info");
const said = (): string => JSON.stringify(lines().filter((l) => /dropped|→|puts back|could not record/.test(l)));
/** Memory, settings.json, the last frame, the rows and the roster all follow t:p. */
async function assertFollowsWhole(t: string, p: string | null, what: string): Promise<void> {
  const s = stageController.getState();
  const saved = await settingsStore.load();
  assert.deepEqual({ t: s.serviceTypeId, p: s.planId }, { t, p }, `${what}: memory follows ${s.serviceTypeId}:${s.planId}; ${said()}`);
  assert.deepEqual({ t: saved.serviceTypeId, p: saved.planId }, { t, p }, `${what}: settings.json holds ${saved.serviceTypeId}:${saved.planId}`);
  assert.deepEqual({ t: frames.at(-1)?.t, p: frames.at(-1)?.p }, { t, p }, `${what}: the displays were last sent ${JSON.stringify(frames.at(-1))}`);
  assert.deepEqual(rowsHeld().filter((r) => r !== `${t}:${p}`), [], `${what}: the rows held were read for ${JSON.stringify(rowsHeld())}`);
  assert.deepEqual(ctl.teamMembers.map((m) => m.id).filter((n) => n !== `m${t}`), [], `${what}: the roster held is another type's`);
  assertNoFrameCrossed(what);
}

before(async () => {
  ctl.refreshServiceWindows = async () => {};
  setPcoAccount(pcoHttp, "app", "secret");
  stubPcoRequest(pcoHttp, () => jsonApi([]));
  pco.listTeamMembers = async (type: string) => [{ id: `m${type}` }];
  pco.listRecentPlans = async () => [HELD];
  live.getServiceEnd = async () => null;
  ctl.state = { ...ctl.state, serviceTypeId: "1", serviceTypeName: "Sunday", pcoConfigured: true };
  await stageController.createView("Stage left", "slots");
  const resolve = (real.resolve as (...a: unknown[]) => Promise<unknown>).bind(slotsStore);
  const adopt = (real.adoptDefaultInto as (...a: unknown[]) => Promise<unknown>).bind(slotsStore);
  slots.resolve = (b: string, t: string, p: string | null) => tagged(b, t, p, () => resolve(b, t, p));
  slots.adoptDefaultInto = (b: string, t: string, p: string | null) => tagged(b, t, p, () => adopt(b, t, p));
});
after(() => {
  Object.assign(pco, real.pco);
  live.getServiceEnd = real.getServiceEnd;
  slots.resolve = real.resolve;
  slots.adoptDefaultInto = real.adoptDefaultInto;
  ctl.refreshServiceWindows = real.windows;
  restorePcoRequest(pcoHttp);
  stageController.pauseBackgroundWork();
});
beforeEach((t) => {
  heard = recordConsole(t);
  pco.listServiceTypes = async () => TYPES;
  pco.listTeamMembers = async (type: string) => [{ id: `m${type}` }];
  boardHold = null;
});

/** Following type 1's HELD, its roster and rows on screen. */
async function start(mode: "auto" | "manual"): Promise<void> {
  const followed = { serviceTypeId: "1", serviceTypeName: "Sunday", planId: HELD.id, planTitle: HELD.title, planSeriesTitle: null, planDates: HELD.dates };
  ctl.state = { ...ctl.state, ...followed, allowedServiceTypeIds: ["1", "2"], planMode: mode };
  ctl.teamMembers = [{ id: "m1" }];
  for (const [b, v] of ctl.rawSlotsByBoard) {
    const rows = [...(v as unknown[])];
    readFor.set(rows, `1:${HELD.id}`);
    ctl.rawSlotsByBoard.set(b, rows);
  }
  await settingsStore.patch({ ...followed, planMode: mode, allowedServiceTypeIds: ["1", "2"] });
  frames = [];
}

/** Type 1's first upcoming read (a pick's lookup) is held on `lookup`. */
function holdTypeOneLookup(lookup: Gate): void {
  let n = 0;
  pco.listUpcomingPlans = async (type: string) => {
    if (type === "2") return [TWO, TWO_LATER];
    if (n++ === 0) {
      lookup.ask();
      await lookup.wait;
    }
    return [A, B];
  };
}

/** Hold the caller of the first settings save `match` picks; the write itself
 *  lands in call order, as the store's queue makes it. */
function holdSave(t: TestContext, match: (p: Record<string, unknown>) => boolean): Gate {
  const realPatch = settingsStore.patch.bind(settingsStore);
  const g = gate();
  let done = false;
  t.mock.method(settingsStore, "patch", async (p: Parameters<typeof realPatch>[0]) => {
    const written = realPatch(p);
    if (!done && match(p as Record<string, unknown>)) {
      done = true;
      g.ask();
      await g.wait;
    }
    return written;
  });
  return g;
}

describe("a scan and a pick overlapping", () => {
  it("a pick applying while a scan's save of type 2 is out keeps type 1 with its own plan", async (t) => {
    await start("auto");
    const lookup = gate();
    holdTypeOneLookup(lookup);
    const picking = stageController.setPlan(B.id);
    await within(lookup.asked, "the pick's lookup");
    const save = holdSave(t, (p) => p.serviceTypeId === "2");
    const scan = ctl.selectGlobalNextPlan();
    await within(save.asked, "the scan's save");
    lookup.release();
    await within(picking, "the pick");
    save.release();
    await within(scan, "the scan");
    await assertFollowsWhole("1", B.id, "a pick during the scan's save");
  });

  it("a newer pick applying while a scan's type-2 boards are read keeps its own type, plan and rows", async () => {
    await start("auto");
    const types = gate();
    pco.listServiceTypes = async () => {
      types.ask();
      await types.wait;
      return TYPES;
    };
    const scan = ctl.selectGlobalNextPlan();
    await within(types.asked, "the scan");
    pco.listServiceTypes = async () => TYPES;
    const lookup = gate();
    holdTypeOneLookup(lookup);
    const picking = stageController.setPlan(B.id);
    await within(lookup.asked, "the pick's lookup");
    boardHold = { type: "2", gate: gate(), done: false };
    types.release();
    await within(boardHold.gate.asked, "the scan's type-2 board read");
    lookup.release();
    await within(picking, "the pick");
    boardHold.gate.release();
    await within(scan, "the scan");
    await assertFollowsWhole("1", B.id, "a newer pick during the scan's board read");
  });

  for (const newer of ["scan", "pick"] as const) {
    it(`an older pick's type-1 board read, landing after a newer ${newer} applied, is not kept`, async () => {
      await start("auto");
      const lookup = gate();
      holdTypeOneLookup(lookup);
      const picking = stageController.setPlan(B.id);
      await within(lookup.asked, "the pick's lookup");
      await within(ctl.selectGlobalNextPlan(), "a scan to type 2");
      boardHold = { type: "1", gate: gate(), done: false };
      lookup.release();
      await within(boardHold.gate.asked, "the pick's type-1 board read");
      if (newer === "scan") await within(ctl.selectGlobalNextPlan(), "the newer scan");
      else await within(stageController.setPlan(A.id), "the newer pick");
      boardHold.gate.release();
      await within(picking, "the older pick");
      if (newer === "scan") await assertFollowsWhole("2", TWO.id, "an older pick's board read after a newer scan");
      else await assertFollowsWhole("1", A.id, "an older pick's board read after a newer pick");
    });
  }

  it("a broadcast while a pick saves its type back shows the new pair with nothing of the old type's", async (t) => {
    await start("auto");
    const lookup = gate();
    holdTypeOneLookup(lookup);
    const picking = stageController.setPlan(B.id);
    await within(lookup.asked, "the pick's lookup");
    await within(ctl.selectGlobalNextPlan(), "a scan to type 2");
    frames = [];
    const save = holdSave(t, (p) => p.serviceTypeId === "1");
    lookup.release();
    await within(save.asked, "the pick's save");
    // An unrelated broadcast (a live tick, a device reading) meanwhile.
    (stageController as unknown as { broadcast: () => void }).broadcast();
    assert.deepEqual(frames.at(-1), { t: "1", p: B.id, names: [], rows: frames.at(-1)!.rows.map(() => "empty") }, "the frame in between");
    save.release();
    await within(picking, "the pick");
    await assertFollowsWhole("1", B.id, "a broadcast during the pick's save");
  });
});

describe("a service type picked by hand and a pick overlapping", () => {
  it("a pick applying while setServiceType's boards are read stays, in memory and on disk", async () => {
    await start("manual");
    boardHold = { type: "2", gate: gate(), done: false };
    const choosing = stageController.setServiceType("2");
    await within(boardHold.gate.asked, "setServiceType's board read");
    pco.listUpcomingPlans = async () => [TWO, TWO_LATER];
    await within(stageController.setPlan(TWO_LATER.id), "the pick of type 2's later plan");
    boardHold.gate.release();
    await within(choosing, "setServiceType");
    await assertFollowsWhole("2", TWO_LATER.id, "a pick during setServiceType's board read");
  });

  it("a pick applying while setServiceType's save is out stays, in memory and on disk", async (t) => {
    await start("manual");
    const save = holdSave(t, (p) => p.serviceTypeId === "2" && p.planId === null);
    const choosing = stageController.setServiceType("2");
    await within(save.asked, "setServiceType's save");
    pco.listUpcomingPlans = async () => [TWO, TWO_LATER];
    await within(stageController.setPlan(TWO_LATER.id), "the pick of type 2's later plan");
    save.release();
    await within(choosing, "setServiceType");
    await assertFollowsWhole("2", TWO_LATER.id, "a pick during setServiceType's save");
  });
});

describe("a save of the pair that fails", () => {
  // The same on every path: said, the screens shown what memory follows, and the
  // failure handed to the caller (a route answers it as an error).
  for (const path of ["setServiceType", "a scan"] as const) {
    it(`through ${path}: memory and the displays agree, the caller hears it, settings.json keeps the whole previous pair`, async (t) => {
      await start(path === "a scan" ? "auto" : "manual");
      pco.listUpcomingPlans = async (type: string) => (type === "2" ? [TWO, TWO_LATER] : [A, B]);
      const realPatch = settingsStore.patch.bind(settingsStore);
      t.mock.method(settingsStore, "patch", (p: Parameters<typeof realPatch>[0]) =>
        p.serviceTypeId === "2" ? Promise.reject(new Error("ENOSPC: no space left on device")) : realPatch(p),
      );
      const doing = path === "a scan" ? stageController.refresh(true) : stageController.setServiceType("2");
      await assert.rejects(within(doing, path), /ENOSPC/);
      t.mock.restoreAll();
      const want = path === "a scan" ? { t: "2", p: TWO.id } : { t: "2", p: null };
      const s = stageController.getState();
      const saved = await settingsStore.load();
      assert.deepEqual({ t: s.serviceTypeId, p: s.planId }, want, "memory");
      assert.deepEqual({ t: frames.at(-1)?.t, p: frames.at(-1)?.p }, want, `the displays were last sent ${JSON.stringify(frames.at(-1))}`);
      assert.deepEqual({ t: saved.serviceTypeId, p: saved.planId }, { t: "1", p: HELD.id }, "settings.json keeps the whole previous pair");
      assert.ok(lines().some((l) => l.startsWith("[stage-controller] followed, but settings.json could not record it, so a restart follows what it holds:")), said());
      assertNoFrameCrossed(path);
    });
  }
});

describe("a service type picked by hand in Auto is one operation", () => {
  // It looks up the type's nearest plan and writes both together. It used to
  // write the type with no plan, then run Next plan as a second operation that
  // stepped on from whatever was followed by the time it ran.
  const pairsSent = (): string[] => [...new Set(frames.map((f) => `${f.t}:${f.p}`))];

  it("a newer scan landing while it saves leaves the plan both chose, and no pair nobody asked for", async (t) => {
    await start("auto");
    pco.listUpcomingPlans = async (type: string) => (type === "2" ? [TWO, TWO_LATER] : [A, B]);
    const save = holdSave(t, (p) => p.serviceTypeId === "2");
    const choosing = stageController.setServiceType("2");
    await within(save.asked, "the service type's save");
    await within(ctl.selectGlobalNextPlan(), "the newer scan");
    save.release();
    await within(choosing, "the service type");
    await assertFollowsWhole("2", TWO.id, "a scan during the service type's save");
    assert.deepEqual(pairsSent(), [`2:${TWO.id}`], "a pair no operation asked for was sent");
  });

  it("a pick started after it, applying while it saves, stays", async (t) => {
    await start("auto");
    const types = gate();
    pco.listServiceTypes = async () => {
      types.ask();
      await types.wait;
      return TYPES;
    };
    const lookup = gate();
    holdTypeOneLookup(lookup);
    const save = holdSave(t, (p) => p.serviceTypeId === "2");
    const choosing = stageController.setServiceType("2");
    await within(types.asked, "the service type's read");
    const picking = stageController.setPlan(A.id);
    await within(lookup.asked, "the pick's lookup");
    types.release();
    await within(save.asked, "the service type's save");
    lookup.release();
    await within(picking, "the pick");
    save.release();
    await within(choosing, "the service type");
    await assertFollowsWhole("1", A.id, "a later pick during the service type's save");
  });
});

describe("a slot edit while a plan's boards are read", () => {
  // The plan's load reads every shown board, one after another; an edit saved
  // and re-read while it is out is newer than what the load read, and stays.
  let views: string[] = [];
  before(async () => {
    await stageController.createView("Stage right", "slots");
    views = ctl.state.views.filter((v) => v.kind === "slots" && v.name.startsWith("Stage ")).map((v) => v.id);
  });
  const boardOf = (view: string): string => (stageController as unknown as { boardFor: (s: string, k: string) => string }).boardFor("view", view);
  const slotIds = (view: string): string[] => ((ctl.rawSlotsByBoard.get(boardOf(view)) ?? []) as { id: string }[]).map((x) => x.id);
  const edited = (id: string) => ({ id, channel: "09", order: 0, link: { kind: "pco", matchBy: "position", positions: [{ name: "Vocals" }] }, deviceBinding: null, device: { status: "none", rf: null, battery: null, freq: null, audioLevel: null, charge: null, iemCharge: null, label: null, iemLabel: null } }) as never;

  for (const which of ["one board", "two boards"] as const) {
    it(`keeps the edit of ${which} saved while the plan's load was out`, async () => {
      await start("manual");
      pco.listUpcomingPlans = async () => [A, B];
      // Both boards read by the pick's load, the load held after the last of them.
      boardHold = { type: "1", gate: gate(), done: false, board: boardOf(views[1]!) };
      const picking = stageController.setPlan(A.id);
      await within(boardHold.gate.asked, "the pick's load, both boards read");
      const edits = which === "one board" ? [views[0]!] : [views[0]!, views[1]!];
      for (const [i, view] of edits.entries()) await within(stageController.setViewSlots(view, [edited(`edit-${i}`)]), `the edit of board ${i + 1}`);
      boardHold.gate.release();
      await within(picking, "the pick");
      for (const [i, view] of edits.entries()) {
        assert.deepEqual(slotIds(view), [`edit-${i}`], `board ${i + 1} shows ${JSON.stringify(slotIds(view))}: the pick's earlier read put back what was there before the edit`);
      }
      await assertFollowsWhole("1", A.id, `an edit of ${which} during the pick's load`);
    });
  }
});

describe("a plan's items read while the plan moves", () => {
  it("are labelled with the plan they were read for", async () => {
    await start("manual");
    pco.listUpcomingPlans = async () => [A, B];
    const items = gate();
    const realItems = pco.listPlanItems;
    pco.listPlanItems = async () => {
      items.ask();
      await items.wait;
      return [];
    };
    try {
      const reading = stageController.listCurrentPlanItems();
      await within(items.asked, "the items read");
      await within(stageController.setPlan(B.id), "a pick of another plan");
      items.release();
      assert.equal((await within(reading, "the items")).planId, HELD.id, "the items were labelled with the plan picked while they were read");
    } finally {
      pco.listPlanItems = realItems;
    }
  });
});
