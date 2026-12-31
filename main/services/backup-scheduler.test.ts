import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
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

const { DEFAULT_BACKUP_SCHEDULE, isDue, ownBackupPattern, prune } = await import("./backup-scheduler.js");

const DAY = 24 * 60 * 60 * 1000;
const sched = (over: Partial<typeof DEFAULT_BACKUP_SCHEDULE> = {}) => ({
  ...DEFAULT_BACKUP_SCHEDULE,
  ...over,
});

// ── When a backup is due ───────────────────────────────────────────────────

test("never having run is due, so enabling it produces one promptly", () => {
  assert.equal(isDue(sched({ lastRunAt: null }), Date.now()), true);
});

test("not due until a full interval has passed", () => {
  const now = Date.now();
  const s = sched({ intervalDays: 7, lastRunAt: new Date(now - 6 * DAY).toISOString() });
  assert.equal(isDue(s, now), false);
});

test("due once the interval has passed", () => {
  const now = Date.now();
  const s = sched({ intervalDays: 7, lastRunAt: new Date(now - 7 * DAY - 1000).toISOString() });
  assert.equal(isDue(s, now), true);
});

test("a box off for a month is due once, not once per missed interval", () => {
  // The schedule holds a last-run time, not a queue — catching up runs one backup.
  const now = Date.now();
  const s = sched({ intervalDays: 1, lastRunAt: new Date(now - 30 * DAY).toISOString() });
  assert.equal(isDue(s, now), true);
});

test("an unparseable last-run is treated as never run rather than never due", () => {
  assert.equal(isDue(sched({ lastRunAt: "not a date" }), Date.now()), true);
});

test("a daily interval is due the next day", () => {
  const now = Date.now();
  assert.equal(isDue(sched({ intervalDays: 1, lastRunAt: new Date(now - 25 * 3600_000).toISOString() }), now), true);
  assert.equal(isDue(sched({ intervalDays: 1, lastRunAt: new Date(now - 23 * 3600_000).toISOString() }), now), false);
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

test("a backup whose archive fails partway through packing writes nothing and removes nothing", async (t) => {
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

  const after = await backupScheduler.runNow();

  assert.ok(after.lastError, "the failed run left no lastError");
  assert.ok(!after.lastError.includes(destination), `lastError names the destination: ${after.lastError}`);
  assert.ok(!after.lastError.includes(dataDir), `lastError names the data folder: ${after.lastError}`);
  assert.equal(after.lastRunAt, null, "a failed run must not advance lastRunAt");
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
