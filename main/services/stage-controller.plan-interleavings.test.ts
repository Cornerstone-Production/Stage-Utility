// Generated interleavings of everything that changes the plan the screens follow,
// checked against an independent model of who must win.
//
// Each round of review of the plan-switch races found one more interleaving.
// This test runs the real controller through a fixed list of seeded schedules
// of two to four overlapping operations, each split at every await it makes
// (Planning Center reads, the settings save, the roster read, the board reads,
// a slot save), and checks every schedule twice:
//
// THE WINNER, from a model that knows nothing of the controller's turns. It
// replays the schedule (which operation started when, and when each of its
// Planning Center reads was let go, with what answer) and applies the rules:
//   R1/R3 a scan applies only in Auto, and only if nothing that started after
//         it (a scan, a pick, a service type, a mode change) has applied;
//   R2    a pick, Next plan or service type applies only if no pick, Next plan
//         or service type that started after it has applied; one that fails or
//         does nothing applies nothing;
//   R5    a pick is a plan of the type followed when it started;
//   an operation is as old as the operator's action or the timer that started
//   it, and so is a scan it causes (Auto pressed, the rollover begun);
//   a service type lands with its nearest plan when Auto is on as it applies,
//   else with none, and its plans not answering never loses the type;
//   Next plan steps from the plan followed when it started.
// What each operation asks for is worked out from the plan data and the reads'
// answers; when it decides is the release of its last read. The screens must
// end on the model's pair, and every pair ever written must be one some
// operation asked for. The model also expects each operation's reads in order,
// so a code path it does not know about fails loudly rather than passing.
//
// SAFETY, from what the controller holds and sends:
//   (a) memory follows one pair, its plan a plan of its type, the last written;
//   (b) settings.json holds it, or, after a failed save, a whole pair, and the
//       failure was said;
//   (c) the last frame sent is it; no frame showed a plan, names or rows under
//       another service type;
//   (d) a board is EITHER empty OR holds rows read for that pair, never
//       another plan's; once a save for that pair has landed it holds
//       exactly the saved rows or a read begun after that save, and is empty
//       only where its rows belonged to another plan AND no save for the pair
//       has landed since it was followed; the roster, when a read for the
//       pair landed since it was last written, is that pair's, else never
//       another plan's;
//   (e) every pair is written in the same synchronous run as the turn check
//       that let it through, and never without one;
//   (f) a save of several boards puts each board that names no plan under the
//       pair followed when the save arrived.
//
// Operations: picks of 2001 (past, type 1), 2002 and 2003 (type 1), 3001 and
// 3002 (type 2); Next plan; a service type picked by hand (1, 2, or 3, which
// has no plans); mode Auto (possibly twice: pressed again while its scan is
// out, the scan runs again) and Manual; a change of the allowed service types
// (its scan, in Auto, is as old as the change); the hourly refresh, Refresh now and the
// rollover (scans in Auto); a slot edit, and the same layout saved again; a save of several boards, one board
// naming a plan Planning Center is asked about first. Planning Center reads,
// roster and board reads and a settings save may fail; in some schedules no
// type has any plans, so a scan clears to no plan. Below the seeded run, the
// schedules worked out on paper, each with its pair written as a literal.
//
// The seeds are the fixed list SEEDS below. A failure prints the seed and its
// schedule. To replay one seed alone, with its schedule printed:
//   PLAN_INTERLEAVING_SEED=<seed> node scripts/run-tests.ts main/services/stage-controller.plan-interleavings.test.ts

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { after, before, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { within } from "./fixtures/within.js";
import { jsonApi, restorePcoRequest, setPcoAccount, stubPcoRequest } from "./fixtures/pco-request.js";
import type { StageState } from "../types/stage.js";

tempDataDir("plan-interleavings-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { settingsStore } = await import("./settings-store.js");
const { slotsStore } = await import("./slots-store.js");
const { addBroadcastListener } = await import("./broadcaster.js");

/** Fixed: the same schedules on every run and every machine. */
const SEEDS = Array.from({ length: 1500 }, (_, i) => 1009 + i * 7919);
const ONLY = process.env.PLAN_INTERLEAVING_SEED;

type Pair = { t: string | null; p: string | null };
const name = (x: Pair): string => `${x.t}:${x.p}`;
const ctl = stageController as unknown as {
  state: StageState;
  teamMembers: { id: string }[];
  rawSlotsByBoard: Map<string, unknown>;
  reselectInFlight: Promise<void> | null;
  autoAdvancedFromPlanId: string | null;
  rolloverRetry: unknown;
  lastBroadcastSig: string | null;
  refreshServiceWindows: () => Promise<void>;
  planTurnApplied: (turn: number, by: string) => void;
  follow: (type: { id: string; name: string } | null, plan: { id: string } | null) => unknown;
  shownBoardIds: () => Set<string>;
  boards: Map<string, unknown>;
};
const pco = pcoServicesApi as unknown as Record<string, unknown>;
const live = pcoLive as unknown as Record<string, unknown>;
const slots = slotsStore as unknown as Record<string, unknown>;
const store = settingsStore as unknown as Record<string, unknown>;
const real = {
  pco: { ...pco },
  live: { getServiceEnd: live.getServiceEnd, getLive: live.getLive },
  slots: { resolve: slots.resolve, adopt: slots.adoptDefaultInto, saveMany: slots.saveMany },
  patch: store.patch,
  windows: ctl.refreshServiceWindows,
  planTurnApplied: ctl.planTurnApplied,
  follow: ctl.follow,
};

// ── The plan data ───────────────────────────────────────────────────────

type Plan = { id: string; title: string; seriesTitle: null; sortDate: string; dates: string };
const plan = (id: string, day: string): Plan => ({ id, title: `Plan ${id}`, seriesTitle: null, sortDate: `2026-12-${day}T15:00:00Z`, dates: `Dec ${day}` });
const HELD = plan("2001", "20");
const WEEK: Record<string, Plan[]> = { "1": [plan("2002", "24"), plan("2003", "26")], "2": [plan("3001", "23"), plan("3002", "27")], "3": [] };
const NO_WEEK: Record<string, Plan[]> = { "1": [], "2": [], "3": [] };
const RECENT: Record<string, Plan[]> = { "1": [HELD], "2": [], "3": [] };
const TYPES = [{ id: "1", name: "Sunday" }, { id: "2", name: "Youth" }, { id: "3", name: "Empty" }];
const typeOf = (p: string | null): string | null => (p === null ? null : p.startsWith("3") ? "2" : "1");
/** The one slot a slot edit and a save of several boards write. */
const LEAD = { id: "s1", channel: "1", order: 0, link: { kind: "static", label: "Lead", color: "#fff" } };
let upcoming: Record<string, Plan[]> = WEEK;

/** mulberry32: the one source of randomness here, seeded. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── One schedule's world ────────────────────────────────────────────────

/** Which operation an await belongs to: the async context it was made in. */
const opOf = new AsyncLocalStorage<number>();
type Pending = { op: number; label: string; decides: boolean; fails: boolean; go: () => void };
type Event = { kind: "start"; op: number } | { kind: "release"; op: number; label: string; fails: boolean } | { kind: "scan"; op: number };
let pool: Pending[] = [];
let random: () => number = () => 0.5; // replaced per schedule before any use
let schedule: string[] = [];
let events: Event[] = [];
let opNames: string[] = [];
let disk: Pair = { t: null, p: null };
let saveFailed = false;
let rolloverOn = false;
let safety: string[] = [];
let frames: { t: string | null; p: string | null; names: string[]; rows: string[] }[] = [];
let recording = false;
let writes: Pair[] = [];
let armed: { turn: number; by: string } | null = null;
let readSeq = 0;
/** Every board saved: for which pair, the reads begun before it (`after`), and how many pairs had been written when it landed (null until it does). */
let edits: { board: string; pair: string; after: number; landed: number | null; order: number }[] = [];
/** Saves landed so far: the store applies them in the order they land. */
let landings = 0;
let r4: { board: string; pair: string }[] = [];
/** Reads made to fail by label, for the scripted schedules; the seeded ones fail at random. */
let failing = new Set<string>();
/** Every roster and board read that landed with an answer: what it was for, and how many pairs had been written by then. */
let landed: { what: string; pair: string; afterWrites: number; seq: number }[] = [];
const readFor = new WeakMap<object, string>();

const LOOKUPS = /^(types|upcoming |recent |end )/;
/** A value the operation waits on, held in the pool until the scheduler lets it go. */
function held<T>(label: string, value: () => T, fails = false): Promise<T> {
  const op = opOf.getStore() ?? -1;
  return new Promise<T>((resolve, reject) => {
    const entry: Pending = {
      op,
      label,
      fails,
      decides: LOOKUPS.test(label) || label === "setting save",
      go: () => {
        events.push({ kind: "release", op, label, fails: entry.fails });
        if (entry.fails) return reject(new Error("Planning Center answered 503"));
        try {
          resolve(value());
        } catch (err) {
          reject(err);
        }
      },
    };
    pool.push(entry);
  });
}
/** A read that may fail: by name in a scripted schedule, at random in a seeded one. */
const mayFail = (label: string): boolean => failing.has(label) || random() < 0.06;
const pcoRead = <T>(label: string, value: () => T): Promise<T> => held(label, value, mayFail(label));
const tagOf = (v: unknown): string => readFor.get(v as object) ?? "empty";
const rowsHeld = (): string[] => [...ctl.rawSlotsByBoard.values()].map(tagOf);

addBroadcastListener((channel, payload) => {
  if (!recording || channel !== "stage:state-changed") return;
  const s = payload as StageState;
  frames.push({ t: s.serviceTypeId, p: s.planId, names: ctl.teamMembers.map((m) => m.id), rows: rowsHeld() });
});

before(async () => {
  ctl.refreshServiceWindows = async () => {};
  setPcoAccount(pcoHttp, "app", "secret");
  stubPcoRequest(pcoHttp, () => jsonApi([]));
  pco.listPersonPrepTags = async () => [];
  pco.listServiceTypes = () => pcoRead("types", () => TYPES);
  pco.listUpcomingPlans = (t: string) => pcoRead(`upcoming ${t}`, () => upcoming[t] ?? []);
  pco.listRecentPlans = (t: string) => pcoRead(`recent ${t}`, () => RECENT[t] ?? []);
  pco.listTeamMembers = (t: string, p: string) =>
    held(
      `roster ${t}:${p}`,
      () => {
        landed.push({ what: "roster", pair: `${t}:${p}`, afterWrites: writes.length, seq: 0 });
        return [{ id: `m${t}:${p}`, name: "Person A", personId: null, photoUrl: null, teamPositionName: null, teamName: null, status: "C", notes: null }];
      },
      mayFail(`roster ${t}:${p}`),
    );
  live.getServiceEnd = (_t: string, p: string) => held(`end ${p}`, () => (p === HELD.id && rolloverOn ? "2026-12-20T10:00:00Z" : null));
  live.getLive = async () => {
    throw new Error("not read in this test");
  };
  const board = (b: string, t: string | null, p: string | null) => {
    const n = ++readSeq;
    return held(
      `boards ${t}:${p}`,
      () => {
        const rows: unknown[] = [];
        readFor.set(rows, `${t}:${p}#${n}`);
        landed.push({ what: b, pair: `${t}:${p}`, afterWrites: writes.length, seq: n });
        return rows;
      },
      mayFail(`boards ${t}:${p}`),
    );
  };
  slots.resolve = (b: string, t: string | null, p: string | null) => board(b, t, p);
  slots.adoptDefaultInto = (b: string, t: string | null, p: string | null) => board(b, t, p);
  // A save lands on release, and hands the controller the file it left: a
  // board's rows for the pair it was saved under are the slots written, tagged
  // `<pair>#w<edit>`; for any other pair, what a read of that file gives,
  // numbered as a read made then. No store is modelled, so a save changes no
  // other pair's rows.
  slots.saveMany = (
    ws: { boardId: string; target: { kind: string; serviceTypeId: string; planId?: string }; slots: unknown[] }[],
    written?: (w: { rowsFor: (b: string, t: string | null, p: string | null) => unknown[] }) => void,
  ) => {
    const op = opOf.getStore() ?? -1;
    const mine = ws.map((w) => {
      const pair = `${w.target.serviceTypeId}:${w.target.kind === "plan" ? w.target.planId : null}`;
      const e = { board: w.boardId, pair, after: readSeq, landed: null as number | null, order: 0 };
      edits.push(e);
      if (opNames[op] === "save boards") r4.push({ board: w.boardId, pair });
      return { e, i: edits.length - 1, slots: w.slots };
    });
    return held("slots save", () => {
      // A read begun from here on reads the file this save left.
      landings++;
      for (const { e } of mine) Object.assign(e, { landed: writes.length, after: readSeq, order: landings });
      written?.({
        rowsFor: (b, t, p) => {
          const hit = mine.filter(({ e }) => e.board === b && e.pair === `${t}:${p}`).at(-1);
          if (!hit) {
            const read: unknown[] = [];
            readFor.set(read, `${t}:${p}#${++readSeq}`);
            return read;
          }
          const rows: unknown[] = structuredClone(hit.slots);
          readFor.set(rows, `${hit.e.pair}#w${hit.i}`);
          return rows;
        },
      });
      return undefined;
    });
  };
  // settings.json, faithful to the store's queue: a write lands when it is
  // called, in call order; its caller hears on release. A pair save may fail.
  store.patch = (patch: Record<string, unknown>) => {
    if (!("planId" in patch)) return held("setting save", () => ({}));
    const fails = random() < 0.08;
    if (fails) saveFailed = true;
    else disk = { t: patch.serviceTypeId as string | null, p: patch.planId as string | null };
    return held(`save${fails ? " (fails)" : ""}`, () => {
      if (fails) throw new Error("ENOSPC: no space left on device");
      return {};
    });
  };
  // (e): a pair is written in the same synchronous run as the check that let it through.
  ctl.planTurnApplied = function (this: unknown, turn: number, by: string) {
    (real.planTurnApplied as (t: number, b: string) => void).call(stageController, turn, by);
    if (by === "mode change") return;
    const mine = { turn, by };
    armed = mine;
    queueMicrotask(() => {
      if (armed === mine) safety.push(`(e) ${by} passed its check, then awaited before writing the pair`);
    });
  };
  // When the code starts a scan of its own (Auto's, an allowed-types change's,
  // a re-run): the model gives it the age of what last asked for it.
  const realScan = stageController.selectGlobalNextPlan.bind(stageController);
  (stageController as unknown as { selectGlobalNextPlan: typeof realScan }).selectGlobalNextPlan = (opts) => {
    events.push({ kind: "scan", op: opOf.getStore() ?? -1 });
    return realScan(opts);
  };
  ctl.follow = function (this: unknown, type, p) {
    if (!armed) safety.push(`(e) the pair ${type?.id ?? null}:${p?.id ?? null} was written with no check just before it`);
    armed = null;
    const result = (real.follow as typeof ctl.follow).call(stageController, type, p);
    writes.push({ t: ctl.state.serviceTypeId, p: ctl.state.planId });
    return result;
  };
  ctl.state = { ...ctl.state, serviceTypeId: "1", serviceTypeName: "Sunday", pcoConfigured: true };
  await stageController.createView("Stage left", "slots");
  await stageController.createView("Stage right", "slots");
});

after(() => {
  Object.assign(pco, real.pco);
  Object.assign(live, real.live);
  slots.resolve = real.slots.resolve;
  slots.adoptDefaultInto = real.slots.adopt;
  slots.saveMany = real.slots.saveMany;
  store.patch = real.patch;
  ctl.refreshServiceWindows = real.windows;
  ctl.planTurnApplied = real.planTurnApplied as typeof ctl.planTurnApplied;
  ctl.follow = real.follow as typeof ctl.follow;
  delete (stageController as unknown as Record<string, unknown>).selectGlobalNextPlan;
  restorePcoRequest(pcoHttp);
  stageController.pauseBackgroundWork();
});

const shownBoards = (): string[] => [...ctl.shownBoardIds()].filter((id) => ctl.boards.has(id));
const slotsView = (): string => ctl.state.views.find((v) => v.kind === "slots" && v.name === "Stage left")!.id;

const OPS: Record<string, () => Promise<unknown>> = {
  "pick 2001": () => stageController.setPlan("2001"),
  "pick 2002": () => stageController.setPlan("2002"),
  "pick 2003": () => stageController.setPlan("2003"),
  "pick 3001": () => stageController.setPlan("3001"),
  "pick 3002": () => stageController.setPlan("3002"),
  "Next plan": () => stageController.selectNextPlan(),
  "type 1": () => stageController.setServiceType("1"),
  "type 2": () => stageController.setServiceType("2"),
  "type 3": () => stageController.setServiceType("3"),
  "mode Auto": () => stageController.setPlanMode("auto"),
  "mode Manual": () => stageController.setPlanMode("manual"),
  "allowed 1": () => stageController.setAllowedServiceTypes(["1"]),
  "allowed 1+2": () => stageController.setAllowedServiceTypes(["1", "2"]),
  "hourly refresh": () => stageController.refresh(false),
  "Refresh now": () => stageController.refresh(true),
  rollover: () => {
    rolloverOn = true;
    ctl.autoAdvancedFromPlanId = null;
    ctl.rolloverRetry = null;
    return stageController.maybeAutoAdvance();
  },
  "slot edit": () => stageController.setViewSlots(slotsView(), [LEAD] as never),
  // The same layout saved again, as it is: onto a board a failed read left
  // blank, it is what brings the layout back.
  "slot edit again": () => stageController.setViewSlots(slotsView(), [LEAD] as never),
  "save boards": () => {
    // One board names plan 2003, which is checked with Planning Center first;
    // the rest name no plan, and go under the pair followed when the save arrived.
    const arrived = name({ t: ctl.state.serviceTypeId, p: ctl.state.planId });
    const [named, ...rest] = shownBoards();
    const from = r4.length;
    const entries = [{ boardId: named!, slots: [LEAD], target: { kind: "plan" as const, planId: "2003", serviceTypeId: "1" } }, ...rest.map((boardId) => ({ boardId, slots: [LEAD] }))] as never[];
    return stageController.saveBoards(entries).then((v) => {
      const mine = r4.slice(from).filter((x) => x.board !== named);
      if (mine.some((x) => x.pair !== arrived)) safety.push(`(f) boards naming no plan were saved under ${mine.map((x) => x.pair).join(",")}, the save arrived while ${arrived} was followed`);
      return v;
    });
  },
};

// ── The model ───────────────────────────────────────────────────────────
//
// Replays the events in order. Each operation is a small machine expecting its
// next Planning Center read; it decides when its last read is let go.

type Kind = "choice" | "scan" | "mode";
function model(initialMode: "auto" | "manual"): { pair: Pair; asked: Set<string>; problems: string[] } {
  let pair: Pair = { t: "1", p: HELD.id };
  let mode = initialMode;
  let allowed: string[] = [];
  // Auto's and an allowed-types change's scans run one at a time in the code
  // (a re-run asked for while one is out runs after it): one machine for them
  // all, each scan as old as the last to ask for it before it began.
  const reselect: Machine = { expect: null, on: () => {} };
  let reselectAge: number | null = null;
  let rollover = false;
  let starts = 0;
  const applied: { start: number; kind: Kind }[] = [];
  const asked = new Set<string>([name(pair)]);
  const problems: string[] = [];
  type Machine = { expect: string | null; on: (label: string, fails: boolean) => void };
  const machines = new Map<number, Machine>();

  const decide = (kind: "choice" | "scan", start: number, want: Pair): void => {
    asked.add(name(want));
    if (kind === "scan" && mode !== "auto") return;
    const newer = applied.some((a) => a.start > start && (kind === "scan" || a.kind === "choice"));
    if (newer) return;
    pair = want;
    applied.push({ start, kind });
  };
  const done = (m: Machine): void => {
    m.expect = null;
  };

  /** A scan from Planning Center: its reads, then the rules. */
  const scan = (m: Machine, start: number): void => {
    const failed = new Set<string>();
    const nearest: { t: string; p: Plan }[] = [];
    let candidates = TYPES;
    let i = -1;
    const nextType = (): void => {
      i++;
      if (i < candidates.length) {
        m.expect = `upcoming ${candidates[i]!.id}`;
        return;
      }
      settle();
    };
    const overSaid = (then: (over: boolean) => void): void => {
      if (!pair.t || !pair.p) return then(false);
      const p = pair.p;
      m.expect = `end ${p}`;
      m.on = () => then(p === HELD.id && rollover);
    };
    const settle = (): void => {
      const best = [...nearest].sort((a, b) => a.p.sortDate.localeCompare(b.p.sortDate))[0] ?? null;
      const finish = (): void => {
        done(m);
        decide("scan", start, best ? { t: best.t, p: best.p.id } : { t: pair.t, p: null });
      };
      if (!best && failed.size > 0) return overSaid((over) => (over ? finish() : done(m)));
      const heldType = pair.t && pair.p ? failed.has(pair.t) : false;
      if (best && heldType) return overSaid((over) => (over ? finish() : done(m)));
      finish();
    };
    m.expect = "types";
    m.on = (label, fails) => {
      if (label === "types") {
        if (fails) return done(m);
        candidates = allowed.length > 0 ? TYPES.filter((x) => allowed.includes(x.id)) : TYPES;
        return nextType();
      }
      const t = candidates[i]!.id;
      if (label.startsWith("upcoming ")) {
        if (fails) {
          failed.add(t);
          return nextType();
        }
        const first = upcoming[t]![0];
        if (!first) return nextType();
        m.expect = `end ${first.id}`;
        return;
      }
      // the end of a type's first plan: never over in this data
      nearest.push({ t, p: upcoming[t]![0]! });
      nextType();
    };
  };

  const begin = (op: number, opName: string): Machine => {
    const m: Machine = { expect: null, on: () => {} };
    const start = ++starts;
    const pick = /^pick (\d+)$/.exec(opName);
    if (pick) {
      const id = pick[1]!;
      const t0 = pair.t!;
      m.expect = `upcoming ${t0}`;
      m.on = (label, fails) => {
        if (fails) return done(m);
        if (label.startsWith("upcoming ")) {
          if (upcoming[t0]!.some((x) => x.id === id)) {
            done(m);
            return decide("choice", start, { t: t0, p: id });
          }
          m.expect = `recent ${t0}`;
          return;
        }
        done(m);
        if (RECENT[t0]!.some((x) => x.id === id)) decide("choice", start, { t: t0, p: id });
      };
    } else if (opName === "Next plan") {
      const t0 = pair.t!;
      const from = pair.p;
      m.expect = `upcoming ${t0}`;
      m.on = (_label, fails) => {
        done(m);
        if (fails) return;
        const list = upcoming[t0]!;
        if (list.length === 0) return decide("choice", start, { t: t0, p: null });
        const idx = from ? list.findIndex((x) => x.id === from) : -1;
        const next = idx >= 0 ? list[idx + 1] : list[0];
        if (next) decide("choice", start, { t: t0, p: next.id });
      };
    } else if (opName.startsWith("type ")) {
      // The type the operator asked for, with its nearest plan when Auto is on
      // as it applies, else none; its plans not answering never loses the type.
      // Its plans are read only when Auto is on as the types answer (Manual
      // reads none); Auto turned on after that is covered by Auto's own scan.
      const t = opName.slice(5);
      m.expect = "types";
      m.on = (_types, fails) => {
        if (fails) return done(m);
        if (mode !== "auto") {
          done(m);
          return decide("choice", start, { t, p: null });
        }
        m.expect = `upcoming ${t}`;
        m.on = (_plans, plansFailed) => {
          done(m);
          decide("choice", start, { t, p: mode === "auto" && !plansFailed ? (upcoming[t]![0]?.id ?? null) : null });
        };
      };
    } else if (opName.startsWith("mode ")) {
      const want = opName === "mode Auto" ? "auto" : "manual";
      mode = want;
      m.expect = "setting save";
      m.on = () => {
        applied.push({ start, kind: "mode" });
        done(m);
        // The scan Auto starts is as old as the press of Auto.
        if (want === "auto") reselectAge = start;
      };
    } else if (opName.startsWith("allowed ")) {
      allowed = opName.slice(8).split("+");
      m.expect = "setting save";
      m.on = () => {
        done(m);
        // Its scan, in Auto, is as old as the change.
        if (mode === "auto") reselectAge = start;
      };
    } else if (opName === "hourly refresh" || opName === "Refresh now") {
      if (mode === "auto") scan(m, start);
    } else if (opName === "rollover") {
      rollover = true;
      if (mode === "auto" && pair.t && pair.p) {
        const p0 = pair.p;
        m.expect = `end ${p0}`;
        m.on = () => {
          done(m);
          // The rollover's scan is as old as the rollover.
          if (pair.p === p0 && p0 === HELD.id) scan(m, start);
        };
      }
    } else if (opName === "save boards") {
      // The board naming plan 2003 is checked with Planning Center first,
      // unless 2003 is the plan followed. Nothing here changes the pair.
      if (pair.p !== "2003") {
        m.expect = "upcoming 1";
        m.on = (_label, fails) => {
          if (fails || upcoming["1"]!.some((x) => x.id === "2003")) return done(m);
          m.expect = "recent 1";
          m.on = () => done(m);
        };
      }
    }
    machines.set(op, m);
    return m;
  };

  for (const e of events) {
    if (e.kind === "start") {
      begin(e.op, opNames[e.op]!);
      continue;
    }
    if (e.kind === "scan") {
      const kindOf = opNames[e.op] ?? "";
      if ((kindOf.startsWith("mode ") || kindOf.startsWith("allowed ")) && reselectAge !== null) scan(reselect, reselectAge);
      continue;
    }
    if (!LOOKUPS.test(e.label) && e.label !== "setting save") continue;
    const kindOf = opNames[e.op] ?? "";
    let m = machines.get(e.op);
    if ((kindOf.startsWith("mode ") || kindOf.startsWith("allowed ")) && e.label !== "setting save") {
      m = reselect;
    }
    if (!m || m.expect !== e.label) {
      problems.push(`(model) ${opNames[e.op] ?? "an unknown operation"} read "${e.label}", the model expected ${m?.expect ? `"${m.expect}"` : "no read"}`);
      continue;
    }
    m.on(e.label, e.fails);
  }
  for (const [op, m] of machines) if (m.expect) problems.push(`(model) ${opNames[op]} never read "${m.expect}"`);
  if (reselect.expect) problems.push(`(model) Auto's scan never read "${reselect.expect}"`);
  return { pair, asked, problems };
}

// ── The scheduler ───────────────────────────────────────────────────────

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Run one seed's schedule; resolves to what broke, empty when nothing did. */
async function runSeed(seed: number): Promise<string[]> {
  random = rng(seed);
  pool = [];
  schedule = [];
  events = [];
  opNames = [];
  safety = [];
  frames = [];
  writes = [];
  edits = [];
  landed = [];
  failing = new Set();
  r4 = [];
  armed = null;
  saveFailed = false;
  rolloverOn = false;
  upcoming = random() < 0.15 ? NO_WEEK : WEEK;
  const mode = random() < 0.5 ? "auto" : "manual";
  ctl.state = { ...ctl.state, serviceTypeId: "1", serviceTypeName: "Sunday", planId: HELD.id, planTitle: HELD.title, planSeriesTitle: null, planDates: HELD.dates, planMode: mode, allowedServiceTypeIds: [] };
  ctl.teamMembers = [{ id: `m1:${HELD.id}` }];
  (ctl as unknown as { teamMembersKey: string | null }).teamMembersKey = `1:${HELD.id}`;
  // What each key's value was read for, as the loads keep it: plan 2001's.
  const loadedFor = (ctl as unknown as { loadedFor?: Map<string, string> }).loadedFor;
  loadedFor?.clear();
  for (const b of [...ctl.rawSlotsByBoard.keys()]) loadedFor?.set(`board:${b}`, `1:${HELD.id}`);
  for (const b of [...ctl.rawSlotsByBoard.keys()]) {
    const rows: unknown[] = [];
    readFor.set(rows, `1:${HELD.id}#0`);
    ctl.rawSlotsByBoard.set(b, rows);
  }
  disk = { t: "1", p: HELD.id };
  // A frame identical to the last one sent is dropped: a schedule ending where
  // an earlier one did would otherwise send nothing.
  ctl.lastBroadcastSig = null;
  const names = Object.keys(OPS);
  // Up to five, so a plan left and followed again across a save (a pick, a
  // save, a pick back) is one schedule among many.
  const count = 2 + Math.floor(random() * 4);
  const toStart: string[] = [];
  while (toStart.length < count) {
    const n = names[Math.floor(random() * names.length)]!;
    // Auto pressed again while its scan is out re-runs the scan.
    if (n === "mode Auto" || !toStart.includes(n)) toStart.push(n);
  }
  schedule.push(`start in ${mode}${upcoming === NO_WEEK ? ", no type has plans" : ""}, following 1:${HELD.id}`);
  const running: Promise<unknown>[] = [];
  recording = true;
  for (let step = 0; step < 600; step++) {
    if (toStart.length > 0 && (pool.length === 0 || random() < 0.3)) {
      const n = toStart.shift()!;
      const op = opNames.push(n) - 1;
      schedule.push(`start ${n}`);
      events.push({ kind: "start", op });
      running.push(opOf.run(op, () => OPS[n]!()).catch((err: unknown) => schedule.push(`${n} threw: ${String((err as Error)?.message ?? err)}`)));
    } else if (pool.length > 0) {
      const out = [pool.splice(Math.floor(random() * pool.length), 1)[0]!];
      // A second one at once, only if the two cannot both decide: the order two
      // decisions resume in is the runtime's, not the schedule's.
      if (pool.length > 0 && random() < 0.3) {
        const j = Math.floor(random() * pool.length);
        if (!(out[0]!.decides && pool[j]!.decides)) out.push(pool.splice(j, 1)[0]!);
      }
      schedule.push(`release ${out.map((o) => `${opNames[o.op] ?? "?"}: ${o.label}${o.fails && !o.label.includes("fails") ? " (fails)" : ""}`).join(" + ")}`);
      for (const o of out) o.go();
    } else if (toStart.length === 0) {
      await settle();
      if (pool.length === 0) break;
    }
    await settle();
  }
  await Promise.all(running);
  await Promise.resolve(ctl.reselectInFlight);
  await settle();
  recording = false;

  const broke = [...safety];
  if (pool.length > 0) broke.push(`awaits still pending at the end: ${pool.map((p) => p.label).join(", ")}`);
  const s = ctl.state;
  const pair = { t: s.serviceTypeId, p: s.planId };
  // The winner.
  const want = model(mode);
  broke.push(...want.problems);
  if (name(pair) !== name(want.pair)) broke.push(`(winner) the screens follow ${name(pair)}; under the rules they must follow ${name(want.pair)}`);
  for (const w of writes) if (!want.asked.has(name(w))) broke.push(`(winner) ${name(w)} was written, and no operation asked for it`);
  // (a)
  if (pair.p !== null && typeOf(pair.p) !== pair.t) broke.push(`(a) memory follows plan ${pair.p} under type ${pair.t}`);
  if (writes.length > 0 && name(writes.at(-1)!) !== name(pair)) broke.push(`(a) memory ${name(pair)} is not the last pair written, ${name(writes.at(-1)!)}`);
  // (b)
  if (!saveFailed && name(disk) !== name(pair)) broke.push(`(b) settings.json holds ${name(disk)}, memory ${name(pair)}`);
  if (saveFailed && disk.p !== null && typeOf(disk.p) !== disk.t) broke.push(`(b) settings.json holds plan ${disk.p} under type ${disk.t}`);
  // (c)
  const last = frames.at(-1);
  if (writes.length > 0 && (!last || name(last) !== name(pair))) broke.push(`(c) the displays were last sent ${last ? name(last) : "nothing"}, memory ${name(pair)}`);
  for (const f of frames) {
    if (f.p !== null && typeOf(f.p) !== f.t) broke.push(`(c) a frame showed plan ${f.p} under type ${f.t}`);
    if (f.names.some((n) => !n.startsWith(`m${f.t}:`))) broke.push(`(c) a frame of type ${f.t} showed names ${f.names.join(",")}`);
    if (f.rows.some((r) => r !== "empty" && r.split(":")[0] !== f.t)) broke.push(`(c) a frame of type ${f.t} showed rows read for ${f.rows.join(",")}`);
  }
  // (d), by pair, once every read has landed. A key (a board, the roster)
  // holds a read for the final pair whenever one landed since that pair was
  // last written; when every such read failed, it keeps what it showed, which
  // is never another type's (a board) or another plan's (the roster).
  const lastWrite = writes.map(name).lastIndexOf(name(pair)) + 1;
  const goodFor = (what: string): boolean => landed.some((l) => l.what === what && l.pair === name(pair) && l.afterWrites >= lastWrite);
  // A board is EITHER empty (its read for the pair failed while it held another
  // plan's rows) OR holds rows read for, or saved under, the pair followed.
  for (const [b, v] of ctl.rawSlotsByBoard) {
    const tag = tagOf(v).split("#")[0]!;
    if (tag !== "empty" && tag !== name(pair)) broke.push(`(d) board ${b} holds rows read for ${tag} while ${name(pair)} is followed`);
  }
  const roster = ctl.teamMembers.map((m) => m.id);
  if (goodFor("roster") ? roster.join() !== `m${name(pair)}` : roster.some((n) => n !== `m${name(pair)}`)) broke.push(`(d) the roster held is [${roster.join(", ")}] while ${name(pair)} is followed`);
  // Once a save for the pair has landed: exactly what it (or a later save of
  // that board) left, or a read begun after it. Empty only where no save for
  // the pair has landed since it was followed, here: the save landed while
  // another pair was followed, or another pair was followed after it.
  const followedAt = (n: number): string => (n === 0 ? `1:${HELD.id}` : name(writes[n - 1]!));
  for (const [i, e] of edits.entries()) {
    if (e.pair !== name(pair) || e.landed === null) continue;
    const tag = tagOf(ctl.rawSlotsByBoard.get(e.board));
    const at = tag.split("#")[1] ?? "";
    if (tag === "empty") {
      if (followedAt(e.landed) === e.pair && !writes.slice(e.landed).some((w) => name(w) !== e.pair)) broke.push(`(d) board ${e.board} shows nothing, though its save for ${e.pair} landed while that pair was followed`);
    } else if (at.startsWith("w") ? edits[Number(at.slice(1))]!.order < e.order : Number(at) <= e.after) {
      broke.push(`(d) board ${e.board} holds ${tag}, from before its save for ${e.pair} (edit ${i}, after read ${e.after})`);
    }
  }
  return [...new Set(broke)];
}

it("every seeded interleaving ends on the pair the rules name, and keeps it whole", async () => {
  const seeds = ONLY ? [Number(ONLY)] : SEEDS;
  const failures: string[] = [];
  for (const seed of seeds) {
    let broke: string[] = [];
    const lines = await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
      broke = await runSeed(seed);
    });
    if (saveFailed && !lines.some((l) => l.includes("settings.json could not record it"))) broke.push("(b) a save failed and nothing said so");
    if (broke.length > 0) {
      failures.push(`seed ${seed}:\n  ${broke.join("\n  ")}\n  schedule:\n    ${schedule.join("\n    ")}`);
      if (failures.length >= 3) break;
    }
  }
  if (ONLY) process.stdout.write(`# seed ${ONLY} schedule:\n#   ${schedule.join("\n#   ")}\n`);
  assert.deepEqual(
    failures,
    [],
    `${failures.join("\n\n")}\n\nReplay one seed: PLAN_INTERLEAVING_SEED=<seed> node scripts/run-tests.ts main/services/stage-controller.plan-interleavings.test.ts`,
  );
});

