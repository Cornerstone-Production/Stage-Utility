// A setter whose save fails leaves memory as the disk has it.
//
// Four setters assigned the new value into the manager, then saved it. When the
// save failed (a full disk, a store refusing saves) the route answered 500 but
// the manager went on reporting the new value as the live one: the wireless
// metering rate, the OSC feedback port, the RossTalk simulate switch and an
// integration's enabled flag all read back as saved until a restart reverted
// them. The store drops its own cache on a failed write (data-store.ts); this is
// the managers' half, the same rule stage-controller.failed-save.test.ts holds
// for the stage controller's setters.
//
// The fix is to assign AFTER the save, not to restore after a failure. Writes to
// one store settle in the order they were issued (write-queue.ts), so with
// overlapping saves the last one to settle is the last one issued: a failure
// leaves the value alone, a success sets it, and no per-field bookkeeping is
// needed. The cases below are the ones a restore-what-I-found fix gets wrong:
// two saves that both fail, and a failure in front of or behind a save that lands.
//
// The save is a stub whose promises the test settles by hand, so the order of
// settling is exact. One row per setter also runs against the real store with its
// file replaced by a non-empty directory, so the atomic rename fails as a full
// disk would.

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-failed-setter-", { home: true });

const { wirelessManager } = await import("./wireless-manager.js");
const { oscManager } = await import("./osc-manager.js");
const { rosstalkManager } = await import("./rosstalk-manager.js");
const { rosstalkSettings } = await import("./rosstalk-store.js");
const { integrationManager } = await import("./integration-manager.js");
const { settingsStore } = await import("./settings-store.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

// "scores" with no team followed starts nothing when switched on and stops
// nothing that runs when switched off, so a save that lands does nothing else.
// (Companion, which this used, has no switch: setEnabled refuses it.) Seeded
// directly: integrationManager.init() starts reconnect timers that never let the
// process exit.
const states = (integrationManager as unknown as { states: Map<string, { enabled: boolean }> }).states;
states.set("scores", { id: "scores", enabled: true, connection: "disconnected", message: null, config: {} } as never);

type Settle = { resolve: () => void; reject: (e: Error) => void };

/** Replace `owner[method]` with a stub whose every call waits for the test to settle it. */
function holdSaves(
  t: { after: (fn: () => void) => void },
  owner: object,
  method: string,
): Settle[] {
  const bag = owner as Record<string, unknown>;
  const real = bag[method];
  const pending: Settle[] = [];
  bag[method] = () => new Promise<void>((resolve, reject) => pending.push({ resolve, reject }));
  t.after(() => {
    bag[method] = real;
  });
  return pending;
}

const FULL = (): Error => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });

interface Row {
  name: string;
  file: string;
  /** The save the setter makes, held. */
  owner: object;
  method: string;
  /** Call the setter with value `n` (1 or 2, distinct and distinct from the start). */
  set: (n: 1 | 2) => Promise<unknown>;
  read: () => unknown;
  /** What `read` returns for `n`, and at the start. */
  value: (n: 1 | 2) => unknown;
  start: unknown;
  /** Put the manager back at the start between cases, past the setter. */
  reset: () => void;
}

const rows: Row[] = [
  {
    name: "wireless setMeterRate",
    file: "settings.json",
    owner: settingsStore,
    method: "patch",
    set: (n) => wirelessManager.setMeterRate(n === 1 ? 2000 : 3000),
    read: () => wirelessManager.getMeterRate(),
    value: (n) => (n === 1 ? 2000 : 3000),
    start: 1000,
    reset: () => ((wirelessManager as unknown as { meterRateMs: number }).meterRateMs = 1000),
  },
  {
    name: "osc setFeedbackPort",
    file: "settings.json",
    owner: settingsStore,
    method: "patch",
    set: (n) => oscManager.setFeedbackPort(n === 1 ? 19101 : 19102),
    read: () => (oscManager as unknown as { feedbackPort: number }).feedbackPort,
    value: (n) => (n === 1 ? 19101 : 19102),
    start: 9000,
    reset: () => ((oscManager as unknown as { feedbackPort: number }).feedbackPort = 9000),
  },
  {
    name: "integration setEnabled",
    file: "settings.json",
    owner: settingsStore,
    method: "patchIntegrationEnabled",
    // The switch is a boolean: 1 turns it off (the start is on), 2 turns it on again.
    set: (n) => integrationManager.setEnabled("scores", n === 2),
    read: () => states.get("scores")?.enabled,
    value: (n) => n === 2,
    start: true,
    reset: () => states.set("scores", { ...states.get("scores")!, enabled: true }),
  },
];

