// One poll chain, whatever lands while a tick is waiting on Planning Center.
//
// start() runs from boot, from integration-manager every time a PCO credential
// check passes, and from a config restore's undo (pause() then resume). At the
// 1 s live cadence a tick is usually awaiting fetchLiveReading when any of those
// arrives. The poller once armed its next tick from both the old tick and the
// new one: the second handle overwrote the first, the first was never cleared,
// and two self-rescheduling chains polled PCO at double rate, ticking every
// recorder and auto-advance twice a period, until stop().
//
// And the old tick, finishing late, acted on what it read: a read made with the
// credentials just replaced, or from before the files a restore laid down.
//
// Drives the REAL poller on fake timers, with only stageController.fetchLiveReading and
// maybeAutoAdvance replaced. Every resolved read is a live item, so the cadence
// is a flat 1 s and "one fetch a second" is exact.

import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { advance, fakeTime, settle } from "./fixtures/live-poller-clock.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-poller-chain-", { home: true });

const { livePoller } = await import("./live-poller.js");
const { stageController } = await import("./stage-controller.js");
const { readForState } = await import("./fixtures/live-dto.js");
const { addBroadcastListener } = await import("./broadcaster.js");
const { PcoAuthError } = await import("./pco-http.js");
const { serviceWindow } = await import("./service-window.js");

type Controller = { fetchLiveReading: () => Promise<unknown>; maybeAutoAdvance: () => Promise<void> };
const real = {
  fetchLiveReading: stageController.fetchLiveReading.bind(stageController),
  maybeAutoAdvance: stageController.maybeAutoAdvance.bind(stageController),
};

const ITEM = { mode: "item", currentItemId: "i1", serverNow: "2026-09-20T15:00:00.000Z" };

let fetches = 0;
let advances = 0;
/** Settles the read being held, if one is: with "stale", or with `err`. */
let releaseHeld: ((err?: Error) => void) | null = null;
let holdNext = false;
const labels: string[] = [];
addBroadcastListener((channel, payload) => {
  if (channel === "pco:live") labels.push((payload as { label: string }).label);
});

/** A fetch that answers a live item at once, except the one asked to hang,
 *  which answers "stale" only when released. */
function stubController(): void {
  const c = stageController as unknown as Controller;
  c.fetchLiveReading = () => {
    fetches++;
    if (holdNext) {
      holdNext = false;
      return new Promise((resolve, reject) => {
        releaseHeld = (err) => (err ? reject(err) : resolve({ ...readForState(stageController.getState()), live: { ...ITEM, label: "stale" } }));
      });
    }
    return Promise.resolve({ ...readForState(stageController.getState()), live: { ...ITEM, label: `read ${fetches}` } });
  };
  c.maybeAutoAdvance = () => {
    advances++;
    return Promise.resolve();
  };
}

const advanceSeconds = (t: TestContext, n: number) => advance(t, n * 1_000);

/** Start with the first read hanging, then let `interrupt` land on it. */
async function interruptInFlightTick(interrupt: () => void): Promise<void> {
  holdNext = true;
  livePoller.start();
  await settle();
  assert.equal(fetches, 1, "the first read is in flight — that is the premise");
  interrupt();
  await settle();
  assert.equal(fetches, 2, "the interruption reads again at once");
}