// ── Schedules worked out on paper ───────────────────────────────────────
//
// Each written as the scheduler would run it, with the pair the rules name as
// a literal, not from the model: a check that cannot share a mistake with it.

function scripted(mode: "auto" | "manual"): void {
  random = () => 0.99; // nothing fails but what `failing` names
  pool = [];
  schedule = [];
  events = [];
  opNames = [];
  safety = [];
  frames = [];
  writes = [];
  edits = [];
  landed = [];
  failing = new Set();
  saveFailed = false;
  rolloverOn = false;
  upcoming = WEEK;
  ctl.state = { ...ctl.state, serviceTypeId: "1", serviceTypeName: "Sunday", planId: HELD.id, planTitle: HELD.title, planSeriesTitle: null, planDates: HELD.dates, planMode: mode, allowedServiceTypeIds: [] };
  ctl.teamMembers = [{ id: `m1:${HELD.id}` }];
  (ctl as unknown as { teamMembersKey: string | null }).teamMembersKey = `1:${HELD.id}`;
  // Its own state, whatever the test before left: every board showing plan
  // 2001's rows (`1:2001#0`), read for 2001 as the loads keep it, and reads
  // numbered from 1, so a test can name the rows it expects.
  readSeq = 0;
  const loadedFor = (ctl as unknown as { loadedFor?: Map<string, string> }).loadedFor;
  loadedFor?.clear();
  for (const b of [...ctl.rawSlotsByBoard.keys()]) {
    loadedFor?.set(`board:${b}`, `1:${HELD.id}`);
    const rows: unknown[] = [];
    readFor.set(rows, `1:${HELD.id}#0`);
    ctl.rawSlotsByBoard.set(b, rows);
  }
  disk = { t: "1", p: HELD.id };
  ctl.lastBroadcastSig = null;
}
function start(n: string): Promise<unknown> {
  const op = opNames.push(n) - 1;
  events.push({ kind: "start", op });
  return opOf.run(op, () => OPS[n]!());
}
async function release(label: string, opName?: string): Promise<void> {
  const i = pool.findIndex((p) => p.label === label && (opName === undefined || opNames[p.op] === opName));
  assert.ok(i >= 0, `nothing pending: ${label}${opName ? ` of ${opName}` : ""}; pending: ${pool.map((p) => `${opNames[p.op]}: ${p.label}`).join(", ")}`);
  pool.splice(i, 1)[0]!.go();
  await settle();
}
/** As release, for a replay of a schedule found on one build: a read the build
 *  under test does not make is passed over, so the replay reaches its check. */
