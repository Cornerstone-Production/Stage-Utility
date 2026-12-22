// A list edit whose save fails leaves the list as the disk has it.
//
// The OSC, RossTalk and wireless target lists and the automation rules changed
// their array in memory and then saved it. When the save failed (a full disk, a
// store refusing saves) the route answered 500, but the manager went on acting on
// a target or rule the disk never took: the next save that landed wrote it, and a
// restart without one dropped it. failed-setter-save.test.ts holds the managers'
// scalar setters to the same rule.
//
// A list is not a scalar. An edit reads the list, changes it and writes it whole,
// so two edits built from the same list overwrite each other. Moving the
// assignment after the save is not enough on its own: two adds would both land,
// the second written without the first, and the first caller, told it saved,
// would have lost its target. So the cases below settle two overlapping edits in
// every order, both landing included, and check the list in memory against what
// the last save that landed wrote.
//
// Taking something out of service is the deliberate exception, as RossTalk
// simulate ON is (failed-setter-save.test.ts): see "out of service at once" below.
//
// The saves are stubs the test settles by hand, recording what each was asked to
// write. Each list also runs once against its real store with the file replaced by
// a non-empty directory, so the atomic rename fails as a full disk would.

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { Rule } from "../types/automation.js";

const TMP = tempDataDir("stage-failed-list-", { home: true });

const { oscManager } = await import("./osc-manager.js");
const { oscStore } = await import("./osc-store.js");
const { rosstalkManager } = await import("./rosstalk-manager.js");
const { rosstalkSettings, rosstalkTargets } = await import("./rosstalk-store.js");
const { wirelessManager } = await import("./wireless-manager.js");
const { wirelessStore } = await import("./wireless-store.js");
const { automationEngine } = await import("./automation-engine.js");
const { automationStore } = await import("./automation-store.js");
const { secretsStore } = await import("./secrets.js");
const { wirelessSecretSlot } = await import("./wireless-credentials.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

type Held = { payload: unknown; resolve: () => void; reject: (e: Error) => void };

/** Replace `owner[method]` with a stub whose every call waits for the test to settle it. */
function holdSaves(t: { after: (fn: () => void) => void }, owner: object, method: string): Held[] {
  const bag = owner as Record<string, unknown>;
  const real = bag[method];
  const pending: Held[] = [];
  bag[method] = (payload: unknown) =>
    new Promise<void>((resolve, reject) => pending.push({ payload: structuredClone(payload), resolve, reject }));
  t.after(() => {
    bag[method] = real;
    // A case that failed before settling a save would leave the list's edits
    // queued behind it, and every later case on that list waiting forever.
    // Settling twice is a no-op, so this only reaches the ones left out.
    for (const held of pending) held.reject(new Error("left unsettled by the test"));
  });
  return pending;
}

/**
 * The `i`th held save, once it has been made. An edit is built from the list the
 * edit before it left, so the second save is made only once the first has
 * settled: a test settles one, then waits here for the next. Bounded by time, not
 * ticks, because the wireless edit reads and writes secrets.bin on the way.
 */
async function heldSave(pending: Held[], i: number): Promise<Held> {
  const deadline = Date.now() + 5000;
  while (pending.length <= i && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
  assert.ok(pending[i], `save ${i + 1} was never made`);
  return pending[i];
}

const FULL = (): Error => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });

/** A promise's rejection, handled now and asserted later. */
function settled(p: Promise<unknown>): Promise<{ ok: true } | { ok: false; err: unknown }> {
  return p.then(
    () => ({ ok: true as const }),
    (err: unknown) => ({ ok: false as const, err }),
  );
}

// ── The lists ────────────────────────────────────────────────────────────────

const asRows = (x: unknown) => x as Record<string, unknown>[];
const internals = <T>(owner: object) => owner as unknown as Record<string, T>;

