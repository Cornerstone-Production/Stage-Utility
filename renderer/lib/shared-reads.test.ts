// Shared reads: a first read of a live snapshot joins an identical one on its
// way, and a Screens preview frame reads through its page's copy.
//
// Every page read the same snapshot more than once at the same moment, and
// every preview iframe on the Screens page read all of them again: 82 reads for
// 28 distinct answers on one visit to prod, /api/state (60 KB) nine times, and
// on a slow link some of them queued until they timed out. These cases pin what
// may join, what must not, and that the frame hand-off really happens.
//
// Driven through the real invoke() with a stubbed fetch. The cross-frame case
// loads a SECOND copy of api.ts whose window's parent is the first one's window,
// which is the shape a preview iframe has — so what is proved is the module's
// own start-up hand-off, not a stub of it.

import assert from "node:assert/strict";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "../../main/services/fixtures/fake-network.js";
import type { PcoLiveDTO } from "../../main/types/live.js";
import { baptismState } from "../test-fixtures/baptism-state.js";
import { idleReads } from "../test-fixtures/idle-reads.js";
import { DEFAULT_STAGE_STATE } from "../main/test-render-ctx.js";
import { installDom } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom();
after(() => teardown());
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { invoke, onNotification, __resetReplayCacheForTests } = await import("./api.js");

/** A clock the case moves by hand, so "sent before" and "arrived after" are
 *  facts of the case rather than of how fast it ran. */
function handClock(start = 1_000_000) {
  const realNow = Date.now;
  let now = start;
  Date.now = () => now;
  return {
    advance: (ms: number) => {
      now += ms;
    },
    restore: () => {
      Date.now = realNow;
    },
  };
}

/** A live reading, in `mode`. */
const live = (mode: PcoLiveDTO["mode"]): PcoLiveDTO => ({
  mode,
  currentItemId: null,
  label: null,
  lengthSec: null,
  liveStartAt: null,
  targetAt: null,
  serverNow: "2026-10-04T14:00:00.000Z",
  currentItemTitle: null,
  nextItemTitle: null,
  serviceTimeId: null,
  serviceTimeStartsAt: null,
});

// Every read waits until the case answers it by hand (`answerAll`); a write holds as well, to
// stay in flight beside the reads around it. A route with a fixed answer gives that one.
const waiting: Array<(body: unknown) => void> = [];
const held = (fixed?: unknown) => new Promise<unknown>((resolve) => waiting.push((body) => resolve(fixed ?? body)));
const answerAll = (body: unknown) => {
  for (const w of waiting.splice(0)) w(body);
};
/** A case that has its own answer for the live service read sets this. */
let pcoLive: (() => unknown) | null = null;

const net = fakeNetwork({
  "GET /api/baptism": () => held(),
  "GET /api/obs/status": () => held(),
  "GET /api/pco/live": () => (pcoLive ? pcoLive() : held()),
  "GET /api/state": () => held(),
  "GET /api/update/lock": () => held(),
  "POST /api/cues/rec_on": () => held({ ok: true, detail: "Pressed." }),
  "POST /api/service-type": () => held(DEFAULT_STAGE_STATE),
});
const reads = (route: string) => net.sent(route).length;

beforeEach(() => {
  __resetReplayCacheForTests();
  net.requests.length = 0;
  waiting.length = 0;
  pcoLive = null;
});