async function releaseIf(label: string, opName: string): Promise<void> {
  const i = pool.findIndex((p) => p.label === label && opNames[p.op] === opName);
  if (i >= 0) pool.splice(i, 1)[0]!.go();
  await settle();
}
async function drain(): Promise<void> {
  // Until nothing more is asked for over a few quiet turns: a read can be
  // asked for a little after the one before it lands.
  for (let i = 0, quiet = 0; i < 300 && quiet < 3; i++) {
    if (pool.length === 0) {
      quiet++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      continue;
    }
    quiet = 0;
    pool.shift()!.go();
    await settle();
  }
}
const followedNow = (): string => name({ t: ctl.state.serviceTypeId, p: ctl.state.planId });

it("on paper (N1): in Auto, a service type whose plans cannot be read is still followed, with no plan, and the failure is handed back", async () => {
  scripted("auto");
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    failing.add("upcoming 2");
    const choosing = start("type 2").then(() => null, (err: unknown) => err);
    await settle();
    await drain();
    const err = await choosing;
    assert.match(String((err as Error)?.message), /503/, "the plan read's failure was not handed back");
  });
  assert.equal(followedNow(), "2:null", "the type asked for was lost with its plan read");
  assert.equal(name(disk), "2:null");
});

it("on paper (N3a): a pick made after Auto was pressed is not replaced by Auto's own scan", async () => {
  scripted("manual");
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    const auto = start("mode Auto");
    await settle();
    const pick = start("pick 2003");
    await settle();
    await release("setting save"); // Auto applies; its scan starts reading
    await release("upcoming 1", "pick 2003"); // the pick applies
    await drain(); // the scan lands
    await Promise.all([auto, pick.catch(() => null)]);
    await Promise.resolve(ctl.reselectInFlight);
    await settle();
  });
  assert.equal(followedNow(), "1:2003", "the scan of the earlier press of Auto replaced the later pick");
});