const oscTarget = (id: string, enabled = false) => ({
  id,
  name: id.toUpperCase(),
  enabled,
  connection: "disconnected" as const,
  message: null,
  config: { port: 8000 },
});
const rossTarget = (id: string, enabled = false) => ({
  id,
  name: id.toUpperCase(),
  enabled,
  connection: "disconnected" as const,
  message: null,
  config: { port: 7788, family: "carbonite" as const },
});
const wirelessConn = (id: string) => ({
  id,
  name: id.toUpperCase(),
  providerId: "none",
  enabled: false,
  connection: "disconnected" as const,
  message: null,
  config: {},
});
const rule = (id: string, enabled = false): Rule => ({
  id,
  name: id.toUpperCase(),
  enabled,
  trigger: { id: "pco.service-started", params: {} },
  conditions: [],
  action: { id: "log.message", params: { message: id } },
  cooldownSec: 0,
  oncePerService: false,
});

/** The persisted fields of a row, for comparing memory with what a save wrote. */
const configRow = (r: object) => {
  const { connection: _c, message: _m, ...rest } = r as Record<string, unknown>;
  return rest;
};

interface List {
  name: string;
  owner: object;
  method: string;
  /** The list in memory, as the save writes it. */
  rows: () => Record<string, unknown>[];
  /** What a held save was asked to write, as rows. */
  saved: (payload: unknown) => Record<string, unknown>[];
  /** Put the list back to entries "a" and "b". */
  seed: () => void;
  add: (n: 1 | 2) => Promise<unknown>;
  rename: (n: 1 | 2) => Promise<unknown>;
  remove?: (n: 1 | 2) => Promise<unknown>;
}

/** Forget withdrawals a previous case left, so each case starts from its seed alone. */
function clearWithdrawals(owner: object): void {
  internals<{ withdrawn?: Map<string, unknown> } | undefined>(owner).saved?.withdrawn?.clear();
}

const lists: List[] = [
  {
    name: "osc targets",
    owner: oscStore,
    method: "save",
    rows: () => oscManager.listTargets().map(configRow),
    // Every save marks its targets as kept since off meant off (osc-store.ts
    // readAsSwitchedOn); the mark is the file's, not a field of the list.
    saved: (p) => asRows(p).map(({ offMeansOff: _o, ...r }) => r),
    seed: () => {
      clearWithdrawals(oscManager);
      internals<unknown>(oscManager).targets = [oscTarget("a"), oscTarget("b")];
    },
    add: (n) => oscManager.addTarget({ name: `N${n}` }),
    rename: (n) => oscManager.updateTarget({ id: "a", patch: { name: `U${n}` } }),
  },
  {
    name: "rosstalk targets",
    owner: rosstalkTargets,
    method: "save",
    rows: () => rosstalkManager.listTargets().map(configRow),
    saved: (p) => p as Record<string, unknown>[],
    seed: () => {
      clearWithdrawals(rosstalkManager);
      internals<unknown>(rosstalkManager).targets = [rossTarget("a"), rossTarget("b")];
    },
    add: (n) => rosstalkManager.addTarget({ name: `N${n}` }),
    rename: (n) => rosstalkManager.updateTarget({ id: "a", patch: { name: `U${n}` } }),
  },
  {
    name: "wireless connections",
    owner: wirelessStore,
    method: "save",
    rows: () => wirelessManager.listConnections().map(configRow),
    saved: (p) => p as Record<string, unknown>[],
    seed: () => {
      internals<unknown>(wirelessManager).connections = [wirelessConn("a"), wirelessConn("b")];
    },
    add: (n) => wirelessManager.addConnection({ name: `N${n}` }),
    rename: (n) => wirelessManager.updateConnection({ id: "a", patch: { name: `U${n}` } }),
    remove: (n) => wirelessManager.removeConnection({ id: n === 1 ? "a" : "b" }),
  },
  {
    name: "automation rules",
    owner: automationStore,
    method: "saveRules",
    rows: () => automationEngine.listRules() as unknown as Record<string, unknown>[],
    saved: (p) => p as Record<string, unknown>[],
    seed: () => {
      clearWithdrawals(automationEngine);
      internals<unknown>(automationEngine).rules = [rule("a"), rule("b")];
    },
    add: (n) => automationEngine.addRule({ ...rule("x"), name: `N${n}` }),
    rename: (n) => automationEngine.updateRule("a", { name: `U${n}` }),
  },
];

/** Did edit `n` of `op` take effect in these rows? */
function shows(op: "add" | "rename" | "remove", rows: Record<string, unknown>[], n: 1 | 2): boolean {
  if (op === "add") return rows.some((r) => r.name === `N${n}`);
  if (op === "rename") return rows.find((r) => r.id === "a")?.name === `U${n}`;
  return !rows.some((r) => r.id === (n === 1 ? "a" : "b"));
}

