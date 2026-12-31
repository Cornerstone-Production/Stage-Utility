import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { makeLive } from "./fixtures/live-dto.js";
import { scratchDir } from "./fixtures/scratch-dir.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const dataDir = tempDataDir("backup-");

// Set by a test to fail the archive's packing at the file it returns true for. In place
// before the module that packs is loaded, which takes deflateRaw as it finds it.
let packingFails: () => boolean = () => false;
const zlib = createRequire(import.meta.url)("node:zlib") as { deflateRaw: (...args: unknown[]) => void };
const deflateRaw = zlib.deflateRaw;
zlib.deflateRaw = (...args) => (packingFails() ? (args.at(-1) as (err: Error) => void)(new Error("Z_MEM_ERROR")) : deflateRaw(...args));
syncBuiltinESMExports();

const { DEFAULT_BACKUP_SCHEDULE, nextDue, ownBackupPattern, prune } = await import("./backup-scheduler.js");
const { setAppTimeZone, zonedDateKey, zonedParts } = await import("./app-timezone.js");
const { pcoHttp } = await import("./pco-http.js");
const { serviceWindow } = await import("./service-window.js");
const { stageController } = await import("./stage-controller.js");
// As integrationManager.init() does at boot: Planning Center's credentials are loaded (none here).
pcoHttp.configure(null, null);
// Not the host's zone, whatever that is: the schedule keeps the app's time of day.
setAppTimeZone("America/Chicago");

const DAY = 24 * 60 * 60 * 1000;
const sched = (over: Partial<typeof DEFAULT_BACKUP_SCHEDULE> = {}) => ({
  ...DEFAULT_BACKUP_SCHEDULE,
  ...over,
});

// ── When a backup is due ───────────────────────────────────────────────────