it("on paper (N4a): a pick made after the rollover began is not replaced by the rollover's scan", async () => {
  scripted("auto");
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    const rolling = start("rollover");
    await settle();
    const pick = start("pick 2003");
    await settle();
    await release("end 2001"); // ended over an hour ago: the rollover's scan starts reading
    await release("upcoming 1", "pick 2003"); // the pick applies
    await drain(); // the scan lands
    await Promise.all([rolling, pick.catch(() => null)]);
    await settle();
  });
  assert.equal(followedNow(), "1:2003", "the rollover's scan replaced a pick made after the rollover began");
});

it("on paper (R6): a newer roster read that fails does not keep an older good one off the screen", async () => {
  scripted("manual");
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    const pick = start("pick 2002");
    await settle();
    await release("upcoming 1");
    await release("save"); // the pick's roster read is out
    const older = pool.find((p) => p.label === "roster 1:2002")!;
    const refresh = start("Refresh now"); // Manual: its own, newer roster read of 2002
    await settle();
    const newer = pool.find((p) => p.label === "roster 1:2002" && p !== older)!;
    newer.fails = true;
    pool.splice(pool.indexOf(newer), 1)[0]!.go();
    await settle();
    pool.splice(pool.indexOf(older), 1)[0]!.go();
    await settle();
    await drain();
    await Promise.all([pick.catch(() => null), refresh.catch(() => null)]);
  });
  assert.deepEqual(ctl.teamMembers.map((m) => m.id), ["m1:2002"], "the good roster read was kept off by a newer one that failed");
});

