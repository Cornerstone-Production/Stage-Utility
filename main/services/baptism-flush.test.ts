// baptismTimerService.flush() — the in-progress state, saved now.
//
// commit() saves up to 800ms after a press. A server stopped inside that window
// came back to the state before the press, and a test that saved a record of
// its own had the pending write land on top of it. flush() writes at once and
// cancels the pending one; shutdown and those tests await it. Both halves are
// pinned against the real store: the write has to be there without waiting, and
// nothing may land afterwards.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-baptism-flush-", { home: true });

import type { BaptismState } from "../types/stage.js";

const { baptismTimerService: timer } = await import("./baptism-timer-service.js");
const { baptismStore } = await import("./baptism-store.js");

describe("flush()", () => {
  // The debounce is on a mocked clock: the press's save goes out on a tick, and the save it started
  // is awaited rather than polled for, so a stalled runner cannot cut a real wait short.
  it("without a flush, the debounced save still lands on its own", async (t) => {
    timer.reset();
    await timer.flush();
    const realSave = baptismStore.saveCurrent.bind(baptismStore);
    const saves: Promise<void>[] = [];
    t.mock.method(baptismStore, "saveCurrent", (s: BaptismState) => {
      const p = realSave(s);
      saves.push(p);
      return p;
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      timer.start();
      assert.notEqual((await baptismStore.loadCurrent())?.phase, "testimony", "sanity: the press is not saved at once");
      t.mock.timers.tick(800); // the debounce fires
      assert.equal(saves.length, 1, "precondition: the debounced save started");
      await Promise.all(saves);
      assert.equal((await baptismStore.loadCurrent())?.phase, "testimony", "commit()'s debounced save never landed");
    } finally {
      t.mock.timers.reset();
    }
    t.mock.restoreAll();
    timer.reset();
    await timer.flush();
  });

  it("saves a press at once, not when the debounce fires", async () => {
    timer.reset();
    await timer.flush();
    timer.start();
    await timer.flush();
    assert.equal((await baptismStore.loadCurrent())?.phase, "testimony", "the press is on disk the moment flush() resolves");
    timer.reset();
    await timer.flush();
  });

  // The debounce is on a mocked clock: the pending save, if flush() left one, fires on the tick
  // instead of after a real 900 ms, and the saves it started are awaited rather than waited out.
  it("leaves no pending save to land on a record written after it", async (t) => {
    const realSave = baptismStore.saveCurrent.bind(baptismStore);
    const saves: Promise<void>[] = [];
    t.mock.method(baptismStore, "saveCurrent", (s: BaptismState) => {
      const p = realSave(s);
      saves.push(p);
      return p;
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      timer.reset();
      timer.start(); // arms commit()'s debounced save
      await timer.flush();
      const mine = { ...timer.getState(), serviceTitle: "written after the flush" } as BaptismState;
      await baptismStore.saveCurrent(mine);
      t.mock.timers.tick(900); // past the debounce the flush cancelled
      await Promise.all(saves);
      assert.equal(
        (await baptismStore.loadCurrent())?.serviceTitle,
        "written after the flush",
        "a save still pending from the press landed on top of the later write",
      );
      timer.reset();
      await timer.flush();
    } finally {
      t.mock.timers.reset();
    }
  });
});

describe("the debounced save after a press", () => {
  // The debounce and its retry are on a mocked clock: each wait is a tick, and the saves are awaited
  // rather than polled for, so a stalled runner cannot cut a real wait short.
  it("is tried again when it fails, with no further press", async (t) => {
    timer.reset();
    await timer.flush();
    let calls = 0;
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "log", () => {});
    const realSave = baptismStore.saveCurrent.bind(baptismStore);
    const saves: Promise<void>[] = [];
    t.mock.method(baptismStore, "saveCurrent", (s: BaptismState) => {
      calls += 1;
      const p = calls === 1 ? Promise.reject(new Error("disk full")) : realSave(s);
      saves.push(p);
      return p;
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      timer.start();
      t.mock.timers.tick(800); // the debounced save goes out and fails
      assert.equal(calls, 1, "precondition: the debounced save started");
      await Promise.allSettled(saves);
      // The rejection is handled a few microtasks after it settles, and the retry is armed by that
      // handler: let it run before the clock moves past the retry's wait.
      await new Promise((r) => setImmediate(r));
      t.mock.timers.tick(800); // the retry
      await Promise.all(saves.slice(1));
      assert.equal(calls, 2, "the failed save was never tried again");
      assert.equal((await baptismStore.loadCurrent())?.phase, "testimony", "the press whose save failed never reached the disk");
    } finally {
      t.mock.timers.reset();
    }
    t.mock.restoreAll();
    timer.reset();
    await timer.flush();
  });
});

describe("a flush during a failing save", () => {
  // The debounce is on a mocked clock, so the save goes out on a tick and "no retry is armed" is
  // a tick past the retry's wait, not a real second a stalled runner could cut short.
  it("leaves no retry armed behind it", async (t) => {
    timer.reset();
    await timer.flush();
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "log", () => {});
    let calls = 0;
    let failInFlight!: () => void;
    t.mock.method(baptismStore, "saveCurrent", async () => {
      calls += 1;
      if (calls === 1) await new Promise<void>((_, reject) => (failInFlight = () => reject(new Error("disk full"))));
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      timer.start();
      t.mock.timers.tick(800); // the debounced save is out
      assert.equal(calls, 1, "precondition: the debounced save started");
      const flushed = timer.flush(); // a stop: writes now and cancels what is pending
      failInFlight();
      await flushed;
      // The failed save's rejection is handled a few microtasks after flush() resolves, and a retry
      // would be armed by that handler: let it run before the clock moves past the retry's wait.
      await new Promise((r) => setImmediate(r));
      t.mock.timers.tick(1_000);
      assert.equal(calls, 2, "the failed save armed a retry after the flush had saved");
    } finally {
      t.mock.timers.reset();
    }
    t.mock.restoreAll();
    timer.reset();
    await timer.flush();
  });
});