before(async () => {
  // Read every store once, so no failing file is ever READ (a failed read
  // refuses every later save for the life of the process: data-store.ts).
  await oscManager.init();
  await rosstalkManager.init();
  await wirelessManager.init();
  await automationStore.loadRules();
});
after(() => {
  oscManager.stop();
  rosstalkManager.stopAll();
});

for (const list of lists) {
  const ops = (["add", "rename", "remove"] as const).filter((op) => op !== "remove" || list.remove);
  for (const op of ops) {
    const edit = (n: 1 | 2) => (op === "add" ? list.add(n) : op === "rename" ? list.rename(n) : list.remove!(n));
    describe(`${list.name}: ${op}`, () => {
      beforeEach(() => list.seed());

      it("a failed save leaves the list as it was, and says so to the caller", async (t) => {
        const pending = holdSaves(t, list.owner, list.method);
        const start = list.rows();
        const call = edit(1);
        (await heldSave(pending, 0)).reject(FULL());
        await assert.rejects(call, /no space left/);
        assert.deepEqual(list.rows(), start, "memory kept an edit the disk never took");
      });

      it("two that both fail leave the start", async (t) => {
        const pending = holdSaves(t, list.owner, list.method);
        const start = list.rows();
        const first = settled(edit(1));
        const second = settled(edit(2));
        (await heldSave(pending, 0)).reject(FULL());
        (await heldSave(pending, 1)).reject(FULL());
        assert.equal((await first).ok, false);
        assert.equal((await second).ok, false);
        assert.deepEqual(list.rows(), start);
      });

      it("the first fails and the second lands: the list is what landed, without the first", async (t) => {
        const pending = holdSaves(t, list.owner, list.method);
        const first = settled(edit(1));
        const second = settled(edit(2));
        (await heldSave(pending, 0)).reject(FULL());
        const landed = await heldSave(pending, 1);
        landed.resolve();
        assert.equal((await first).ok, false);
        assert.equal((await second).ok, true);
        assert.deepEqual(list.rows(), list.saved(landed.payload), "memory is not what the disk has");
        assert.ok(!shows(op, list.rows(), 1), "an edit the caller was told failed reached the disk with the next one");
        assert.ok(shows(op, list.rows(), 2));
      });

      it("the first lands and the second fails: the list is what the first saved", async (t) => {
        const pending = holdSaves(t, list.owner, list.method);
        const first = settled(edit(1));
        const second = settled(edit(2));
        const landed = await heldSave(pending, 0);
        landed.resolve();
        (await heldSave(pending, 1)).reject(FULL());
        assert.equal((await first).ok, true);
        assert.equal((await second).ok, false);
        assert.deepEqual(list.rows(), list.saved(landed.payload), "memory is not what the disk has");
        assert.ok(shows(op, list.rows(), 1));
        assert.ok(!shows(op, list.rows(), 2));
      });

      it("both land: the list is what the second saved, and neither edit is lost", async (t) => {
        const pending = holdSaves(t, list.owner, list.method);
        const first = settled(edit(1));
        const second = settled(edit(2));
        (await heldSave(pending, 0)).resolve();
        const last = await heldSave(pending, 1);
        last.resolve();
        assert.equal((await first).ok, true);
        assert.equal((await second).ok, true);
        assert.deepEqual(list.rows(), list.saved(last.payload), "memory is not what the disk has");
        // A rename replaces the one before it; an add or a removal sits beside it.
        if (op !== "rename") assert.ok(shows(op, list.saved(last.payload), 1), "the second save was built without the first, which it took off the disk");
        assert.ok(shows(op, list.rows(), 2));
      });
    });
  }
}

// ── Out of service at once ───────────────────────────────────────────────────
//
// Removing or switching off a RossTalk target, an OSC target or an automation
// rule takes it out of service: no cue reaches the switcher through it, no button
// sends to it, the rule stops firing. That is the
// safe state, so it applies at once and stays applied when its save fails, as
// RossTalk simulate ON does. Waiting for the save would leave a full disk keeping a
// rule firing that the operator had just stopped. The failure is said on the
// list's tag and rethrown, and the change rides the next save that lands; until one
// does, a restart brings the entry back.
//
// The other direction waits, like everything above: adding, switching on and
// re-addressing are what put something in service.

