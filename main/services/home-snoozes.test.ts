// Home's snoozes: what survives, what clears, and what is said about it.
//
// Real files and the real broadcaster. The decisions worth proving are the ones
// a green happy path hides: a restart in the middle of a service must not read
// as the service starting, and a snooze that cannot be saved must not read as
// one that was.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { before, describe, it, mock } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { until } from "./fixtures/within.js";

// The log lines are part of the behaviour, and several tests read them: this one is never emptied.
const said = recordConsole();

const TMP = tempDataDir("stage-home-snoozes-");

const { HomeSnoozes, homeSnoozes, SnoozeRefused, SAVE_RETRY_MS } = await import("./home-snoozes.js");
const { addBroadcastListener, broadcast } = await import("./broadcaster.js");
const { runtimeFiles, configFiles } = await import("./config-snapshot.js");
const { SNOOZE_NO_PCO_MS, SNOOZE_BACKSTOP_MS, SNOOZE_MAX } = await import("../types/home-snoozes.js");
type HomeSnoozesState = import("../types/home-snoozes.js").HomeSnoozesState;

const FILE = path.join(TMP, "home-snoozes.json");
const onDisk = async () => (JSON.parse(await fs.readFile(FILE, "utf8")) as { snoozes: { key: string }[] }).snoozes.map((s) => s.key);
/** Log lines since `from`, an earlier `said.lines.length`: other tests say the same ones. */
const loggedSince = (from: number) => said.lines.slice(from).filter((l) => l.level === "log").map((l) => l.text);
const PAID = "[home] saved snoozes: the earlier failed save is now on disk";
const keys = (s: HomeSnoozesState) => s.snoozes.map((x) => x.key);

const frames: HomeSnoozesState[] = [];
addBroadcastListener((channel, payload) => {
  if (channel === "home:snoozes") frames.push(payload as HomeSnoozesState);
});

// Item mode always carries the live item's id (pco-live.ts getLive).
const live = (mode: "item" | "preservice" | "none", over: { currentItemId?: string; serviceEnded?: boolean } = {}) =>
  broadcast("pco:live", { mode, currentItemId: mode === "item" ? "item-1" : null, ...over });
/** Wait for every write already queued on `h`, by queueing one behind them: a
 *  clear the service-start listener started has applied, or has failed, by the
 *  time this returns. A fixed wait could not tell "the clear never ran" from "the
 *  clear is late", so the tests that assert a snooze SURVIVED passed on a clear
 *  that merely lost the race. The barrier's own failure is ignored: the failed-
 *  save cases leave the file unwritable on purpose. */
async function drained(h: InstanceType<typeof HomeSnoozes> = homeSnoozes): Promise<void> {
  await h.snooze("barrier:drain", "warn", true).catch(() => {});
  await h.unsnooze("barrier:drain").catch(() => {});
}

before(async () => {
  await homeSnoozes.start();
});