describe("shared snapshot reads", () => {
  test("two first reads of a live snapshot at once send one request, and each gets its own copy", async () => {
    const a = invoke<StageState>("stage:getState");
    const b = invoke<StageState>("stage:getState");
    answerAll({ ...DEFAULT_STAGE_STATE, savedColors: ["#111111", "#222222"] });
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(reads("GET /api/state"), 1);
    assert.deepEqual(ra.savedColors, ["#111111", "#222222"]);
    // Separate objects: one caller changing its copy cannot reach the other's.
    ra.savedColors.push("#333333");
    assert.deepEqual(rb.savedColors, ["#111111", "#222222"]);
  });

  test("a read that is not a live snapshot is never joined", async () => {
    // The update lock is re-read BECAUSE something changed; joining a read sent
    // before the change would hand back the old answer.
    const a = invoke("update:lock");
    const b = invoke("update:lock");
    answerAll({ active: false, reasons: [] });
    await Promise.all([a, b]);
    assert.equal(reads("GET /api/update/lock"), 2);
  });

  test("a write in between stops the read after it from joining one sent before it", async () => {
    const before = invoke("stage:getState");
    const write = invoke("stage:setServiceType", { id: "41227" });
    const afterWrite = invoke("stage:getState");
    answerAll(DEFAULT_STAGE_STATE);
    await Promise.all([before, write, afterWrite]);
    assert.equal(reads("GET /api/state"), 2, "the read after the write went out fresh");
  });

  test("a read after an identical one has answered sends its own", async () => {
    // Only a read still on its way is joined; a finished answer is never reused,
    // so a later read always reflects the server at the time it was asked.
    const first = invoke("pco:getLive");
    answerAll(live("item"));
    await first;
    const second = invoke<PcoLiveDTO>("pco:getLive");
    answerAll(live("none"));
    assert.deepEqual(await second, live("none"));
    assert.equal(reads("GET /api/pco/live"), 2);
  });

  test("a cue call is a write too: a read after it does not join one sent before it", async () => {
    // cues:call cannot go through apiFetch (it reads a 409's body as an answer),
    // so it is the one write that could have skipped the rule.
    const before = invoke("stage:getState");
    const cue = invoke("cues:call", { name: "rec_on" });
    const afterCue = invoke("stage:getState");
    answerAll(DEFAULT_STAGE_STATE);
    await Promise.all([before, cue, afterCue]);
    assert.equal(reads("GET /api/state"), 2);
  });

  test("a shared read's failure keeps the reason underneath it", async () => {
    // Node's own message for every network failure is "fetch failed", with the
    // real reason on `cause`; a non-shared read rethrows it with that intact.
    pcoLive = () => {
      throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 192.168.1.50:8788") });
    };
    const err = await invoke("pco:getLive").then(
      () => assert.fail("the read should have failed"),
      (e: unknown) => e as TypeError & { cause?: Error },
    );
    assert.ok(err instanceof TypeError);
    assert.equal(err.message, "fetch failed");
    assert.equal(err.cause?.message, "connect ECONNREFUSED 192.168.1.50:8788");
  });

  test("a read sent more than two seconds ago is not joined", async () => {
    const realNow = Date.now;
    try {
      const t0 = realNow();
      Date.now = () => t0;
      const first = invoke("pco:getLive");
      Date.now = () => t0 + 2001;
      const late = invoke("pco:getLive");
      answerAll(null);
      await Promise.all([first, late]);
    } finally {
      Date.now = realNow;
    }
    assert.equal(reads("GET /api/pco/live"), 2);
  });

  test("every caller of a failed shared read gets its own failure with the status", async () => {
    pcoLive = () => reply(503, { error: "PCO not configured", code: "not_configured" });
    const [a, b] = await Promise.allSettled([invoke("pco:getLive"), invoke("pco:getLive")]);
    for (const r of [a, b]) {
      assert.equal(r.status, "rejected");
      const err = (r as PromiseRejectedResult).reason as { message: string; status?: number; code?: string };
      assert.equal(err.message, "PCO not configured");
      assert.equal(err.status, 503);
      assert.equal(err.code, "not_configured");
    }
    assert.notEqual((a as PromiseRejectedResult).reason, (b as PromiseRejectedResult).reason, "not one shared Error");
  });
});