// ── A board read that fails on a plan change (review 7) ──────────────────

const { serviceCueRoutes } = await import("./routes/servicecue-routes.js");
const { callRoute } = await import("./routes/route-harness.js");
/** Each board's rows, by name, as `<pair>#<read>` (or `#w<edit>` for rows a save wrote). */
const rowsByName = (): Record<string, string> => Object.fromEntries([...ctl.rawSlotsByBoard].map(([b, v]) => [stageController.describeBoard(b), tagOf(v)]));
const boardNamed = (n: string): string => [...ctl.boards.keys()].find((b) => stageController.describeBoard(b) === n)!;
const boardTags = (): Record<string, string> => Object.fromEntries([...ctl.rawSlotsByBoard].map(([b, v]) => [ctl.boards.has(b) ? stageController.describeBoard(b) : b, tagOf(v).split("#")[0]!]));

it("on paper (R7-2a): a pick in Manual whose every board read fails shows those boards empty, never plan 2001's rows, and answers that it applied", async () => {
  scripted("manual");
  failing.add("roster 1:2002");
  failing.add("boards 1:2002");
  let reply: { status: number | null; json: unknown } = { status: null, json: null };
  const lines = await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    const op = opNames.push("pick 2002") - 1;
    events.push({ kind: "start", op });
    const answering = opOf.run(op, () => callRoute(serviceCueRoutes, "/api/plan", { method: "POST", body: { id: "2002" } })).catch((err: unknown) => ({ status: 500, json: String(err) }));
    await settle();
    await drain();
    reply = await within(answering, "the pick's reply");
    // Refresh now in Manual reads the roster again, and no boards: they stay as they are.
    failing.clear();
    const refresh = start("Refresh now");
    await settle();
    await drain();
    await refresh.catch(() => null);
  });
  assert.equal(followedNow(), "1:2002");
  assert.equal(name(disk), "1:2002");
  assert.deepEqual(Object.values(boardTags()), Object.values(boardTags()).map(() => "empty"), `a board shows another plan's rows: ${JSON.stringify(boardTags())}`);
  assert.equal(reply.status, 200, "the pick applied and was saved, and was answered as a failure");
  const body = reply.json as { planId: string; unreadBoards?: { name: string; why: string }[] };
  assert.equal(body.planId, "2002");
  assert.deepEqual((body.unreadBoards ?? []).map((b) => b.name).sort(), Object.keys(boardTags()).sort(), "the reply does not name the boards that could not be read");
  const said = lines.filter((l) => l.startsWith("[slots] a board could not be read for the plan followed, so it shows nothing until it is read again:"));
  assert.equal(said.length, Object.keys(boardTags()).length, JSON.stringify(lines.filter((l) => l.includes("[slots]"))));
  assert.ok(said.some((l) => l.includes('"Stage left"') && l.includes("1:2002")), said[0]);
});