describe("home snoozes", () => {
  it("is runtime: a restore must not resurrect last month's decisions", () => {
    assert.ok(runtimeFiles().includes("home-snoozes.json"));
    assert.ok(!configFiles().includes("home-snoozes.json"));
  });

  it("saves to disk before it answers, stamps a rev, and says so on the log", async () => {
    const rev = homeSnoozes.state().rev;
    const s = await homeSnoozes.snooze("wireless-battery:ch3", "critical", true);
    assert.ok(s.expiresAt !== null && s.expiresAt - Date.now() > SNOOZE_BACKSTOP_MS - 5000 && s.expiresAt - Date.now() <= SNOOZE_BACKSTOP_MS, "with Planning Center, a 7-day backstop");
    assert.deepEqual(await onDisk(), ["wireless-battery:ch3"]);
    assert.equal(homeSnoozes.state().rev, rev + 1);
    assert.equal(frames.at(-1)?.rev, rev + 1, "the channel carries the new rev");
    assert.ok(said.text("log").includes("[home] snoozed wireless-battery:ch3 (critical) until next service (7 days at most)"), said.text("log").join("\n"));
  });

  it("outside Planning Center a snooze lapses after 12 hours", async () => {
    const t0 = Date.now();
    const s = await homeSnoozes.snooze("screen:lobby", "warn", false);
    assert.ok(s.expiresAt !== null && s.expiresAt >= t0 + SNOOZE_NO_PCO_MS && s.expiresAt <= Date.now() + SNOOZE_NO_PCO_MS);
    await homeSnoozes.unsnooze("screen:lobby");
  });

  it("re-snoozing at another severity replaces the stored severity", async () => {
    await homeSnoozes.snooze("wireless-battery:ch3", "warn", true);
    assert.equal(homeSnoozes.state().snoozes.find((s) => s.key === "wireless-battery:ch3")?.severity, "warn");
    await homeSnoozes.snooze("wireless-battery:ch3", "critical", true);
  });

  it("refuses a key or severity that breaks a rule, and stores nothing", async () => {
    const rev = homeSnoozes.state().rev;
    for (const key of ["", "nosubject", "a:b c", "__proto__", "x".repeat(200) + ":y", 7, null]) {
      await assert.rejects(homeSnoozes.snooze(key, "warn", true), SnoozeRefused, `key ${String(key)}`);
    }
    await assert.rejects(homeSnoozes.snooze("a:b", "info", true), SnoozeRefused);
    assert.equal(homeSnoozes.state().rev, rev);
  });

  it("unsnooze removes one key and reports whether there was one", async () => {
    await homeSnoozes.snooze("integration:pco", "warn", true);
    assert.equal(await homeSnoozes.unsnooze("integration:pco"), true);
    assert.equal(await homeSnoozes.unsnooze("integration:pco"), false);
    assert.ok(!(await onDisk()).includes("integration:pco"));
  });

  it("a service starting clears every snooze, once, and says how many", async () => {
    live("none"); // baseline: not live
    await homeSnoozes.snooze("screen:a", "warn", true);
    const n = keys(homeSnoozes.state()).length;
    assert.ok(n >= 2);
    live("preservice");
    await drained();
    assert.equal(keys(homeSnoozes.state()).length, n, "pre-service is not the service starting");
    live("item");
    await drained();
    assert.deepEqual(keys(homeSnoozes.state()), []);
    assert.deepEqual(await onDisk(), []);
    assert.ok(said.text("log").includes(`[home] cleared ${n} snoozes: service started`), said.text("log").join("\n"));

    // Snoozed DURING the service, it stays: item after item is not a new start.
    await homeSnoozes.snooze("screen:b", "warn", true);
    live("item");
    await drained();
    assert.deepEqual(keys(homeSnoozes.state()), ["screen:b"]);
  });

  it("Live opened past SERVICE END, or stepping back above it, is not a service starting", async () => {
    live("none");
    await homeSnoozes.snooze("screen:e", "warn", true);
    // Opened on the trailing buffer item: the service is over, not starting.
    live("item", { currentItemId: "buffer", serviceEnded: true });
    await drained();
    assert.ok(keys(homeSnoozes.state()).includes("screen:e"), "Live opened past SERVICE END cleared the snoozes");
    // Stepped back to the last real item: the same service, never stopped being this one.
    live("item", { currentItemId: "benediction", serviceEnded: false });
    await drained();
    assert.ok(keys(homeSnoozes.state()).includes("screen:e"), "stepping back above SERVICE END cleared the snoozes");
    await homeSnoozes.unsnooze("screen:e");
  });

  it("a restart in the middle of a service is not the service starting", async () => {
    await homeSnoozes.snooze("screen:c", "warn", true);
    // A fresh process: the first pco:live it hears is a service already running.
    const restarted = new HomeSnoozes();
    await restarted.start();
    assert.ok(keys(restarted.state()).includes("screen:c"), "the snooze survives the restart (loaded from the file)");
    live("item");
    await drained(restarted);
    assert.ok(keys(restarted.state()).includes("screen:c"), "the first frame only sets the baseline");
  });

  it("a snooze that cannot be saved is refused, not remembered", async () => {
    // A directory where the file belongs makes the write fail.
    await fs.rm(FILE, { force: true });
    await fs.mkdir(FILE);
    const before = homeSnoozes.state();
    await assert.rejects(homeSnoozes.snooze("screen:d", "warn", true));
    assert.deepEqual(homeSnoozes.state(), before, "memory did not move ahead of the disk");
    await fs.rmdir(FILE);
  });

  it("refuses a new key past 500, and still takes a key it already holds", async () => {
    const held = keys(homeSnoozes.state());
    for (let i = 0; i < SNOOZE_MAX - held.length; i++) await homeSnoozes.snooze(`cap:${i}`, "warn", true);
    assert.equal(homeSnoozes.state().snoozes.length, SNOOZE_MAX);
    await assert.rejects(homeSnoozes.snooze("cap:over", "warn", true), SnoozeRefused);
    await homeSnoozes.snooze("cap:0", "critical", true);
    assert.equal(homeSnoozes.state().snoozes.length, SNOOZE_MAX);
    for (const k of keys(homeSnoozes.state())) await homeSnoozes.unsnooze(k);
  });

  it("two new keys posted together at 499 store 500, not 501", async () => {
    const held = keys(homeSnoozes.state());
    for (let i = 0; i < SNOOZE_MAX - 1 - held.length; i++) await homeSnoozes.snooze(`cap2:${i}`, "warn", true);
    const results = await Promise.allSettled([
      homeSnoozes.snooze("cap2:x", "warn", true),
      homeSnoozes.snooze("cap2:y", "warn", true),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(homeSnoozes.state().snoozes.length, SNOOZE_MAX);
    for (const k of keys(homeSnoozes.state())) await homeSnoozes.unsnooze(k);
  });

  it("a snooze committed while a drop waits is not lost with it", async () => {
    await homeSnoozes.snooze("race:a", "warn", true);
    const pending = homeSnoozes.snooze("race:b", "warn", true); // queued first
    const drop = (homeSnoozes as unknown as { drop: (w: (s: { key: string }) => boolean, y: (n: number) => string) => Promise<void> })
      .drop((s) => s.key === "race:a", (n) => `race ${n}`);
    await Promise.all([pending, drop]);
    assert.deepEqual(keys(homeSnoozes.state()), ["race:b"], "memory");
    assert.deepEqual(await onDisk(), ["race:b"], "disk");
    await homeSnoozes.unsnooze("race:b");
  });

  it("the 12 hour lapse itself clears a no-Planning-Center snooze and leaves a Planning Center one", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    try {
      await homeSnoozes.snooze("lapse:nopco", "warn", false);
      await homeSnoozes.snooze("lapse:pco", "warn", true);
      mock.timers.tick(SNOOZE_NO_PCO_MS + 1000);
      mock.timers.reset();
      await drained();
      assert.deepEqual(keys(homeSnoozes.state()), ["lapse:pco"]);
      assert.ok(said.text("log").includes("[home] cleared 1 snooze: lapsed"), said.text("log").join("\n"));
    } finally {
      mock.timers.reset();
    }
    await homeSnoozes.unsnooze("lapse:pco");
  });

  it("a failed save while clearing logs it and keeps the clear in memory", async () => {
    live("none");
    await homeSnoozes.snooze("fail:a", "warn", true);
    await fs.rm(FILE, { force: true });
    await fs.mkdir(FILE);
    const from = said.lines.length;
    live("item");
    await drained();
    const errs = said.lines.slice(from).filter((l) => l.level === "error").map((l) => l.text);
    await fs.rmdir(FILE);
    assert.deepEqual(keys(homeSnoozes.state()), [], "the service has started: the snoozes are over");
    assert.ok(errs.some((e) => e.includes("[home] could not save snoozes after clearing them")), errs.join("\n"));
  });

  it("a clear whose save failed is owed: the next commit writes it and says so", async () => {
    live("none");
    await homeSnoozes.snooze("owed:a", "warn", true);
    await fs.rm(FILE, { force: true });
    await fs.mkdir(FILE);
    live("item");
    await drained();
    await fs.rmdir(FILE);
    assert.deepEqual(keys(homeSnoozes.state()), []);
    const from = said.lines.length;
    await homeSnoozes.snooze("owed:b", "warn", true);
    assert.deepEqual(await onDisk(), ["owed:b"], "the file no longer holds the cleared snooze");
    assert.ok(loggedSince(from).includes(PAID), loggedSince(from).join("\n"));
    await homeSnoozes.unsnooze("owed:b");
  });

  it("a lapse with nothing to drop still retries an owed save", async () => {
    live("none");
    await homeSnoozes.snooze("owed2:a", "warn", true);
    await fs.rm(FILE, { force: true });
    await fs.mkdir(FILE);
    live("item");
    await drained();
    await fs.rmdir(FILE);
    await (homeSnoozes as unknown as { lapse: () => Promise<void> }).lapse();
    assert.deepEqual(await onDisk(), [], "the owed clear reached the disk");
  });

  it("an owed save retries on its own timer when nothing else would save", async () => {
    // Earlier failed saves armed a real retry timer; start from none.
    const inner = homeSnoozes as unknown as { retry: ReturnType<typeof setTimeout> | null };
    if (inner.retry) clearTimeout(inner.retry);
    inner.retry = null;
    live("none");
    await homeSnoozes.snooze("owed3:a", "warn", true);
    await fs.rm(FILE, { force: true });
    await fs.mkdir(FILE);
    let from = 0;
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      live("item");
      // Wait for the failed save to arm its retry, not just for the clear: on a
      // slow runner the write is still in flight after the clear, and a tick
      // before the timer exists advances nothing, leaving a real 30 s retry.
      const deadline = Date.now() + 5_000;
      while (!inner.retry && Date.now() < deadline) await new Promise<void>((r) => setImmediate(r));
      assert.ok(inner.retry, "the failed save never armed its retry");
      await fs.rmdir(FILE);
      from = said.lines.length;
      mock.timers.tick(SAVE_RETRY_MS + 10);
    } finally {
      mock.timers.reset();
    }
    for (let i = 0; i < 50; i++) {
      try { if ((await onDisk()).length === 0) break; } catch { /* not written yet */ }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepEqual(await onDisk(), [], "the timer wrote the owed clear");
    // The file reaches the disk before the line is written.
    await until(() => loggedSince(from).includes(PAID), () => `the timer's save was not logged:\n${loggedSince(from).join("\n")}`);
  });
});
