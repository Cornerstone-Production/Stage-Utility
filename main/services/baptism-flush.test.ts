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
import { sleep } from "./baptism-save-harness.js";

const { baptismTimerService: timer } = await import("./baptism-timer-service.js");
const { baptismStore } = await import("./baptism-store.js");

describe("flush()", () => {
  it("without a flush, the debounced save still lands on its own", async () => {
    timer.reset();
    await timer.flush();
    timer.start();
    assert.notEqual((await baptismStore.loadCurrent())?.phase, "testimony", "sanity: the press is not saved at once");
    // Waits on the write, not a fixed time, so a loaded machine cannot fail it.
    let phase: string | undefined;
    for (let i = 0; i < 60 && phase !== "testimony"; i++) {
      await sleep(50);
      phase = (await baptismStore.loadCurrent())?.phase;
    }
    assert.equal(phase, "testimony", "commit()'s debounced save never landed");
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

  it("leaves no pending save to land on a record written after it", async () => {
    timer.reset();
    timer.start(); // arms commit()'s debounced save
    await timer.flush();
    const mine = { ...timer.getState(), serviceTitle: "written after the flush" } as BaptismState;
    await baptismStore.saveCurrent(mine);
    await sleep(900); // past the debounce the flush cancelled
    assert.equal(
      (await baptismStore.loadCurrent())?.serviceTitle,
      "written after the flush",
      "a save still pending from the press landed on top of the later write",
    );
    timer.reset();
    await timer.flush();
  });
});

describe("the debounced save after a press", () => {
  it("is tried again when it fails, with no further press", async (t) => {
    timer.reset();
    await timer.flush();
    let calls = 0;
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "log", () => {});
    const realSave = baptismStore.saveCurrent.bind(baptismStore);
    t.mock.method(baptismStore, "saveCurrent", async (s: BaptismState) => {
      calls += 1;
      if (calls === 1) throw new Error("disk full");
      return realSave(s);
    });
    timer.start();
    let phase: string | undefined;
    for (let i = 0; i < 60 && phase !== "testimony"; i++) {
      await sleep(50);
      phase = (await baptismStore.loadCurrent())?.phase;
    }
    assert.equal(phase, "testimony", "the press whose save failed never reached the disk");
    assert.equal(calls, 2);
    t.mock.restoreAll();
    timer.reset();
    await timer.flush();
  });
});

describe("a flush during a failing save", () => {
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
    timer.start();
    for (let i = 0; i < 40 && calls === 0; i++) await sleep(50); // the debounced save is out
    assert.equal(calls, 1, "precondition: the debounced save started");
    const flushed = timer.flush(); // a stop: writes now and cancels what is pending
    failInFlight();
    await flushed;
    await sleep(1_000);
    assert.equal(calls, 2, "the failed save armed a retry after the flush had saved");
    t.mock.restoreAll();
    timer.reset();
    await timer.flush();
  });
});