it("on paper (seed 463530561): an edit saved for 1:2002, then 2003 and 2002 followed again with its board unread, never brings back plan 2001's rows", async () => {
  scripted("manual");
  const left = boardNamed("Stage left");
  const ops: Promise<unknown>[] = [];
  let pickReads = 0;
  let failed = false;
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    ops.push(start("Next plan").catch(() => null));
    await settle();
    await releaseIf("upcoming 1", "Next plan");
    await releaseIf("save", "Next plan");
    await releaseIf("roster 1:2002", "Next plan");
    ops.push(start("pick 2003").catch(() => null));
    await settle();
    await releaseIf("boards 1:2002", "Next plan");
    ops.push(start("slot edit").catch(() => null)); // saved under 1:2002, followed now
    await settle();
    await releaseIf("boards 1:2002", "Next plan");
    await releaseIf("slots save", "slot edit");
    await releaseIf("upcoming 1", "pick 2003"); // 1:2003 is followed
    await releaseIf("boards 1:2002", "slot edit");
    ops.push(start("pick 2002").catch(() => null));
    await settle();
    await releaseIf("boards 1:2002", "Next plan");
    await releaseIf("upcoming 1", "pick 2002"); // 1:2002 again
    // From here the pick of 2002's read of the edited board fails.
    for (let i = 0; i < 300 && pool.length > 0; i++) {
      const next = pool.shift()!;
      if (opNames[next.op] === "pick 2002" && next.label === "boards 1:2002" && ++pickReads === 2) failed = next.fails = true;
      next.go();
      await settle();
    }
    await Promise.all(ops);
  });
  assert.equal(followedNow(), "1:2002");
  assert.ok(failed, "the schedule did not reach the failed read");
  // Plan 2002 was followed again after the save, and its read failed while
  // the board held plan 2001's rows (the edit's read back was dropped when
  // 2003 was followed): nothing, until it is read again. Never 2001's rows.
  assert.equal(tagOf(ctl.rawSlotsByBoard.get(left)), "empty");
});
it("a service type picked in Manual reads no plans, and lands while Planning Center does not answer them", async () => {
  scripted("manual");
  const reads: string[] = [];
  const realUpcoming = pco.listUpcomingPlans;
  pco.listUpcomingPlans = async (t: string) => {
    reads.push(`upcoming ${t}`);
    throw new Error("Planning Center is unreachable");
  };
  try {
    await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
      const choosing = start("type 2");
      await settle();
      await drain();
      await choosing;
    });
  } finally {
    pco.listUpcomingPlans = realUpcoming;
  }
  assert.deepEqual(reads, [], "a Manual type change read the type's plans");
  assert.equal(followedNow(), "2:null");
});

