// Generated interleavings of everything that changes the plan the screens follow.
//
// Each round of review of the plan-switch races found one more interleaving.
// This test runs the real controller through a few hundred seeded schedules of
// two or three overlapping operations, each split at every await it makes
// (Planning Center reads, the settings save, the roster read, the board reads),
// and checks invariants after every schedule, instead of one hand-built order.
//
// Operations: a pick of a type-1 plan, a pick of a type-2 plan (it fails unless
// type 2 is followed when it starts), Next plan, a service type picked by hand
// (type 2, or type 3, which has no plans, so Auto clears to no plan), mode Auto,
// mode Manual, the hourly refresh and Refresh now (each a scan in Auto). The
// rollover is a scan too; its own path is covered in
// stage-controller.scan-overtaken.test.ts.
//
// Every await of interest is a deferred promise put in a pool; a seeded
// scheduler starts operations and releases pending awaits, one or two at once,
// in a seeded order. A settings save may be made to fail.
//
// Invariants, after every schedule (and, for the rules, at every apply):
//   (a) memory follows one pair, its plan a plan of its type, the pair the last
//       write produced;
//   (b) settings.json holds that pair, or, when a save was made to fail, a whole
//       pair, with the could-not-record line said;
//   (c) the last frame sent is that pair, and no frame showed a plan, names or
//       rows under another service type;
//   (d) the rows and the roster held were read for that pair;
//   (e) the rules: a scan applies only in Auto, and only if nothing that started
//       after it has applied; a pick or service type only if no pick or service
//       type that started after it has applied; and every apply writes the pair
//       in the same synchronous run as the check that let it through (no await
//       between them), the write never happening without such a check.
//
// The seeds are the fixed list SEEDS below. A failure prints the seed and its
// schedule. To replay one seed alone:
//   PLAN_INTERLEAVING_SEED=<seed> node scripts/run-tests.ts main/services/stage-controller.plan-interleavings.test.ts

import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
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

/** 240 seeds, fixed: the same schedules on every run and every machine. */
const SEEDS = Array.from({ length: 240 }, (_, i) => 1009 + i * 7919);
const ONLY = process.env.PLAN_INTERLEAVING_SEED;

type Pair = { t: string | null; p: string | null };
const ctl = stageController as unknown as {
  state: StageState;
  teamMembers: { id: string }[];
  rawSlotsByBoard: Map<string, unknown>;
  reselectInFlight: Promise<void> | null;
  reselectAgain: boolean;
  lastBroadcastSig: string | null;
  refreshServiceWindows: () => Promise<void>;
  planTurnApplied: (turn: number, by: string) => void;
  follow: (type: { id: string; name: string } | null, plan: { id: string } | null) => unknown;
};
const pco = pcoServicesApi as unknown as Record<string, unknown>;
const live = pcoLive as unknown as Record<string, unknown>;
const slots = slotsStore as unknown as Record<string, unknown>;
const store = settingsStore as unknown as Record<string, unknown>;
const real = {
  pco: { ...pco },
  getServiceEnd: live.getServiceEnd,
  resolve: slots.resolve,
  adopt: slots.adoptDefaultInto,
  patch: store.patch,
  windows: ctl.refreshServiceWindows,
  planTurnApplied: ctl.planTurnApplied,
  follow: ctl.follow,
};

const plan = (id: string, day: string) => ({ id, title: `Plan ${id}`, seriesTitle: null, sortDate: `2026-12-${day}T15:00:00Z`, dates: `Dec ${day}` });
const HELD = plan("2001", "20");
const UPCOMING: Record<string, ReturnType<typeof plan>[]> = {
  "1": [plan("2002", "24"), plan("2003", "26")],
  "2": [plan("3001", "23"), plan("3002", "27")],
  "3": [],
};
const TYPES = [{ id: "1", name: "Sunday" }, { id: "2", name: "Youth" }, { id: "3", name: "Empty" }];
/** The service type a plan belongs to, by its id. */
const typeOf = (p: string | null): string | null => (p === null ? null : p.startsWith("3") ? "2" : "1");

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