/** "2026-11-01 02:48" as the app's zone reads `ms`. */
const local = (ms: number) => {
  const { hour, minute } = zonedParts(ms);
  return `${zonedDateKey(ms)} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
};
const NOW = Date.parse("2026-09-16T15:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const isDue = (s: ReturnType<typeof sched>) => nextDue(s, NOW) <= NOW;

test("never having run is due, so enabling it produces one promptly", () => {
  assert.equal(isDue(sched({ lastRunAt: null })), true);
});

test("due once a full interval has passed, and not before", () => {
  assert.equal(isDue(sched({ intervalDays: 7, lastRunAt: ago(6 * DAY) })), false);
  assert.equal(isDue(sched({ intervalDays: 7, lastRunAt: ago(7 * DAY + 1000) })), true);
  assert.equal(isDue(sched({ intervalDays: 1, lastRunAt: ago(23 * 3600_000) })), false);
  assert.equal(isDue(sched({ intervalDays: 1, lastRunAt: ago(25 * 3600_000) })), true);
});

test("an unparseable time is treated as never run rather than never due", () => {
  assert.equal(isDue(sched({ lastRunAt: "not a date" })), true);
  assert.equal(isDue(sched({ lastRunAt: ago(DAY), countedFrom: "not a date" })), true);
});

test("a weekly 2:48 AM backup stays at 2:48 AM through both clock changes, however late each run ends", () => {
  const countedFrom = "2026-10-18T07:48:00.000Z"; // Sunday 02:48, before the clocks go back
  const dues = (after: string, n: number) => {
    let lastRunAt = after;
    return Array.from({ length: n }, () => {
      const due = nextDue(sched({ intervalDays: 7, countedFrom, lastRunAt }), 0);
      lastRunAt = new Date(due + 21 * 60_000).toISOString();
      return local(due);
    });
  };
  assert.deepEqual(dues(countedFrom, 4), ["2026-10-25 02:48", "2026-11-01 02:48", "2026-11-08 02:48", "2026-11-15 02:48"]);
  // On 14 March 02:48 does not happen: that one run is at 03:48, and the next is back.
  assert.deepEqual(dues("2027-03-01T00:00:00.000Z", 3), ["2027-03-07 02:48", "2027-03-14 03:48", "2027-03-21 02:48"]);
});

// ── Retention ──────────────────────────────────────────────────────────────

async function seed(dir: string, prefix: string, n: number): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  for (let i = 1; i <= n; i++) {
    await fs.writeFile(path.join(dir, `${prefix}2026-08-${String(i).padStart(2, "0")}T00-00-00-000.json`), "x");
  }
}

test("keeps the newest N and deletes the rest", async (t) => {
  const dir = scratchDir(t);
  await seed(dir, "config-", 15);
  await prune(dir, "config-", 10, ".json");
  const left = (await fs.readdir(dir)).sort();
  assert.equal(left.length, 10);
  assert.ok(left.at(-1)!.includes("2026-08-15"), "newest kept");
  assert.ok(!left.some((n) => n.includes("2026-08-05")), "oldest gone");
});

test("fewer files than the limit deletes nothing", async (t) => {
  const dir = scratchDir(t);
  await seed(dir, "config-", 3);
  assert.deepEqual(await prune(dir, "config-", 10, ".json"), []);
  assert.equal((await fs.readdir(dir)).length, 3);
});

test("pruning one kind leaves the other alone", async (t) => {
  const dir = scratchDir(t);
  await seed(dir, "config-", 12);
  await seed(dir, "archive-", 4);
  await prune(dir, "config-", 10, ".json");
  const left = await fs.readdir(dir);
  assert.equal(left.filter((n) => n.startsWith("config-")).length, 10);
  assert.equal(left.filter((n) => n.startsWith("archive-")).length, 4, "archives untouched");
});

test("unrelated files in the destination are never deleted", async (t) => {
  // The destination may be a shared folder on a NAS holding other things.
  const dir = scratchDir(t);
  await seed(dir, "config-", 12);
  await fs.writeFile(path.join(dir, "someone-elses-file.txt"), "keep me");
  await prune(dir, "config-", 1, ".json");
  const left = await fs.readdir(dir);
  assert.ok(left.includes("someone-elses-file.txt"));
  assert.equal(left.filter((n) => n.startsWith("config-")).length, 1);
});

test("a keep of zero still leaves one — never prune everything", async (t) => {
  const dir = scratchDir(t);
  await seed(dir, "config-", 5);
  await prune(dir, "config-", 0, ".json");
  assert.equal((await fs.readdir(dir)).length, 1);
});

test("a destination that cannot be listed throws rather than reading as empty", async () => {
  // Read as empty, a folder the server cannot list was never pruned, and nothing said so.
  const file = path.join(dataDir, "prune-not-a-folder");
  await fs.writeFile(file, "x");
  await assert.rejects(prune(file, "config-", 10, ".json"), /ENOTDIR/);
});

test("a missing destination is not an error", async () => {
  assert.deepEqual(await prune(path.join(dataDir, "nope"), "config-", 10, ".json"), []);
});

// The destination is a plain path so it can point at a mounted share. An operator
// pointing it at an existing backups folder on the NAS — the obvious thing to do —
// could already hold files from another tool whose names start the same way. A
// bare startsWith(prefix) deleted those on the first successful run, silently.
test("prune leaves files this scheduler did not write", async (t) => {
  const dir = scratchDir(t);
  const foreign = ["config-2024.json", "config-old.json", "archive-old.zip", "config-notes.txt"];
  for (const n of foreign) await fs.writeFile(path.join(dir, n), "someone else's");
  // More of our own than `keep`, so prune definitely deletes something.
  for (const t of ["2026-08-01T10-00-00-000", "2026-08-02T10-00-00-000", "2026-08-03T10-00-00-000"]) {
    await fs.writeFile(path.join(dir, `config-${t}.json`), "{}");
  }

  const doomed = await prune(dir, "config-", 1, ".json");
  assert.equal(doomed.length, 2, "should have pruned two of its own");

  const left = await fs.readdir(dir);
  for (const n of foreign) assert.ok(left.includes(n), `deleted a file it did not write: ${n}`);
});

test("the prune pattern matches the stamp its own writer produces", () => {
  // Guards the pattern and the stamp format against drifting apart, which would
  // make prune silently stop pruning and let backups grow without bound.
  const at = new Date("2026-08-09T19:58:49.567Z").toISOString().replace(/[:.]/g, "-").replace("Z", "");
  assert.ok(ownBackupPattern("config-", ".json").test(`config-${at}.json`), "does not match its own output");
  assert.ok(!ownBackupPattern("config-", ".json").test("config-2024.json"));
  assert.ok(!ownBackupPattern("config-", ".json").test(`config-${at}.zip`), "extension must matter");
});

// ── A write that dies halfway ──────────────────────────────────────────────

test("a backup that fails halfway leaves no short file named like a good one", async (t) => {
  // A torn stage-utility-config-<stamp>.json would count as one of the N kept
  // copies and push a good one out at the next prune, and a restore of it fails.
  const { backupScheduler } = await import("./backup-scheduler.js");
  const { tearing } = await import("./fixtures/tear-writes.js");
  recordConsole(t);
  const dir = await backupScheduler.destinationDir();
  const before = await fs.readdir(dir).catch(() => [] as string[]);
  // Only the backup's own files: the settings write that records the failure goes
  // through the same seam and has to succeed.
  await tearing((file) => file.startsWith(dir), async () => {
    await backupScheduler.runNow();
  });
  assert.deepEqual(await fs.readdir(dir).catch(() => [] as string[]), before, "a torn file or its scratch was left");
});

test("a backup whose archive fails partway through packing writes nothing and removes nothing, and the next one is made", { timeout: 20_000 }, async (t) => {
  const { backupScheduler } = await import("./backup-scheduler.js");
  recordConsole(t);
  const dir = scratchDir(t);
  await seed(dir, "config-", 3);
  for (const day of ["01", "02", "03"]) await fs.writeFile(path.join(dir, `archive-2026-08-${day}T00-00-00-000.zip`), "x");
  const before = await fs.readdir(dir);
  await backupScheduler.setSchedule({ enabled: false, includeArchive: true, keep: 1, destination: dir });
  backupScheduler.stop();
  let packed = 0;
  packingFails = () => ++packed === 3;
  t.after(() => (packingFails = () => false));

  const after = await backupScheduler.runNow();

  assert.equal(packed, 3, "the packing was not reached, or went on past its failure");
  assert.match(after.lastError ?? "", /Z_MEM_ERROR/);
  assert.deepEqual(await fs.readdir(dir), before);

  // The next one waits for the last packing to be over, and a failed one is.
  packingFails = () => false;
  assert.equal((await backupScheduler.runNow()).lastError, null);
});

// ── What a failed run leaves for the Settings page ─────────────────────────

test("a failed run stores a sentence in lastError, not the error's own text naming the folder", async (t) => {
  const { backupScheduler } = await import("./backup-scheduler.js");
  recordConsole(t);
  // A folder that cannot be made: its parent is a file. node's own error names the whole path.
  const file = path.join(dataDir, "not-a-folder");
  await fs.writeFile(file, "x");
  const destination = path.join(file, "backups");
  await backupScheduler.setSchedule({ enabled: false, destination });
  backupScheduler.stop();

  const { lastRunAt } = await backupScheduler.getSchedule();

  const after = await backupScheduler.runNow();

  assert.ok(after.lastError, "the failed run left no lastError");
  assert.ok(!after.lastError.includes(destination), `lastError names the destination: ${after.lastError}`);
  assert.ok(!after.lastError.includes(dataDir), `lastError names the data folder: ${after.lastError}`);
  assert.equal(after.lastRunAt, lastRunAt, "a failed run must not advance lastRunAt");
});

// ── A run and the schedule beside it ───────────────────────────────────────

test("a schedule change made while a backup runs is kept, and a second Back up now answers that run", async (t) => {
  const { backupScheduler } = await import("./backup-scheduler.js");
  const { configSnapshot } = await import("./config-snapshot.js");
  await backupScheduler.setSchedule({ enabled: false, includeArchive: false, keep: 10, destination: path.join(dataDir, "held-run") });
  backupScheduler.stop();

  // Hold the run inside its build, where a real archive spends minutes.
  let building!: () => void;
  const started = new Promise<void>((r) => (building = r));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const build = configSnapshot.build.bind(configSnapshot);
  t.mock.method(configSnapshot, "build", async (name?: string) => {
    building();
    await held;
    return build(name);
  });

  const first = backupScheduler.runNow();
  await started;
  await backupScheduler.setSchedule({ keep: 3 });
  backupScheduler.stop();
  const second = backupScheduler.runNow();
  release();
  const [ran, again] = await Promise.all([first, second]);

  assert.equal(ran.lastError, null, `the run failed: ${ran.lastError}`);
  assert.equal((await backupScheduler.getSchedule()).keep, 3, "the run saved the schedule it read before the change back over it");
  assert.equal(ran.keep, 3);
  assert.ok(again.lastRunAt, "a second Back up now answered the schedule from before the run");
  assert.deepEqual(again, ran);
});

// ── A run whose prune fails ────────────────────────────────────────────────

for (const [what, spoil] of [
  // Writable but not listable: a drop-box share. The new copy lands; the listing fails.
  ["cannot list the folder", (dir: string) => fs.chmod(dir, 0o300)],
  // An entry named like an old copy that is a folder: rm without recursive refuses it.
  ["cannot remove an old copy", (dir: string) => fs.mkdir(path.join(dir, "config-2020-01-01T00-00-00-000.json"))],
] as const) {
  test(`a backup that lands but ${what} is recorded as written, and the log says what was not removed`, async (t) => {
    // Recorded as failed, lastRunAt stayed put, so every 15-minute check wrote one
    // more copy the same prune could not remove, and Settings said it had failed.
    const { backupScheduler } = await import("./backup-scheduler.js");
    const said = recordConsole(t);
    const dir = scratchDir(t);
    await backupScheduler.setSchedule({ enabled: false, includeArchive: false, keep: 1, destination: dir });
    backupScheduler.stop();
    await spoil(dir);
    t.after(() => fs.chmod(dir, 0o700));

    const after = await backupScheduler.runNow();

    assert.equal(after.lastError, null, `a written backup was recorded as failed: ${after.lastError}`);
    assert.ok(after.lastRunAt, "a written backup must advance lastRunAt");
    assert.ok(
      said.text("warn").some((l) => l.startsWith("[backup] the backup was written, but older config-*.json copies") && l.includes("could not be removed")),
      `no [backup] warn said the prune failed:\n${said.text().join("\n")}`,
    );
  });
}

// ── When a scheduled run goes ahead ────────────────────────────────────────

const MIN = 60_000;
const HOUR = 60 * MIN;
/** Sunday 20 September 2026, 02:48 in Chicago. */
const SUNDAY = Date.parse("2026-09-20T07:48:00.000Z");
const WEEK_BEFORE = new Date(SUNDAY - 7 * DAY).toISOString();

/** The scheduler on a mocked clock, weekly, with no archive: `check(ms)` is its 15-minute check at `ms`, answering whether it wrote a backup. */
async function onClock(t: TestContext, over: Partial<typeof DEFAULT_BACKUP_SCHEDULE> = {}) {
  const { backupScheduler } = await import("./backup-scheduler.js");
  const { settingsStore } = await import("./settings-store.js");
  const inner = backupScheduler as unknown as { tick(): Promise<void>; running: Promise<unknown> | null };
  const said = recordConsole(t);
  const destination = scratchDir(t);
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: SUNDAY - DAY });
  t.after(() => backupScheduler.stop());
  const save = (more: Partial<typeof DEFAULT_BACKUP_SCHEDULE>) =>
    settingsStore.updateKey("backupSchedule", (cur) => ({ ...sched({ enabled: true, includeArchive: false, destination }), ...cur, ...more }));
  await settingsStore.updateKey("backupSchedule", () => sched({ enabled: true, includeArchive: false, destination, lastRunAt: WEEK_BEFORE, ...over }));
  const written = async () => (await fs.readdir(destination)).length;
  const check = async (ms: number) => {
    t.mock.timers.setTime(ms);
    const before = await written();
    await inner.tick();
    return (await written()) > before;
  };
  /** The server starting at `ms`: nothing kept but what is on disk. */
  const boot = async (ms: number) => {
    t.mock.timers.setTime(ms);
    const before = await written();
    backupScheduler.stop();
    backupScheduler.start();
    await inner.tick();
    await inner.running;
    return (await written()) > before;
  };
  await boot(SUNDAY - DAY);
  const due = async () => local(nextDue(await backupScheduler.getSchedule(), 0));
  return { backupScheduler, said, check, boot, save, due, destination };
}

/** Planning Center reporting a service live, until the returned stop. */
function goLive(t: TestContext): () => void {
  const mock = t.mock.method(stageController, "getLastLive", () => makeLive({ mode: "item", currentItemId: "i1" }));
  return () => mock.mock.restore();
}

test("a run is counted from when it was due, and one by hand sets the time of day", async (t) => {
  // An install from before countedFrom: it has lastRunAt alone.
  const { backupScheduler, check, due } = await onClock(t);
  assert.equal(await due(), "2026-09-20 02:48");
  assert.equal(await check(SUNDAY - MIN), false);
  assert.equal(await check(SUNDAY + 11 * MIN), true);
  assert.equal((await backupScheduler.getSchedule()).lastRunAt, new Date(SUNDAY + 11 * MIN).toISOString(), "lastRunAt is when it ran, for the page");
  assert.equal(await due(), "2026-09-27 02:48");

  t.mock.timers.setTime(SUNDAY + 3 * DAY + 14 * HOUR);
  await backupScheduler.runNow();
  assert.equal(await due(), "2026-09-30 16:48");
});

test("a server off for weeks runs one backup when it is back, then keeps its own day and time", async (t) => {
  const { check, boot, due } = await onClock(t);
  const back = SUNDAY + 24 * DAY + 5 * HOUR; // a Wednesday
  assert.equal(await boot(back), true);
  assert.equal(await check(back + 15 * MIN), false);
  assert.equal(await due(), "2026-10-18 02:48");
});

test("a run at an hour the clocks skipped does not move the ones after it", async (t) => {
  const { check, due } = await onClock(t, { lastRunAt: "2027-03-07T08:48:00.000Z" });
  assert.equal(await due(), "2027-03-14 03:48");
  assert.equal(await check(Date.parse("2027-03-14T08:50:00.000Z")), true);
  assert.equal(await due(), "2027-03-21 02:48");
});

test("a schedule switched off for a week runs once when it is switched back on", async (t) => {
  const { check, save, due } = await onClock(t, { intervalDays: 1, lastRunAt: new Date(SUNDAY - DAY).toISOString(), enabled: false });
  assert.equal(await check(SUNDAY + 7 * DAY), false);
  await save({ enabled: true });
  assert.equal(await check(SUNDAY + 7 * DAY + HOUR), true);
  assert.equal(await check(SUNDAY + 7 * DAY + 2 * HOUR), false);
  assert.equal(await due(), "2026-09-28 02:48");
});

test("a scheduled run waits for the window and the service in it, saying each once, and Back up now does not", async (t) => {
  const { backupScheduler, said, check } = await onClock(t);
  serviceWindow.setWindows([{ open: SUNDAY - HOUR, close: SUNDAY + 4 * HOUR }]);
  t.after(() => serviceWindow.setWindows([]));
  said.lines.length = 0;

  assert.equal(await check(SUNDAY), false);
  assert.equal(await check(SUNDAY + 15 * MIN), false);
  const end = goLive(t);
  assert.equal(await check(SUNDAY + 30 * MIN), false);
  assert.equal(await check(SUNDAY + 45 * MIN), false);
  assert.deepEqual(said.matching("[backup]"), [
    "[backup] the scheduled backup due at 02:48 waits for the service window open now to close",
    "[backup] the scheduled backup due at 02:48 waits: A PCO service is live",
  ]);
  end();
  assert.equal(await check(SUNDAY + 60 * MIN), false, "the window is still open");
  assert.equal(await check(SUNDAY + 4 * HOUR + MIN), true);

  goLive(t);
  const { lastError, lastRunAt } = await backupScheduler.runNow();
  assert.deepEqual([lastError, lastRunAt], [null, new Date(SUNDAY + 4 * HOUR + MIN).toISOString()]);
});

test("a day late, a run goes ahead in an open window, and says so", async (t) => {
  const { said, check } = await onClock(t);
  serviceWindow.setWindows([{ open: SUNDAY - HOUR, close: SUNDAY + 2 * DAY }]);
  t.after(() => serviceWindow.setWindows([]));
  said.lines.length = 0;
  assert.equal(await check(SUNDAY + DAY - MIN), false);
  assert.equal(await check(SUNDAY + DAY), true);
  assert.ok(said.text().includes("[backup] the scheduled backup due at 02:48 Sunday 20 Sep is 1 day late, so it runs now: a service window is open"), said.text().join("\n"));
});

test("a service left live holds a run for two days, not for good, and is said at one", async (t) => {
  const { said, check } = await onClock(t);
  goLive(t);
  said.lines.length = 0;
  const ran: number[] = [];
  for (let h = 0; h <= 50; h++) if (await check(SUNDAY + h * HOUR)) ran.push(h);
  assert.deepEqual(ran, [48]);
  assert.deepEqual(said.matching("[backup] the scheduled"), [
    "[backup] the scheduled backup due at 02:48 waits: A PCO service is live",
    "[backup] the scheduled backup due at 02:48 Sunday 20 Sep is a day late and still waits: A PCO service is live. It runs from 02:48 Tuesday whatever is live",
    "[backup] the scheduled backup due at 02:48 Sunday 20 Sep is 2 days late, so it runs now: A PCO service is live",
  ]);
});

test("a run waits while Planning Center has not said whether a service is live", async (t) => {
  const { check } = await onClock(t);
  const known = t.mock.method(stageController, "serviceTimesKnown", () => false);
  t.mock.method(stageController, "unknownHoldEndsAt", () => SUNDAY + 30 * MIN);
  assert.equal(await check(SUNDAY), false);
  known.mock.restore();
  assert.equal(await check(SUNDAY + 15 * MIN), true);
});

test("a failed run is tried again after 15 minutes, then twice as long each time, to a day", async (t) => {
  const { backupScheduler, said, check, boot, save, destination } = await onClock(t);
  const file = path.join(destination, "a-file");
  await fs.writeFile(file, "x");
  await save({ destination: path.join(file, "backups") });
  /** The checks, in minutes from `from`, that tried a backup and failed. */
  const triedAt = async (from: number, minutes: number) => {
    const tried: number[] = [];
    for (let m = 15; m <= minutes; m += 15) {
      said.lines.length = 0;
      await check(from + m * MIN);
      if (said.matching("[backup] failed:").length) tried.push(m);
    }
    return tried;
  };
  await check(SUNDAY);
  assert.ok(said.text().includes("[backup] the scheduled backup is tried again at 03:03"), said.text().join("\n"));
  assert.deepEqual(await triedAt(SUNDAY, 4800), [15, 45, 105, 225, 465, 945, 1905, 3345, 4785]);
  const after = await backupScheduler.getSchedule();
  assert.ok(after.lastError, "the failure is not on the page");
  assert.equal(after.lastRunAt, WEEK_BEFORE);

  // A restart begins again: at once, then after 15 minutes.
  const restart = SUNDAY + 4 * DAY;
  said.lines.length = 0;
  await boot(restart);
  assert.equal(said.matching("[backup] failed:").length, 1);
  assert.deepEqual(await triedAt(restart, 60), [15, 45]);

  await save({ destination });
  assert.equal(await check(restart + 105 * MIN), true);
  assert.equal((await backupScheduler.getSchedule()).lastError, null);
  // One that lands ends the run of failures: the next failure waits 15 minutes again.
  await save({ destination: path.join(file, "backups") });
  const next = SUNDAY + 7 * DAY;
  assert.deepEqual(await triedAt(next - 15 * MIN, 60), [15, 30, 60]);
});

test("a backup that lands but cannot be saved as run removes no older one, and is made again as a failed run is", async (t) => {
  // The data disk is full and the destination is a share: every check wrote one more
  // copy and removed the oldest, so ten weeks of backups became ten of one morning.
  const { said, check, destination } = await onClock(t, { keep: 1 });
  await seed(destination, "config-", 3);
  const old = (await fs.readdir(destination)).sort();
  const { tearing } = await import("./fixtures/tear-writes.js");
  const wroteAt: number[] = [];
  await tearing((file) => path.basename(file).includes("settings.json"), async () => {
    for (let m = 0; m <= 120; m += 15) if (await check(SUNDAY + m * MIN)) wroteAt.push(m);
  });
  assert.deepEqual(wroteAt, [0, 15, 45, 105]);
  const kept = await fs.readdir(destination);
  assert.deepEqual(old.filter((name) => !kept.includes(name)), []);
  assert.equal(said.text("error").filter((l) => l.startsWith("[backup] what the scheduled backup came to could not be saved")).length, 4);

  await check(SUNDAY + 225 * MIN);
  assert.equal((await fs.readdir(destination)).length, 1, "the older copies stay once a run is saved");
});