// ── A save whose board cannot be read back (review 8) ────────────────────
//
// The rows a save wrote are known good and the followed plan's, so a board
// whose read after the save fails shows them; only rows of another plan give
// way to an empty board. The save is made, so its reply is the state, naming
// the board, and it is sent to the displays before the reply.

const { viewRoutes } = await import("./routes/view-routes.js");
const { boardRoutes } = await import("./routes/board-routes.js");
type Reply = { status: number | null; json: unknown };
const answered = (p: Promise<Reply>): Promise<Reply> => p.catch((err: unknown) => ({ status: 500, json: String(err) }));

/** R8-3: plan 2002's rows of Stage left as the file the save left holds them (read 4); read 5, the read back, failed. */
const R83_LEFT = "1:2002#4";
const START: Record<string, string> = { "display-1": "1:2002#1", "Stage left": "1:2002#2", "Stage right": "1:2002#3" };
/** What the last frame sent must show, board by board in the order it sends them. */
const framed = (byName: Record<string, string>): string[] => [...ctl.rawSlotsByBoard.keys()].map((b) => byName[stageController.describeBoard(b)]!);
/** Manual, plan 2002 picked and every board read for it, each board holding the read named in START. */
async function follow2002(): Promise<void> {
  scripted("manual");
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    const p = start("pick 2002");
    await settle();
    await drain();
    await p;
  });
  assert.deepEqual(rowsByName(), START, "the starting rows moved; renumber the rows below");
}
/** A request, run as an operation of the harness so its reads are held. */
function request(opName: string, route: Parameters<typeof callRoute>[0], path: string, body: unknown, method = "POST"): Promise<Reply> {
  const op = opNames.push(opName) - 1;
  events.push({ kind: "start", op });
  return answered(opOf.run(op, () => callRoute(route, path, { method, body })));
}

it("R8-1: a slot edit whose read back fails shows the rows it saved, sends them, and answers 200 naming the board", async () => {
  await follow2002();
  const left = boardNamed("Stage left");
  failing.add("boards 1:2002");
  frames = [];
  recording = true;
  let reply: Reply = { status: null, json: null };
  const lines = await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    const r = request("slot edit", viewRoutes, `/api/views/${slotsView()}/slots`, { slots: [LEAD] });
    await settle();
    await drain();
    reply = await within(r, "the slot edit's reply");
  });
  recording = false;
  assert.equal(tagOf(ctl.rawSlotsByBoard.get(left)), "1:2002#w0");
  assert.deepEqual(ctl.rawSlotsByBoard.get(left), [LEAD]);
  assert.deepEqual(frames.at(-1)?.rows, framed({ ...START, "Stage left": "1:2002#w0" }), "the displays were not sent the rows saved");
  assert.equal(reply.status, 200, `the edit was saved and answered as a failure: ${JSON.stringify(reply.json)}`);
  assert.deepEqual((reply.json as { unreadBoards?: unknown }).unreadBoards, [{ name: "Stage left", why: "Planning Center answered 503", shows: "saved" }]);
  assert.deepEqual(
    lines.filter((l) => l.startsWith("[slots] a board")).map((l) => l.slice(0, l.indexOf(" 503") + 4)), // the stack after it is the harness's
    [`[slots] a board could not be read back after a save, so it shows the layout the save left it with: "Stage left" (${left}) 1:2002 Error: Planning Center answered 503`],
  );
});

it("R8-1b: a read begun before the save, landing after its read back failed, does not put the old rows back", async () => {
  await follow2002();
  const left = boardNamed("Stage left");
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    // 2002 picked again: its board reads are out, begun before the save.
    const again = start("pick 2002");
    await settle();
    await release("upcoming 1", "pick 2002");
    await release("save", "pick 2002");
    await release("roster 1:2002", "pick 2002");
    const older = pool.filter((p) => p.label === "boards 1:2002");
    assert.equal(older.length, 1, "the pick's read of Stage left is not out");
    pool.splice(pool.indexOf(older[0]!), 1);
    const edit = start("slot edit").then(() => null, (err: unknown) => err);
    await settle();
    await release("slots save", "slot edit");
    const back = pool.find((p) => p.label === "boards 1:2002" && opNames[p.op] === "slot edit")!;
    back.fails = true;
    pool.splice(pool.indexOf(back), 1)[0]!.go();
    await settle();
    await edit;
    older[0]!.go(); // the older read of Stage left lands last
    await settle();
    await drain();
    await again.catch(() => null);
  });
  assert.equal(tagOf(ctl.rawSlotsByBoard.get(left)), "1:2002#w0", "a read begun before the save put the rows from before it back");
  assert.deepEqual(ctl.rawSlotsByBoard.get(left), [LEAD]);
});

it("R8-2: a save of two boards, the first read back failing, shows what it saved on that one and answers 200 naming it", async () => {
  await follow2002();
  const [left, right] = [boardNamed("Stage left"), boardNamed("Stage right")];
  let boardReads = 0;
  let reply: Reply = { status: null, json: null };
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    const r = request("save boards", boardRoutes, "/api/boards/slots", { boards: [{ boardId: left, slots: [LEAD] }, { boardId: right, slots: [LEAD] }] });
    await settle();
    for (let i = 0; i < 300 && pool.length > 0; i++) {
      const next = pool.shift()!;
      if (next.label.startsWith("boards") && ++boardReads === 1) next.fails = true;
      next.go();
      await settle();
    }
    reply = await within(r, "the save's reply");
  });
  assert.equal(boardReads, 2);
  assert.deepEqual(rowsByName(), { ...START, "Stage left": "1:2002#w0", "Stage right": "1:2002#5" });
  assert.deepEqual(ctl.rawSlotsByBoard.get(left), [LEAD]);
  assert.equal(reply.status, 200, `the boards were saved and answered as a failure: ${JSON.stringify(reply.json)}`);
  assert.deepEqual((reply.json as { unreadBoards?: unknown }).unreadBoards, [{ name: "Stage left", why: "Planning Center answered 503", shows: "saved" }]);
});

it("R8-3: an edit of another plan's layout reads back the board shown, and, that read failing, shows plan 2002's layout as the file holds it", async () => {
  await follow2002();
  failing.add("boards 1:2002");
  let boardReads = 0;
  let reply: Reply = { status: null, json: null };
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    const r = request("edit 2003", viewRoutes, `/api/views/${slotsView()}/slots`, { slots: [LEAD], target: { kind: "plan", planId: "2003", serviceTypeId: "1" } });
    await settle();
    for (let i = 0; i < 300 && pool.length > 0; i++) {
      const next = pool.shift()!;
      if (next.label.startsWith("boards")) boardReads++;
      next.go();
      await settle();
    }
    reply = await within(r, "the edit's reply");
  });
  assert.equal(followedNow(), "1:2002");
  assert.equal(boardReads, 1, "the board a screen shows was not read back after the save");
  // Plan 2002's rows as the file the save left holds them, never plan 2003's.
  assert.deepEqual(rowsByName(), { ...START, "Stage left": R83_LEFT });
  assert.equal(reply.status, 200, `the edit was saved and answered as a failure: ${JSON.stringify(reply.json)}`);
  assert.deepEqual((reply.json as { unreadBoards?: unknown }).unreadBoards, [{ name: "Stage left", why: "Planning Center answered 503", shows: "saved" }]);
  assert.equal((reply.json as { planId?: string }).planId, "2002");
});