type Pending = { label: string; go: () => void };
let pool: Pending[] = [];
let random: () => number = Math.random; // replaced per schedule before any use
let schedule: string[] = [];
let disk: Pair = { t: null, p: null };
let saveFailed = false;
let violations: string[] = [];
let frames: { t: string | null; p: string | null; names: string[]; rows: string[] }[] = [];
let recording = false;
let writes: Pair[] = [];
let applies: { turn: number; by: string }[] = [];
let armed: { turn: number; by: string } | null = null;
const readFor = new WeakMap<object, string>();

/** A value the operation waits on, held in the pool until the scheduler lets it go. */
function held<T>(label: string, value: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    pool.push({
      label,
      go: () => {
        try {
          resolve(value());
        } catch (err) {
          reject(err);
        }
      },
    });
  });
}
const rowsHeld = (): string[] => [...ctl.rawSlotsByBoard.values()].map((v) => readFor.get(v as object) ?? "empty");

addBroadcastListener((channel, payload) => {
  if (!recording || channel !== "stage:state-changed") return;
  const s = payload as StageState;
  frames.push({ t: s.serviceTypeId, p: s.planId, names: ctl.teamMembers.map((m) => m.id), rows: rowsHeld() });
});

before(async () => {
  ctl.refreshServiceWindows = async () => {};
  setPcoAccount(pcoHttp, "app", "secret");
  stubPcoRequest(pcoHttp, () => jsonApi([]));
  live.getServiceEnd = async () => null;
  pco.listPersonPrepTags = async () => [];
  pco.listServiceTypes = () => held("types", () => TYPES);
  pco.listUpcomingPlans = (t: string) => held(`upcoming ${t}`, () => UPCOMING[t] ?? []);
  pco.listRecentPlans = (t: string) => held(`recent ${t}`, () => (t === "1" ? [HELD] : []));
  pco.listTeamMembers = (t: string, p: string) => held(`roster ${t}:${p}`, () => [{ id: `m${t}:${p}`, name: "Person A", personId: null, photoUrl: null, teamPositionName: null, teamName: null, status: "C", notes: null }]);
  const board = (t: string | null, p: string | null) =>
    held(`boards ${t}:${p}`, () => {
      const rows: unknown[] = [];
      readFor.set(rows, `${t}:${p}`);
      return rows;
    });
  slots.resolve = (_b: string, t: string | null, p: string | null) => board(t, p);
  slots.adoptDefaultInto = (_b: string, t: string | null, p: string | null) => board(t, p);
  // settings.json, faithful to the store's queue: a write lands when it is
  // called, in call order; its caller hears on release. One may fail.
  store.patch = (patch: Record<string, unknown>) => {
    const pairSave = "planId" in patch;
    const fails = pairSave && random() < 0.08;
    if (fails) saveFailed = true;
    else if (pairSave) disk = { t: patch.serviceTypeId as string | null, p: patch.planId as string | null };
    return held(`save${fails ? " (fails)" : ""}`, () => {
      if (fails) throw new Error("ENOSPC: no space left on device");
      return {};
    });
  };
  // The rules (e), checked where they happen.
  ctl.planTurnApplied = function (this: unknown, turn: number, by: string) {
    const isScan = by === "scan";
    const isChoice = by === "pick" || by === "service type";
    if (isScan && ctl.state.planMode !== "auto") violations.push(`a scan (turn ${turn}) applied in Manual`);
    for (const a of applies) {
      if (a.turn <= turn) continue;
      if (isScan) violations.push(`a scan (turn ${turn}) applied after ${a.by} (turn ${a.turn}, newer) had`);
      if (isChoice && (a.by === "pick" || a.by === "service type")) violations.push(`${by} (turn ${turn}) applied after ${a.by} (turn ${a.turn}, newer) had`);
    }
    applies.push({ turn, by });
    (real.planTurnApplied as (t: number, b: string) => void).call(stageController, turn, by);
    if (by === "mode change") return;
    armed = { turn, by };
    const mine = armed;
    queueMicrotask(() => {
      if (armed === mine) violations.push(`${by} (turn ${turn}) passed its check, then awaited before writing the pair`);
    });
  };
  ctl.follow = function (this: unknown, type, p) {
    if (!armed) violations.push(`the pair ${type?.id ?? null}:${p?.id ?? null} was written with no check just before it`);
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
  live.getServiceEnd = real.getServiceEnd;
  slots.resolve = real.resolve;
  slots.adoptDefaultInto = real.adopt;
  store.patch = real.patch;
  ctl.refreshServiceWindows = real.windows;
  ctl.planTurnApplied = real.planTurnApplied as typeof ctl.planTurnApplied;
  ctl.follow = real.follow as typeof ctl.follow;
  restorePcoRequest(pcoHttp);
  stageController.pauseBackgroundWork();
});

const OPS: Record<string, () => Promise<unknown>> = {
  "pick 2002": () => stageController.setPlan("2002"),
  "pick 3002": () => stageController.setPlan("3002"),
  "Next plan": () => stageController.selectNextPlan(),
  "type 2": () => stageController.setServiceType("2"),
  "type 3": () => stageController.setServiceType("3"),
  "mode Auto": () => stageController.setPlanMode("auto"),
  "mode Manual": () => stageController.setPlanMode("manual"),
  "hourly refresh": () => stageController.refresh(false),
  "Refresh now": () => stageController.refresh(true),
};

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Run one seed's schedule; resolves to what broke, empty when nothing did. */
async function runSeed(seed: number): Promise<string[]> {
  random = rng(seed);
  pool = [];
  schedule = [];
  violations = [];
  frames = [];
  writes = [];
  applies = [];
  armed = null;
  saveFailed = false;
  const mode = random() < 0.5 ? "auto" : "manual";
  ctl.state = { ...ctl.state, serviceTypeId: "1", serviceTypeName: "Sunday", planId: HELD.id, planTitle: HELD.title, planSeriesTitle: null, planDates: HELD.dates, planMode: mode, allowedServiceTypeIds: [] };
  ctl.teamMembers = [{ id: `m1:${HELD.id}` }];
  for (const b of [...ctl.rawSlotsByBoard.keys()]) {
    const rows: unknown[] = [];
    readFor.set(rows, `1:${HELD.id}`);
    ctl.rawSlotsByBoard.set(b, rows);
  }
  disk = { t: "1", p: HELD.id };
  // A frame identical to the last one sent is dropped: a schedule ending where
  // an earlier one did would otherwise send nothing.
  ctl.lastBroadcastSig = null;
  const names = Object.keys(OPS);
  const count = 2 + Math.floor(random() * 2);
  const toStart: string[] = [];
  while (toStart.length < count) {
    const n = names[Math.floor(random() * names.length)]!;
    if (!toStart.includes(n)) toStart.push(n);
  }
  schedule.push(`start in ${mode}, following 1:${HELD.id}`);
  const running: Promise<unknown>[] = [];
  recording = true;
  for (let step = 0; step < 400; step++) {
    const startNow = toStart.length > 0 && (pool.length === 0 || random() < 0.35);
    if (startNow) {
      const n = toStart.shift()!;
      schedule.push(`start ${n}`);
      running.push(OPS[n]!().catch((err: unknown) => schedule.push(`${n} threw: ${String((err as Error)?.message ?? err)}`)));
    } else if (pool.length > 0) {
      const many = pool.length > 1 && random() < 0.3 ? 2 : 1;
      const out: Pending[] = [];
      for (let k = 0; k < many; k++) out.push(pool.splice(Math.floor(random() * pool.length), 1)[0]!);
      schedule.push(`release ${out.map((o) => o.label).join(" + ")}`);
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
  const broke = [...violations];
  if (pool.length > 0) broke.push(`awaits still pending at the end: ${pool.map((p) => p.label).join(", ")}`);
  const s = ctl.state;
  const pair = { t: s.serviceTypeId, p: s.planId };
  const name = (x: Pair) => `${x.t}:${x.p}`;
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
  // (d)
  const rows = rowsHeld().filter((r) => r !== name(pair));
  if (rows.length > 0) broke.push(`(d) the rows held were read for ${rowsHeld().join(", ")} while ${name(pair)} is followed`);
  const roster = ctl.teamMembers.map((m) => m.id).filter((n) => n !== `m${name(pair)}`);
  if (roster.length > 0) broke.push(`(d) the roster held is ${roster.join(", ")} while ${name(pair)} is followed`);
  return [...new Set(broke)];
}

it("every seeded interleaving keeps one whole pair, and the newest choice under the rules", async () => {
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