describe("a joined read older than what the caller has seen", () => {
  // The review finding this pins: a snapshot with no rev is trusted by its
  // consumer because the consumer sent the read AFTER subscribing. A later mount
  // joining an earlier mount's read could apply an answer older than the frame
  // it had just been handed, and keep it until the next push.
  test("a snapshot with no rev, changed since the joined read was sent, is read again", async () => {
    const clock = handClock();
    const off = onNotification("baptism:state", () => {});
    try {
      const a = invoke("baptism:get"); // sent at t0, before the change
      clock.advance(100);
      FakeEventSource.last?.push("baptism:state", { lane: "baptizing" }); // the change, live
      clock.advance(100);
      const b = invoke<BaptismState>("baptism:get"); // a later mount joins a's read
      answerAll(baptismState({ phase: "testimony" })); // a's answer: from before the change
      assert.deepEqual(await a, baptismState({ phase: "testimony" }));
      // Let b notice, then answer the read it sends of its own.
      await new Promise((r) => setTimeout(r, 0));
      answerAll(baptismState({ phase: "baptism" }));
      assert.deepEqual(await b, baptismState({ phase: "baptism" }), "b took the answer from before the change");
      assert.equal(reads("GET /api/baptism"), 2);
    } finally {
      off();
      clock.restore();
    }
  });

  test("a snapshot carrying a rev still joins, because its consumer orders by rev", async () => {
    const clock = handClock();
    const off = onNotification("obs:status", () => {});
    try {
      const a = invoke("obs:getStatus");
      clock.advance(100);
      FakeEventSource.last?.push("obs:status", { rev: 10, recording: true });
      clock.advance(100);
      const b = invoke("obs:getStatus");
      answerAll({ ...idleReads("GET /api/obs/status")["GET /api/obs/status"], rev: 9 });
      await Promise.all([a, b]);
      assert.equal(reads("GET /api/obs/status"), 1);
    } finally {
      off();
      clock.restore();
    }
  });

  test("content that arrived BEFORE the joined read was sent does not stop the join", async () => {
    const clock = handClock();
    const off = onNotification("baptism:state", () => {});
    try {
      FakeEventSource.last?.push("baptism:state", { lane: "testimony" }); // old news
      clock.advance(100);
      const a = invoke("baptism:get"); // sent after it: at least as new
      clock.advance(100);
      const b = invoke("baptism:get");
      answerAll(baptismState({ phase: "testimony" }));
      await Promise.all([a, b]);
      assert.equal(reads("GET /api/baptism"), 1);
    } finally {
      off();
      clock.restore();
    }
  });
});

describe("a preview frame reads through its page", () => {
  test("a same-origin child's first read joins the page's read already on its way", async () => {
    const page = invoke("stage:getState");

    // The child's copy of api.ts, started the way a preview iframe starts it:
    // its own module instance, in a window whose parent is the page's window.
    const pageWindow = globalThis.window;
    const childWindow = Object.create(pageWindow) as Window & Record<string, unknown>;
    Object.defineProperty(childWindow, "parent", { value: pageWindow });
    (globalThis as unknown as { window: unknown }).window = childWindow;
    let child: typeof import("./api.js");
    try {
      // The query string is what makes it a second module instance; kept in a
      // variable because the type checker cannot resolve a specifier carrying one.
      const secondCopy = "./api.js?preview-frame";
      child = (await import(secondCopy)) as typeof import("./api.js");
    } finally {
      (globalThis as unknown as { window: unknown }).window = pageWindow;
    }

    const preview = child.invoke<StageState>("stage:getState");
    answerAll({ ...DEFAULT_STAGE_STATE, planTitle: "One" });
    const [, fromPreview] = await Promise.all([page, preview]);
    assert.equal(reads("GET /api/state"), 1, "the preview did not send a read of its own");
    assert.deepEqual(fromPreview, { ...DEFAULT_STAGE_STATE, planTitle: "One" });
  });

  test("a child whose parent publishes no reader reads for itself", async () => {
    // A page from an older build, or one that is not this app at all: the
    // preview must still work, just without sharing.
    // A plain object: built on the real window it would inherit the page's
    // reader through the prototype and prove nothing.
    const stranger: Record<string, unknown> = {};
    stranger.parent = stranger;
    const childWindow = Object.create(globalThis.window) as Window & Record<string, unknown>;
    Object.defineProperty(childWindow, "parent", { value: stranger });
    const pageWindow = globalThis.window;
    (globalThis as unknown as { window: unknown }).window = childWindow;
    let child: typeof import("./api.js");
    try {
      const anotherCopy = "./api.js?no-reader-parent";
      child = (await import(anotherCopy)) as typeof import("./api.js");
    } finally {
      (globalThis as unknown as { window: unknown }).window = pageWindow;
    }
    const page = invoke("stage:getState");
    const preview = child.invoke<StageState>("stage:getState");
    answerAll({ ...DEFAULT_STAGE_STATE, planTitle: "Two" });
    const [, fromPreview] = await Promise.all([page, preview]);
    assert.equal(reads("GET /api/state"), 2, "the preview sent its own read");
    assert.deepEqual(fromPreview, { ...DEFAULT_STAGE_STATE, planTitle: "Two" });
  });
});