before(async () => {
  // Every store read once, so no failing file is ever READ (a failed read refuses
  // every later save for the life of the process: data-store.ts).
  await settingsStore.patch({});
  await wirelessManager.init();
  await oscManager.init();
  await rosstalkManager.init();
  await rosstalkSettings.update((c) => ({ ...c, simulate: true }));
});
after(() => {
  oscManager.stop();
  rosstalkManager.stopAll();
});

for (const row of rows) {
  describe(row.name, () => {
    beforeEach(() => row.reset());
    it("a failed save leaves the value as it was, and says so to the caller", async (t) => {
      const pending = holdSaves(t, row.owner, row.method);
      const before = row.read();
      const call = row.set(1);
      pending[0].reject(FULL());
      await assert.rejects(call, /no space left/);
      assert.deepEqual(row.read(), before, "memory kept a value the disk never took");
    });

    it("two saves that both fail leave the start", async (t) => {
      const pending = holdSaves(t, row.owner, row.method);
      const first = row.set(1);
      const second = row.set(2);
      pending[0].reject(FULL());
      pending[1].reject(FULL());
      await assert.rejects(first);
      await assert.rejects(second);
      assert.deepEqual(row.read(), row.start);
    });

    it("the first fails and the second lands: the second stands", async (t) => {
      const pending = holdSaves(t, row.owner, row.method);
      const first = row.set(1);
      const second = row.set(2);
      pending[0].reject(FULL());
      pending[1].resolve();
      await assert.rejects(first);
      await second;
      assert.deepEqual(row.read(), row.value(2), "a failed earlier save took a later one that landed with it");
    });

    it("the first lands and the second fails: the first stands", async (t) => {
      const pending = holdSaves(t, row.owner, row.method);
      const first = row.set(1);
      const second = row.set(2);
      pending[0].resolve();
      pending[1].reject(FULL());
      await first;
      await assert.rejects(second);
      assert.deepEqual(row.read(), row.value(1), "a failed later save put back the start, not the save that landed");
    });

    it("a save that lands is applied", async (t) => {
      const pending = holdSaves(t, row.owner, row.method);
      const call = row.set(1);
      pending[0].resolve();
      await call;
      assert.deepEqual(row.read(), row.value(1));
    });
  });
}

describe("against the real stores", () => {
  beforeEach(() => rows.forEach((r) => r.reset()));

  /** Make every write to `file` fail until the test ends: a non-empty directory sits where the file was. */
  async function failWrites(t: { after: (fn: () => Promise<void>) => void }, file: string): Promise<void> {
    const target = path.join(TMP, file);
    const aside = `${target}.aside`;
    await fs.rename(target, aside);
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "keep"), "");
    t.after(async () => {
      await fs.rm(target, { recursive: true, force: true });
      await fs.rename(aside, target);
    });
  }

  it("wireless: a failed save of the metering rate is not the rate the page reads", async (t) => {
    const was = wirelessManager.getMeterRate();
    await failWrites(t, "settings.json");
    await assert.rejects(wirelessManager.setMeterRate(7000));
    assert.equal(wirelessManager.getMeterRate(), was);
  });

  it("osc: a failed save of the feedback port is not the port feedback binds", async (t) => {
    const was = (oscManager as unknown as { feedbackPort: number }).feedbackPort;
    await failWrites(t, "settings.json");
    await assert.rejects(oscManager.setFeedbackPort(19103));
    assert.equal((oscManager as unknown as { feedbackPort: number }).feedbackPort, was);
  });

  it("integration setEnabled: a failed save leaves the switch where it was", async (t) => {
    assert.equal(states.get("scores")?.enabled, true);
    await failWrites(t, "settings.json");
    await assert.rejects(integrationManager.setEnabled("scores", false));
    assert.equal(states.get("scores")?.enabled, true);
  });
});