interface Withdrawal {
  name: string;
  tag: string;
  owner: object;
  method: string;
  saved: (payload: unknown) => Record<string, unknown>[];
  /** "a" enabled, "b" disabled. */
  seed: () => void;
  withdraw: () => Promise<unknown>;
  /** Is "a" out of service in memory? */
  out: () => boolean;
  /** Is "a" out of service in what this save wrote? */
  outIn: (rows: Record<string, unknown>[]) => boolean;
  /** An unrelated edit: rename "b". */
  other: () => Promise<unknown>;
  /** Switch "a" back on, where switching off is the withdrawal. */
  restore?: () => Promise<unknown>;
}

const rossConns = () => internals<Map<string, unknown>>(rosstalkManager).conns;
const oscKeepalives = () => internals<Map<string, unknown>>(oscManager).subTimers;
/** "a" sends a keepalive, which taking it out of service must stop at once. Port 9
 *  on loopback is the discard service: nothing on this machine acts on it. */
const seedOsc = () => {
  clearWithdrawals(oscManager);
  internals<unknown>(oscManager).targets = [
    { ...oscTarget("a", true), config: { host: "127.0.0.1", port: 9, subscribeAddress: "/keepalive", subscribeIntervalSec: 60 } },
    oscTarget("b"),
  ];
  oscManager.reapply();
  assert.ok(oscKeepalives().has("a"), "the seed has no keepalive to stop");
};
const gone = (rows: Record<string, unknown>[]) => !rows.some((r) => r.id === "a");
const off = (rows: Record<string, unknown>[]) => rows.find((r) => r.id === "a")?.enabled === false;

const withdrawals: Withdrawal[] = [
  {
    name: "removing a RossTalk target",
    tag: "[rosstalk]",
    owner: rosstalkTargets,
    method: "save",
    saved: (p) => p as Record<string, unknown>[],
    seed: () => {
      clearWithdrawals(rosstalkManager);
      internals<unknown>(rosstalkManager).targets = [rossTarget("a", true), rossTarget("b")];
      (rosstalkManager as unknown as { reapply: () => void }).reapply();
    },
    withdraw: () => rosstalkManager.removeTarget({ id: "a" }),
    out: () => gone(asRows(rosstalkManager.listTargets())) && !rossConns().has("a"),
    outIn: gone,
    other: () => rosstalkManager.updateTarget({ id: "b", patch: { name: "B2" } }),
  },
  {
    name: "switching off a RossTalk target",
    tag: "[rosstalk]",
    owner: rosstalkTargets,
    method: "save",
    saved: (p) => p as Record<string, unknown>[],
    seed: () => {
      clearWithdrawals(rosstalkManager);
      internals<unknown>(rosstalkManager).targets = [rossTarget("a", true), rossTarget("b")];
      (rosstalkManager as unknown as { reapply: () => void }).reapply();
    },
    withdraw: () => rosstalkManager.updateTarget({ id: "a", patch: { enabled: false } }),
    out: () => off(asRows(rosstalkManager.listTargets())) && !rossConns().has("a"),
    outIn: off,
    other: () => rosstalkManager.updateTarget({ id: "b", patch: { name: "B2" } }),
    restore: () => rosstalkManager.updateTarget({ id: "a", patch: { enabled: true } }),
  },
  {
    name: "removing an OSC target",
    tag: "[osc]",
    owner: oscStore,
    method: "save",
    saved: (p) => p as Record<string, unknown>[],
    seed: seedOsc,
    withdraw: () => oscManager.removeTarget({ id: "a" }),
    out: () => gone(asRows(oscManager.listTargets())) && !oscKeepalives().has("a"),
    outIn: gone,
    other: () => oscManager.updateTarget({ id: "b", patch: { name: "B2" } }),
  },
  {
    name: "switching off an OSC target",
    tag: "[osc]",
    owner: oscStore,
    method: "save",
    saved: (p) => p as Record<string, unknown>[],
    seed: seedOsc,
    withdraw: () => oscManager.updateTarget({ id: "a", patch: { enabled: false } }),
    out: () => off(asRows(oscManager.listTargets())) && !oscKeepalives().has("a"),
    outIn: off,
    other: () => oscManager.updateTarget({ id: "b", patch: { name: "B2" } }),
    restore: () => oscManager.updateTarget({ id: "a", patch: { enabled: true } }),
  },
  {
    name: "removing an automation rule",
    tag: "[automation]",
    owner: automationStore,
    method: "saveRules",
    saved: (p) => p as Record<string, unknown>[],
    seed: () => {
      clearWithdrawals(automationEngine);
      internals<unknown>(automationEngine).rules = [rule("a", true), rule("b")];
    },
    withdraw: () => automationEngine.removeRule("a"),
    out: () => gone(asRows(automationEngine.listRules())),
    outIn: gone,
    other: () => automationEngine.updateRule("b", { name: "B2" }),
  },
  {
    name: "switching off an automation rule",
    tag: "[automation]",
    owner: automationStore,
    method: "saveRules",
    saved: (p) => p as Record<string, unknown>[],
    seed: () => {
      clearWithdrawals(automationEngine);
      internals<unknown>(automationEngine).rules = [rule("a", true), rule("b")];
    },
    withdraw: () => automationEngine.updateRule("a", { enabled: false }),
    out: () => off(asRows(automationEngine.listRules())),
    outIn: off,
    other: () => automationEngine.updateRule("b", { name: "B2" }),
    restore: () => automationEngine.updateRule("a", { enabled: true }),
  },
];