describe("live-poller: one poll chain", () => {
  beforeEach(() => {
    livePoller.stop();
    fetches = 0;
    advances = 0;
    releaseHeld = null;
    holdNext = false;
    labels.length = 0;
    stubController();
  });
  afterEach(() => {
    livePoller.stop();
    Object.assign(stageController, real);
  });

  for (const [what, interrupt] of [
    ["start() (a PCO credential save)", () => livePoller.start()],
    ["pause() and its undo (a config restore)", () => livePoller.pause()()],
  ] as const) {
    it(`${what} while a tick awaits fetchLiveReading leaves exactly one chain`, async (t) => {
      fakeTime(t);
      await interruptInFlightTick(interrupt);

      // The old tick's read comes back late.
      releaseHeld!();
      await settle();

      await advanceSeconds(t, 5);
      assert.equal(fetches, 2 + 5, "one fetch a second: a second chain doubles it, and the late tick re-arming at its own delay stalls it");
    });

    it(`${what}: the overtaken tick acts on nothing it read`, async (t) => {
      fakeTime(t);
      await interruptInFlightTick(interrupt);
      releaseHeld!();
      await settle();

      assert.ok(!labels.includes("stale"), `a read from before the restart was broadcast: ${labels.join(", ")}`);
      assert.equal(advances, 1, "only the fresh tick runs auto-advance");
    });
  }

  it("a read that hangs past several of the new chain's ticks still leaves one chain", async (t) => {
    fakeTime(t);
    await interruptInFlightTick(() => livePoller.start());
    await advanceSeconds(t, 3);
    assert.equal(fetches, 2 + 3, "the new chain ticks once a second");

    releaseHeld!();
    await settle();
    await advanceSeconds(t, 5);
    assert.equal(fetches, 2 + 3 + 5, "the late read must neither start a chain of its own nor reset the live one's timer");
  });

  it("an overtaken read that FAILS says nothing about credentials the operator just replaced", async (t) => {
    fakeTime(t);
    const said = recordConsole(t);
    await interruptInFlightTick(() => livePoller.start());

    // The old credentials' 401 lands after the save that fixed them.
    releaseHeld!(new PcoAuthError());
    await settle();

    assert.deepEqual(
      said.text("error").filter((l) => l.includes("PCO auth")),
      [],
      "an auth failure from before the credential save was logged as if it were current",
    );
    await advanceSeconds(t, 5);
    assert.equal(fetches, 2 + 5, "and it neither backs the live chain off nor starts its own");
  });

  it("a throw from what a live read feeds keeps the 1 s chain, and logs once", async (t) => {
    fakeTime(t);
    const said = recordConsole(t);
    (stageController as unknown as Controller).maybeAutoAdvance = () => {
      advances++;
      throw new Error("auto-advance exploded");
    };
    // Dormant: a tick that fell back to the failure delay would wait 5 minutes.
    t.mock.method(serviceWindow, "pollDelayMs", () => 5 * 60_000);
    livePoller.start();
    await settle();
    await advanceSeconds(t, 12);

    assert.equal(fetches, 1 + 12, "a live item must keep its 1 s cadence through the throw (once: polling ended for good)");
    assert.equal(
      said.text("error").filter((l) => l.includes("[live-poller] tick failed after the read: auto-advance exploded")).length,
      1,
      `one line per run, not one per tick: ${said.text("error").join(" | ")}`,
    );
  });

  it("a recorder that rejects on every tick is said once with its cause, no stack, then once recovered", async (t) => {
    fakeTime(t);
    const said = recordConsole(t);
    const c = stageController as unknown as Controller;
    let broken = true;
    c.maybeAutoAdvance = () => (broken ? Promise.reject(new Error("disk full")) : Promise.resolve());
    livePoller.start();
    await settle();
    await advanceSeconds(t, 12);

    const failures = said.text("error", "log").filter((l) => l.includes("[live-poller] auto-advance tick failed:"));
    assert.equal(failures.length, 1, `one line per outage, not one per tick: ${failures.join(" | ")}`);
    assert.match(failures[0]!, /auto-advance tick failed: disk full$/, "the first failure names its cause");
    assert.doesNotMatch(failures[0]!, /\bat .*\(|\\n\s+at /, "no stack per failure");

    broken = false;
    await advanceSeconds(t, 130); // past the 2 min the success must hold
    const recovered = said.text("error", "log").filter((l) => l.includes("[live-poller] auto-advance tick failed: recovered"));
    assert.equal(recovered.length, 1, `one recovery line: ${said.text("error", "log").join(" | ")}`);
  });

  it("stop() while a tick awaits fetchLiveReading leaves no chain, and the late read acts on nothing", async (t) => {
    fakeTime(t);
    holdNext = true;
    livePoller.start();
    await settle();
    livePoller.stop();
    releaseHeld!();
    await settle();
    await advanceSeconds(t, 5);

    assert.equal(fetches, 1, "a stopped poller asked Planning Center again");
    assert.deepEqual(labels, [], "a stopped poller broadcast");
    assert.equal(advances, 0, "a stopped poller ran auto-advance, which can write settings.json under a restore");
  });
});