// RossTalk simulate is not like the other three, on purpose. Simulate ON is the safe
// state (cues are logged, never sent to the switcher), so turning it on applies at
// once and stays on even if its save fails; the failure is logged and rethrown. Turning
// it OFF lets cues command the switcher, so it waits for the save and stays on if the
// save fails. A save in flight must not undo a newer choice.
describe("rosstalk setSimulate", () => {
  const sim = () => rosstalkManager as unknown as { simulate: boolean };
  beforeEach(() => {
    sim().simulate = true;
  });

  it("turning it on applies at once, and stays on when the save fails, saying so on [rosstalk]", async (t) => {
    sim().simulate = false;
    const warned = captureConsole(t, "warn");
    const pending = holdSaves(t, rosstalkSettings, "update");
    const call = rosstalkManager.setSimulate(true);
    assert.equal(rosstalkManager.getSimulate(), true, "simulate ON waited for its save");
    pending[0].reject(FULL());
    await assert.rejects(call, /no space left/);
    assert.equal(rosstalkManager.getSimulate(), true);
    assert.ok(
      warned.some((l) => l.includes("[rosstalk]") && /stays on until/.test(l)),
      `the failed save was not logged: ${warned.join("|")}`,
    );
  });

  it("turning it off waits for the save", async (t) => {
    const pending = holdSaves(t, rosstalkSettings, "update");
    const call = rosstalkManager.setSimulate(false);
    assert.equal(rosstalkManager.getSimulate(), true, "simulate OFF applied before it was saved");
    pending[0].resolve();
    await call;
    assert.equal(rosstalkManager.getSimulate(), false);
  });

  it("turning it off stays on when the save fails", async (t) => {
    const pending = holdSaves(t, rosstalkSettings, "update");
    const call = rosstalkManager.setSimulate(false);
    pending[0].reject(FULL());
    await assert.rejects(call);
    assert.equal(rosstalkManager.getSimulate(), true);
  });

  it("an off that lands after a newer on does not turn it back off", async (t) => {
    const pending = holdSaves(t, rosstalkSettings, "update");
    const off = rosstalkManager.setSimulate(false);
    const on = rosstalkManager.setSimulate(true);
    pending[0].resolve();
    pending[1].resolve();
    await off;
    await on;
    assert.equal(rosstalkManager.getSimulate(), true, "a stale off undid the newer on");
  });
});

describe("integration setEnabled re-reads the row after the save", () => {
  it("keeps a change another writer made to the row while the save was out", async (t) => {
    const pending = holdSaves(t, settingsStore, "patchIntegrationEnabled");
    // The config, because switching scores re-applies it and that rewrites the
    // connection and message: the config is the part no applier touches.
    states.set("scores", { ...states.get("scores")!, enabled: true, config: { mark: "before" } } as never);
    const call = integrationManager.setEnabled("scores", false);
    // The row moves while the save is in flight, as a config save does.
    states.set("scores", { ...states.get("scores")!, config: { mark: "moved" } } as never);
    pending[0].resolve();
    await call;
    const row = states.get("scores") as unknown as { enabled: boolean; config: { mark?: string } };
    assert.equal(row.enabled, false);
    assert.equal(row.config.mark, "moved", "the save wrote back the row as it was before it started");
    states.set("scores", { ...row, enabled: true, config: {} } as never);
  });
});