for (const w of withdrawals) {
  describe(`out of service at once: ${w.name}`, () => {
    beforeEach(() => w.seed());

    it("applies before its save has landed", async (t) => {
      const pending = holdSaves(t, w.owner, w.method);
      const call = w.withdraw();
      assert.ok(w.out(), "it waited for its save, still in service meanwhile");
      (await heldSave(pending, 0)).resolve();
      await call;
      assert.ok(w.out());
    });

    it(`stays out when its save fails, and says so on ${w.tag}`, async (t) => {
      const warned = captureConsole(t, "warn");
      const pending = holdSaves(t, w.owner, w.method);
      const call = w.withdraw();
      (await heldSave(pending, 0)).reject(FULL());
      await assert.rejects(call, /no space left/);
      assert.ok(w.out(), "a failed save put it back in service");
      assert.ok(
        warned.some((l) => l.includes(w.tag) && /until a restart/.test(l)),
        `the failed save was not logged: ${warned.join("|")}`,
      );
    });

    it("the next save that lands carries it to disk", async (t) => {
      captureConsole(t, "warn");
      const pending = holdSaves(t, w.owner, w.method);
      await assert.rejects(Promise.all([w.withdraw(), heldSave(pending, 0).then((h) => h.reject(FULL()))]));
      const next = w.other();
      const landed = await heldSave(pending, 1);
      landed.resolve();
      await next;
      assert.ok(w.outIn(w.saved(landed.payload)), "the next save wrote it back in service");
      assert.ok(w.out());
    });

    it("a save already out when it was made does not put it back", async (t) => {
      const pending = holdSaves(t, w.owner, w.method);
      const earlier = w.other();
      const first = await heldSave(pending, 0);
      const call = w.withdraw();
      first.resolve();
      await earlier;
      assert.ok(w.out(), "an earlier save landing undid a newer withdrawal");
      (await heldSave(pending, 1)).resolve();
      await call;
      assert.ok(w.out());
      assert.ok(w.outIn(w.saved(pending[1].payload)));
    });

    if (w.restore) {
      it("switching it back on waits for its save, and a newer one that lands wins", async (t) => {
        captureConsole(t, "warn");
        const pending = holdSaves(t, w.owner, w.method);
        await assert.rejects(Promise.all([w.withdraw(), heldSave(pending, 0).then((h) => h.reject(FULL()))]));
        const on = w.restore!();
        assert.ok(w.out(), "switching on applied before it was saved");
        (await heldSave(pending, 1)).resolve();
        await on;
        assert.ok(!w.out(), "a switch-on that landed was undone by the failed switch-off before it");
      });

      // The row still reads off while the switch-on is saving, so a switch-off
      // that only withdrew a row reading on would queue as a plain edit: the on
      // lands and puts it in service, and the off, failing, leaves it there.
      it("a switch-off made while a switch-on is saving keeps it out, even when the off fails", async (t) => {
        captureConsole(t, "warn");
        const pending = holdSaves(t, w.owner, w.method);
        const first = w.withdraw();
        (await heldSave(pending, 0)).resolve();
        await first;
        const on = w.restore!();
        const offAgain = settled(w.withdraw());
        (await heldSave(pending, 1)).resolve();
        await on;
        assert.ok(w.out(), "the switch-on landed over the newer switch-off and put it back in service");
        (await heldSave(pending, 2)).reject(FULL());
        assert.equal((await offAgain).ok, false);
        assert.ok(w.out(), "a failed switch-off left it in service");
      });
    }
  });
}