it("Refresh now in Auto that moves the plan but cannot read a board answers 200 naming it", async () => {
  scripted("auto");
  ctl.state = { ...ctl.state, allowedServiceTypeIds: ["1"] };
  failing.add("boards 1:2002");
  let reply: Reply = { status: null, json: null };
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    const r = request("Refresh now", serviceCueRoutes, "/api/refresh", undefined);
    await settle();
    await drain();
    reply = await within(r, "the refresh's reply");
  });
  assert.equal(followedNow(), "1:2002");
  assert.equal(reply.status, 200, `the scan applied and was answered as a failure: ${JSON.stringify(reply.json)}`);
  assert.deepEqual((reply.json as { unreadBoards?: unknown }).unreadBoards, [
    { name: "display-1", why: "Planning Center answered 503", shows: "nothing" },
    { name: "Stage left", why: "Planning Center answered 503", shows: "nothing" },
    { name: "Stage right", why: "Planning Center answered 503", shows: "nothing" },
  ]);
});

it("R8-4: a board saved for plan 2001 while 2002 is followed shows nothing, never 2001's rows from before the save, when 2001 is followed again and its read fails", async () => {
  scripted("manual");
  const left = boardNamed("Stage left");
  let reads = 0;
  let failed = false;
  await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
    const edit = start("slot edit").catch(() => null); // saved under 1:2001, followed now
    await settle();
    for (let i = 0; i < 20 && !pool.some((p) => p.label === "slots save"); i++) {
      pool.shift()?.go();
      await settle();
    }
    const away = start("pick 2002").catch(() => null);
    await settle();
    await release("upcoming 1", "pick 2002"); // 1:2002 is followed; its board reads are held
    await release("save", "pick 2002");
    await release("slots save", "slot edit"); // the edit lands, for 2001
    await release("boards 1:2002", "slot edit"); // read back for the plan followed, 2002
    await within(edit, "the slot edit");
    const back = start("pick 2001").catch(() => null);
    await settle();
    // Plan 2001 again: its boards are read in order (display-1, Stage left,
    // Stage right), and its read of Stage left, the second, fails.
    for (let i = 0; i < 300 && pool.length > 0; i++) {
      const at = pool.findIndex((p) => opNames[p.op] !== "pick 2002");
      const next = pool.splice(at >= 0 ? at : 0, 1)[0]!;
      if (opNames[next.op] === "pick 2001" && next.label === "boards 1:2001" && ++reads === 2) failed = next.fails = true;
      next.go();
      await settle();
    }
    await within(Promise.all([away, back]), "the picks");
  });
  assert.equal(followedNow(), "1:2001");
  assert.ok(failed, "the schedule did not reach the failed read");
  // It held plan 2002's rows when 2001's read failed: nothing, until it is
  // read again. Never 2001's rows from before the edit (`1:2001#0`).
  assert.equal(tagOf(ctl.rawSlotsByBoard.get(left)), "empty");
});

// ── A read begun before a save, for a plan left and followed again (review 9)
//
// Plan 2002's read of Stage left (R1) is out and slow; 2003 is followed; a
// save for 2002 lands; 2002 is followed again. R1 read the file before the
// save, so it must never reach the screen, whether 2002's new read fails or
// lands after R1.

for (const third of ["fails", "lands late"] as const) {
  it(`F2: a read of plan 2002 begun before its save never shows, when 2002 is followed again and its new read ${third}`, async () => {
    await follow2002();
    const left = boardNamed("Stage left");
    const column = (): number => [...ctl.rawSlotsByBoard.keys()].indexOf(left);
    let r1: Pending | undefined;
    let r1Read = 0;
    let r3: Pending | undefined;
    frames = [];
    recording = true;
    // Every broadcast is a frame here. The controller drops one whose state
    // equals the last sent, and the state carries lastRefreshedAt to the
    // millisecond, so whether a load's closing frame was dropped depended on
    // the wall clock: on CI it was sent, locally mostly not.
    const own = stageController as unknown as { broadcast: () => void };
    const send = own.broadcast;
    own.broadcast = function () {
      ctl.lastBroadcastSig = null;
      send.call(stageController);
    };
    try {
    await captureConsoleDuringAsync(["log", "warn", "error", "info"], async () => {
      // 2002 picked again: its read of display-1 lands, its read of Stage left (R1) is held.
      const first = start("pick 2002").catch(() => null);
      await settle();
      await release("upcoming 1", "pick 2002");
      await release("save", "pick 2002");
      await release("roster 1:2002", "pick 2002");
      await release("boards 1:2002", "pick 2002");
      r1 = pool.splice(pool.findIndex((p) => p.label === "boards 1:2002"), 1)[0];
      r1Read = readSeq; // R1 is the last read begun
      // 2003 is followed; its board reads are held.
      const away = start("pick 2003").catch(() => null);
      await settle();
      await release("upcoming 1", "pick 2003");
      await release("save", "pick 2003");
      // The save for 2002 lands while 2003 is followed, and is read back for 2003.
      const op = opNames.push("edit 2002") - 1;
      events.push({ kind: "start", op });
      const edit = opOf.run(op, () => stageController.setViewSlots(slotsView(), [LEAD] as never, { kind: "plan", planId: "2002", serviceTypeId: "1" } as never)).catch(() => null);
      await settle();
      for (let i = 0; i < 20 && pool.some((p) => opNames[p.op] === "edit 2002"); i++) {
        pool.splice(pool.findIndex((p) => opNames[p.op] === "edit 2002"), 1)[0]!.go();
        await settle();
      }
      await within(edit, "the save");
      // 2002 again: display-1 lands, its read of Stage left (R3) fails or is held.
      const back = opOf.run(opNames.push("pick 2002 again") - 1, () => stageController.setPlan("2002")).catch(() => null);
      await settle();
      for (let i = 0; i < 20 && !pool.some((p) => opNames[p.op] === "pick 2002 again" && p.label === "boards 1:2002"); i++) {
        pool.splice(pool.findIndex((p) => opNames[p.op] === "pick 2002 again"), 1)[0]!.go();
        await settle();
      }
      await release("boards 1:2002", "pick 2002 again"); // display-1
      r3 = pool.splice(pool.findIndex((p) => opNames[p.op] === "pick 2002 again" && p.label === "boards 1:2002"), 1)[0];
      if (third === "fails") {
        r3!.fails = true;
        r3!.go();
        await settle();
      }
      r1!.go(); // R1, begun before the save, lands
      await settle();
      if (third === "lands late") {
        r3!.go();
        await settle();
      }
      await drain();
      await within(Promise.all([first, away, back]), "the picks");
    });
    } finally {
      delete (stageController as unknown as Record<string, unknown>).broadcast;
      recording = false;
    }
    assert.equal(followedNow(), "1:2002");
    const saw = frames.map((f) => f.rows[column()]!);
    assert.equal(r1Read, 5, "R1 is not read 5; renumber F2_EXPECT");
    // R1 (read 5) read the file before the save: in no frame, and not at the end.
    assert.ok(!saw.includes("1:2002#5"), `a frame showed R1's rows: ${JSON.stringify(saw)}`);
    assert.deepEqual({ end: tagOf(ctl.rawSlotsByBoard.get(left)), frames: saw }, F2_EXPECT[third]);
  });
}
// Stage left, at the end and in every frame sent. R1 is read 5; read 7 is
// plan 2003's rows the save read back, sent by the save. When R3 fails, 2002
// again sends nothing for Stage left, then R1's load closes with a frame that
// leaves Stage left as it is. When R3 lands late, R1's load closes first
// (Stage left still read 7), then R3's frame: read 9. Read 5, from before the
// save, is in none of them.
const F2_EXPECT: Record<string, { end: string; frames: string[] }> = {
  fails: { end: "empty", frames: ["1:2003#7", "empty", "empty"] },
  "lands late": { end: "1:2002#9", frames: ["1:2003#7", "1:2003#7", "1:2002#9"] },
};