// ── What happens beside an edit while its save is out ────────────────────────

describe("beside an edit whose save is out", () => {
  it("a connection state reported meanwhile is kept when the edit lands", async (t) => {
    internals<unknown>(rosstalkManager).targets = [rossTarget("a"), rossTarget("b", true)];
    clearWithdrawals(rosstalkManager);
    const pending = holdSaves(t, rosstalkTargets, "save");
    const call = rosstalkManager.updateTarget({ id: "b", patch: { name: "B2" } });
    await heldSave(pending, 0);
    // What a socket's state callback does: it writes the row in memory by id.
    const row = internals<{ id: string; connection: string; message: string | null }[]>(rosstalkManager).targets.find((x) => x.id === "b")!;
    row.connection = "error";
    row.message = "Can't reach it";
    pending[0].resolve();
    await call;
    const after = rosstalkManager.listTargets().find((x) => x.id === "b")!;
    assert.equal(after.name, "B2");
    assert.equal(after.connection, "error", "the edit put back the connection state from before its save");
    assert.equal(after.message, "Can't reach it");
  });

  it("an edit asked for before a removal that took its entry does nothing, and does not fail", async (t) => {
    internals<unknown>(rosstalkManager).targets = [rossTarget("a", true), rossTarget("b")];
    clearWithdrawals(rosstalkManager);
    (rosstalkManager as unknown as { reapply: () => void }).reapply();
    const pending = holdSaves(t, rosstalkTargets, "save");
    const ahead = rosstalkManager.updateTarget({ id: "b", patch: { name: "B2" } });
    await heldSave(pending, 0);
    const off = settled(rosstalkManager.updateTarget({ id: "a", patch: { enabled: false, name: "A2" } }));
    const removed = rosstalkManager.removeTarget({ id: "a" });
    pending[0].resolve();
    await ahead;
    (await heldSave(pending, 1)).resolve();
    await removed;
    assert.deepEqual(await off, { ok: true }, "the switch-off failed because a newer removal took its target");
    assert.ok(!rosstalkManager.listTargets().some((x) => x.id === "a"));
    assert.equal(pending.length, 2, "the switch-off saved a list after its target had gone");
  });

  it("wireless: a failed save whose credentials cannot be put back says so, and fails with both reasons", async (t) => {
    internals<unknown>(wirelessManager).connections = [wirelessConn("a")];
    const errors = captureConsole(t, "error");
    let calls = 0;
    t.mock.method(secretsStore, "setManySecrets", async () => {
      if (++calls > 1) throw new Error("EACCES: permission denied, open secrets.bin");
    });
    t.mock.method(wirelessStore, "save", async () => {
      throw FULL();
    });
    await assert.rejects(wirelessManager.updateConnection({ id: "a", patch: { name: "A2" } }), (err: Error) => {
      assert.match(err.message, /no space left/);
      assert.match(err.message, /could not be put back: EACCES/);
      return true;
    });
    assert.equal(calls, 2, "the credentials were not put back");
    assert.ok(
      errors.some((l) => l.startsWith("[wireless]") && /could not be put back/.test(l)),
      `the second failure was not logged: ${errors.join("|")}`,
    );
    assert.equal(wirelessManager.listConnections()[0]?.name, "A");
  });
});

describe("automation: edits refused or with nothing to do", () => {
  const cue = (id: string, name: string, enabled = true): Rule => ({
    ...rule(id, enabled),
    trigger: { id: "call.by-name", params: { name } },
  });

  it("a switch-off patch refused outright switches nothing off", async (t) => {
    internals<unknown>(automationEngine).rules = [cue("a", "alpha"), cue("b", "beta")];
    clearWithdrawals(automationEngine);
    const pending = holdSaves(t, automationStore, "saveRules");
    await assert.rejects(
      automationEngine.updateRule("b", { enabled: false, trigger: { id: "call.by-name", params: { name: "alpha" } } }),
      /already used/,
    );
    assert.equal(automationEngine.listRules().find((r) => r.id === "b")?.enabled, true, "a refused patch switched the rule off");
    assert.equal(pending.length, 0);
  });

  it("removing a rule that is not there saves nothing and answers the list", async (t) => {
    internals<unknown>(automationEngine).rules = [rule("a")];
    clearWithdrawals(automationEngine);
    const pending = holdSaves(t, automationStore, "saveRules");
    const list = await automationEngine.removeRule("nope");
    assert.deepEqual(list.map((r) => r.id), ["a"]);
    assert.equal(pending.length, 0);
  });
});

// ── Against the real stores ──────────────────────────────────────────────────

describe("against the real stores", () => {
  /**
   * Make every write to `file` fail until the test ends, or until the function
   * returned is called: a non-empty directory sits where the file was.
   */
  async function failWrites(t: { after: (fn: () => Promise<void>) => void }, file: string): Promise<() => Promise<void>> {
    const target = path.join(TMP, file);
    const aside = `${target}.aside`;
    await fs.rename(target, aside);
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "keep"), "");
    let healed = false;
    const heal = async () => {
      if (healed) return;
      healed = true;
      await fs.rm(target, { recursive: true, force: true });
      await fs.rename(aside, target);
    };
    t.after(heal);
    return heal;
  }

  // A withdrawal whose save failed rode the next save to its list, and only that.
  // With no later edit to the list before a restart, the restart read the file
  // and the target or rule was back in service. A restart reads the file, so the
  // file is what these read.
  describe("a removal whose save failed is saved once the disk takes a write again", () => {
    const onDisk = async (file: string) =>
      (JSON.parse(await fs.readFile(path.join(TMP, file), "utf8")) as { id: string }[]).map((x) => x.id);
    const cases = [
      {
        name: "osc",
        file: "osc-targets.json",
        add: async () => (await oscManager.addTarget({ name: `Kept ${Math.random()}` })).at(-1)!.id,
        remove: (id: string) => oscManager.removeTarget({ id }),
      },
      {
        name: "rosstalk",
        file: "rosstalk-targets.json",
        add: async () => (await rosstalkManager.addTarget({ name: `Kept ${Math.random()}` })).at(-1)!.id,
        remove: (id: string) => rosstalkManager.removeTarget({ id }),
      },
      {
        name: "automation",
        file: "automation-rules.json",
        add: async () => (await automationEngine.addRule({ ...rule("x"), name: `Kept ${Math.random()}` })).id,
        remove: (id: string) => automationEngine.removeRule(id),
      },
    ];
    it("a file that stays unwritable is said once, not once per write that lands elsewhere", async (t) => {
      const warned = captureConsole(t, "warn");
      captureConsole(t, "log");
      const id = (await oscManager.addTarget({ name: `Kept ${Math.random()}` })).at(-1)!.id;
      const heal = await failWrites(t, "osc-targets.json");
      await assert.rejects(oscManager.removeTarget({ id }));
      // The owed save each landed write queues has run once a no-op queued after it has.
      const drained = () =>
        internals<{ queue: { enqueue: (fn: () => Promise<void>) => Promise<void> } }>(oscManager).saved.queue.enqueue(async () => {});
      for (let i = 0; i < 3; i++) {
        await rosstalkSettings.update((c) => ({ ...c, simulate: true }));
        await drained();
      }
      assert.equal(warned.filter((l) => /still not saved/.test(l)).length, 1, `said more than once: ${warned.join("|")}`);
      await heal();
      await rosstalkSettings.update((c) => ({ ...c, simulate: true }));
      await drained();
      assert.ok(!(await onDisk("osc-targets.json")).includes(id));
    });

    for (const c of cases) {
      it(c.name, async (t) => {
        captureConsole(t, "warn");
        const logged = captureConsole(t, "log");
        const id = await c.add();
        const heal = await failWrites(t, c.file);
        await assert.rejects(c.remove(id), /EISDIR|EPERM|ENOTEMPTY|EEXIST/);
        await heal();
        assert.ok((await onDisk(c.file)).includes(id), "the failed removal reached the file after all");
        // Any store's write landing: the disk takes writes again. Not this list's.
        await rosstalkSettings.update((c) => ({ ...c, simulate: true }));
        const deadline = Date.now() + 2000;
        // The file is in place at the rename; the save resolves, and logs, once the
        // directory is flushed after it. So wait for both.
        const savedNow = () => logged.some((l) => l.startsWith(`[${c.name}]`) && /saved now/.test(l));
        while (((await onDisk(c.file)).includes(id) || !savedNow()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
        assert.ok(!(await onDisk(c.file)).includes(id), "the removal was still owed to the file, so a restart would bring it back");
        assert.ok(
          logged.some((l) => l.startsWith(`[${c.name}]`) && /saved now/.test(l)),
          `the late save was not logged: ${logged.join("|")}`,
        );
      });
    }
  });

  it("osc: a failed add is not a target", async (t) => {
    await oscManager.addTarget({ name: "Landed" });
    const was = oscManager.listTargets();
    await failWrites(t, "osc-targets.json");
    await assert.rejects(oscManager.addTarget({ name: "Lost" }));
    assert.deepEqual(oscManager.listTargets(), was);
  });

  it("rosstalk: a failed rename keeps the name the disk has", async (t) => {
    const target = (await rosstalkManager.addTarget({ name: "Switcher" })).at(-1);
    await failWrites(t, "rosstalk-targets.json");
    await assert.rejects(rosstalkManager.updateTarget({ id: target!.id, patch: { name: "Lost" } }));
    assert.equal(rosstalkManager.listTargets().find((x) => x.id === target!.id)?.name, "Switcher");
  });

  it("automation: a failed add is in neither the engine nor the store's copy", async (t) => {
    await automationEngine.addRule({ ...rule("x"), name: "Landed" });
    const was = automationEngine.listRules();
    await failWrites(t, "automation-rules.json");
    await assert.rejects(automationEngine.addRule({ ...rule("x"), name: "Lost" }));
    assert.deepEqual(automationEngine.listRules(), was);
    // The store hands its own copy to the next reader. An engine list that IS that
    // copy, changed in place, kept the rule there after the store put back "what it
    // had", which was the same array.
    assert.deepEqual(
      (await automationStore.loadRules()).map((r) => r.name),
      was.map((r) => r.name),
      "the store's copy kept a rule its file never took",
    );
  });

  describe("wireless: the credential follows the connection the file has", () => {
    const password = async (id: string) => (await secretsStore.getSecrets(wirelessSecretSlot(id))).password;
    const inMemory = (id: string) =>
      internals<{ id: string; config: Record<string, unknown> }[]>(wirelessManager).connections.find((c) => c.id === id);

    async function spectera(): Promise<string> {
      const list = await wirelessManager.addConnection({ name: `Base station ${Math.random()}`, providerId: "sennheiser-spectera" });
      const id = list.at(-1)!.id;
      await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera.example", password: "first" } } });
      return id;
    }

    it("a failed password change keeps the password in memory and in secrets.bin", async (t) => {
      const id = await spectera();
      await failWrites(t, "wireless-connections.json");
      await assert.rejects(wirelessManager.updateConnection({ id, patch: { config: { password: "second" } } }));
      assert.equal(inMemory(id)?.config.password, "first");
      assert.equal(await password(id), "first", "secrets.bin took a password for a connection whose file kept the old one");
    });

    it("a removal that lands clears its password", async () => {
      const id = await spectera();
      await wirelessManager.removeConnection({ id });
      assert.equal(await password(id), undefined, "the password outlived the connection in secrets.bin");
    });

    it("a failed removal keeps the connection and its password", async (t) => {
      const id = await spectera();
      await failWrites(t, "wireless-connections.json");
      await assert.rejects(wirelessManager.removeConnection({ id }));
      assert.equal(inMemory(id)?.config.password, "first");
      assert.equal(await password(id), "first", "the password went while the connection stayed on disk");
    });
  });
});
