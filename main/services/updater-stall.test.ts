// An apply that dies without reporting must not strand the UI.
//
// Drives the REAL updater: its own applyUpdate, its own launch, its own 1s
// progress poller, its own result file. Only two things are replaced — the
// spawn (so no installer actually runs) and the stall timeout (so the test
// takes a moment rather than ten minutes). The child it "spawns" writes
// nothing at all, which is exactly what happened on a real box when the
// script's working directory was deleted underneath it.

import assert from "node:assert/strict";
import { describe, it, before, after, type TestContext } from "node:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { until } from "./fixtures/within.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { recordConsole } from "./fixtures/console-record.js";
import { scratchDir } from "./fixtures/scratch-dir.js";
import { APP_ROOT } from "./app-root.js";
import { UPDATE_SCRIPT_SPAWN } from "./update/spawn-options.js";
import { killIfStillOurs, ownProcess, pidOrThrow, readPidFile, type OwnedProcess } from "./fixtures/own-process.js";

const TMP = tempDataDir("stage-stall-", { home: true });

const { Updater } = await import("./updater.js");
const { parseReleases } = await import("./update/release-check.js");
const { platformAsset } = await import("./update/package-availability.js");

const RELEASES = parseReleases([
  { tag_name: "v1.10.0-beta.31", name: "v1.10.0-beta.31", draft: false, published_at: "2026-08-13T00:00:00Z" },
  { tag_name: "v1.10.0-beta.30", name: "v1.10.0-beta.30", draft: false, published_at: "2026-08-12T00:00:00Z" },
]);

/** git as a packaged install sees it. */
async function noRepoGit(args: string[]): Promise<string> {
  if (args[0] === "rev-parse" && args[1] === "--show-toplevel") throw new Error("not a git repository");
  throw new Error(`unexpected git call: ${args.join(" ")}`);
}

/** A child that starts and then never writes a progress, log, or result file. */
const deadSpawn = (() =>
  ({ unref() {}, on() {}, once() {} }) as unknown as ReturnType<typeof import("node:child_process").spawn>) as never;

const resultFile = () => path.join(TMP, "update-result.json");

describe("an apply that never reports", () => {
  let savedKind: string | undefined;
  before(() => {
    savedKind = process.env.STAGE_UTILITY_INSTALL_KIND;
    process.env.STAGE_UTILITY_INSTALL_KIND = "tarball";
  });
  after(async () => {
    if (savedKind === undefined) delete process.env.STAGE_UTILITY_INSTALL_KIND;
    else process.env.STAGE_UTILITY_INSTALL_KIND = savedKind;
  });

  it("drops out of the updating phase and records why", async () => {
    const u = new Updater({
      git: noRepoGit,
      fetchReleases: async () => RELEASES,
      version: () => "1.10.0-beta.30",
      spawn: deadSpawn,
      stallMs: 40,
    });

    await u.checkForUpdate();
    const started = await u.applyUpdate();
    assert.equal(started.phase, "updating", "the apply must actually start");

    // The stall window plus a poll tick, on a machine of any speed: wait for the
    // verdict instead of guessing how long it takes.
    await until(() => u.getStatus().phase === "idle" && fs.existsSync(resultFile()), "the stalled apply to be dropped and recorded", 15_000);

    const after = u.getStatus();
    assert.equal(after.phase, "idle", "must not sit in 'updating' after a silent run — this is the bug");
    assert.equal(after.step, null);

    // The verdict has to outlive this process's memory, or a reload finds the
    // page cheerfully waiting again.
    assert.ok(fs.existsSync(resultFile()), "must write a result file");
    const recorded = JSON.parse(fs.readFileSync(resultFile(), "utf8")) as { ok: boolean; log: string };
    assert.equal(recorded.ok, false);
    assert.match(recorded.log, /stopped responding/i, "must say what happened, in the operator's terms");
    assert.match(recorded.log, /still running the current version/i, "and that the box is not broken");
  });
});

// The stall verdict used to stop at the UI. The script itself was left running,
// and update.sh has no timeout of its own. Stopping it at the 10-minute mark
// would kill a healthy install that is only quiet (npm ci prints nothing until
// it is done), leaving a half-installed checkout. So the mark only marks, a
// script that writes again is followed again, and a script silent past the hard
// ceiling is stopped with everything it started. Here the "script" is a real
// detached bash that ignores SIGTERM and leaves a grandchild in its group,
// spawned with the Updater's own options, so dropping `detached` or signalling
// only the leader leaves a pid alive and the test red.
describe("a stalled apply's script", () => {
  const started: OwnedProcess[] = [];
  let savedKind: string | undefined;

  /** Runs a stand-in script under the options launch() passes; `then` runs
   *  after it has recorded its pids. */
  const standIn = (pidDir: string, then: string) =>
    ((_cmd: string, _args: string[], opts: Parameters<typeof spawn>[2]) =>
      spawn(
        "bash",
        [
          "-c",
          `trap '' TERM; sleep 300 & echo $! > "${pidDir}/child.pid"; echo $$ > "${pidDir}/parent.pid"; ${then}; wait`,
        ],
        opts,
      )) as never;

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  async function startStandIn(then: string, deps: { hardStallMs: number } & ConstructorParameters<typeof Updater>[0]) {
    const pidDir = scratchDir();
    const u = new Updater({
      git: noRepoGit,
      fetchReleases: async () => RELEASES,
      version: () => "1.10.0-beta.30",
      spawn: standIn(pidDir, then),
      stallMs: 40,
      stopGraceMs: 3000,
      ...deps,
    });
    await u.checkForUpdate();
    await u.applyUpdate();
    const parentFile = path.join(pidDir, "parent.pid");
    const childFile = path.join(pidDir, "child.pid");
    const parent = await readPidFile(parentFile);
    const child = await readPidFile(childFile);
    started.push(ownProcess(parent), ownProcess(child));
    return { u, parent, child };
  }

  before(() => {
    savedKind = process.env.STAGE_UTILITY_INSTALL_KIND;
    process.env.STAGE_UTILITY_INSTALL_KIND = "tarball";
  });
  after(() => {
    // Only the pids this test started, whatever state it failed in.
    for (const owned of started) killIfStillOurs(owned);
    if (savedKind === undefined) delete process.env.STAGE_UTILITY_INSTALL_KIND;
    else process.env.STAGE_UTILITY_INSTALL_KIND = savedKind;
  });

  it("is only marked at the stall, refuses a second update, and is stopped with its children at the hard ceiling", async (t: TestContext) => {
    const said = recordConsole(t);
    const { u, parent, child } = await startStandIn("true", { hardStallMs: 2500 });

    await until(() => u.getStatus().phase === "idle", "the stall mark", 15_000);
    assert.ok(said.text("log", "warn").some((l) => /^\[updater\] update STALLED at step pull .*still watching it/.test(l)), said.text().join("\n"));

    // Marked, not killed: well past the mark, both are alive.
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(alive(parent) && alive(child), "the stall mark must not kill a quiet script");
    assert.ok(!said.text().some((l) => /stopping/.test(l)), `nothing may be stopped at the mark: ${said.text().join("\n")}`);
    await assert.rejects(u.applyUpdate(), /earlier update is still running/, "a second update must not start beside the first");
    const record = path.join(TMP, "update-script.json");
    assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).pid, parent, "the running script is recorded, for a restart to find");

    await until(() => !alive(parent) && !alive(child), "the script and its child to be stopped at the ceiling", 20_000);
    await until(() => !fs.existsSync(record), "the record to be cleared once the script exits", 5_000);
    assert.ok(said.text("log", "warn").some((l) => /^\[updater\] the update has written nothing for .*, the hard ceiling; stopping it/.test(l)), said.text().join("\n"));
    assert.ok(said.text("log", "warn").some((l) => /^\[updater\] stopping the update script \(pid \d+\) and everything it started/.test(l)));
  });

  // Windows stops the tree with taskkill; here it is made to fail, as it does on
  // a process it may not end. The script still runs, so updates stay refused,
  // and every place the operator looks says why and what to do.
  it("a stop that does not take says why, keeps refusing with the way out, and lifts once the script is ended by hand", async (t: TestContext) => {
    const said = recordConsole(t);
    const taskkillFails = ((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
      setImmediate(() => cb(new Error("ERROR: The process with PID 1 could not be terminated. Reason: Access is denied.")));
      return {};
    }) as never;
    const { u, parent, child } = await startStandIn("true", { hardStallMs: 1500, platform: "win32", execFile: taskkillFails });
    await until(() => said.text("log", "warn").some((l) => /could not stop the update script/.test(l)), "the failed stop to be said", 20_000);
    assert.ok(
      said.text("log", "warn").some((l) => new RegExp(`^\\[updater\\] could not stop the update script \\(pid ${parent}, taskkill\\): .*Access is denied.*; new updates are refused until it exits`).test(l)),
      said.text().join("\n"),
    );
    assert.ok(alive(parent), "the stand-in was not stopped");
    const way = new RegExp(`Could not stop the update script \\(pid ${parent}, taskkill\\).*New updates are refused until it exits\\. End process ${parent} by hand`);
    assert.match(u.getStatus().lastResult?.log ?? "", way, "the update's result says it, for the panel");
    await assert.rejects(u.applyUpdate(), way, "and so does the refusal");

    process.kill(-pidOrThrow(parent), "SIGKILL"); // the manual fix
    await until(() => !alive(parent) && !alive(child), "the script to be ended by hand", 10_000);
    await u.applyUpdate();
    const again = JSON.parse(fs.readFileSync(path.join(TMP, "update-script.json"), "utf8")).pid as number;
    started.push(ownProcess(again, { group: true })); // its group, for cleanup
    assert.equal(u.getStatus().phase, "updating", "updates start again");
    // End the second run too, and wait for this updater to stop watching, so
    // its lines cannot reach the next test.
    process.kill(-pidOrThrow(again), "SIGKILL");
    await until(() => u.getStatus().phase === "idle" && !fs.existsSync(path.join(TMP, "update-script.json")), "the second run to end", 15_000);
  });

  it("a quiet script that writes again is followed again, and is not stopped", async (t: TestContext) => {
    const said = recordConsole(t);
    const { u, parent } = await startStandIn(`sleep 1; echo "[update] npm ci finished" >> "$STAGE_UPDATE_LIVE_LOG"`, { hardStallMs: 60_000 });
    await until(() => said.text("log", "warn").some((l) => /update STALLED/.test(l)), "the stall mark", 15_000);
    await until(() => u.getStatus().phase === "updating", "the update to be followed again", 15_000);
    assert.ok(said.text("log", "warn").some((l) => /^\[updater\] the update marked stalled is writing again; following it/.test(l)), said.text().join("\n"));
    assert.ok(alive(parent), "a script that wrote again must not be stopped");
  });
});

// `fetch --tags --force` takes whatever origin says a tag is. The server reads
// the commit GitHub names for the tag it pinned and hands it to the update
// script, which refuses a fetched tag anywhere else (scripts/update-scripts.test.ts
// runs that half). This half: the commit reaches the script's environment, and
// an unreadable answer goes ahead unchecked, saying so.
describe("the commit a checkout's update is checked against", () => {
  let savedKind: string | undefined;
  before(() => {
    savedKind = process.env.STAGE_UTILITY_INSTALL_KIND;
    process.env.STAGE_UTILITY_INSTALL_KIND = "git";
  });
  after(() => {
    if (savedKind === undefined) delete process.env.STAGE_UTILITY_INSTALL_KIND;
    else process.env.STAGE_UTILITY_INSTALL_KIND = savedKind;
  });

  /** git as a clean checkout on beta, one release behind. */
  async function checkoutGit(args: string[]): Promise<string> {
    const a = args.join(" ");
    if (a === "rev-parse --show-toplevel") return APP_ROOT;
    if (a === "rev-parse --abbrev-ref HEAD") return "beta";
    if (a.startsWith("tag --list")) return "v1.10.0-beta.31\nv1.10.0-beta.30";
    if (a.startsWith("describe")) return "v1.10.0-beta.30";
    if (a.startsWith("rev-parse --short")) return "abc1234";
    if (a.startsWith("show -s")) return "2026-08-13T00:00:00Z";
    if (a.startsWith("rev-list --count")) return "1";
    return "";
  }

  /** What launch() passed to spawn: the script's environment, and its options. */
  let spawned: Record<string, unknown> = {};
  async function applyWith(fetchTagCommit: (tag: string) => Promise<string>): Promise<Record<string, string>> {
    let env: Record<string, string> = {};
    const capture = ((_cmd: string, _args: string[], opts: { env: Record<string, string> }) => {
      env = opts.env;
      spawned = opts;
      return { unref() {}, on() {}, once() {} };
    }) as never;
    const u = new Updater({
      git: checkoutGit,
      fetchReleases: async () => RELEASES,
      fetchTagCommit,
      version: () => "1.10.0-beta.30",
      spawn: capture,
      stallMs: 40,
      pinned: { git: async () => Buffer.alloc(0), readFile: async () => Buffer.alloc(0) },
    });
    await u.checkForUpdate();
    await u.applyUpdate();
    await until(() => u.getStatus().phase === "idle", "the stand-in apply to end", 15_000);
    return env;
  }

  it("hands the script the commit GitHub names for the pinned tag", async (t: TestContext) => {
    recordConsole(t);
    const asked: string[] = [];
    const env = await applyWith(async (tag) => {
      asked.push(tag);
      return "a".repeat(40);
    });
    assert.deepEqual(asked, ["v1.10.0-beta.31"]);
    assert.equal(env.STAGE_UPDATE_TAG, "v1.10.0-beta.31");
    assert.equal(env.STAGE_UPDATE_TAG_COMMIT, "a".repeat(40));
    // Where the script asks, before it restarts, whether a service is under way.
    assert.match(env.STAGE_UPDATE_SERVER_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  });

  // The survival check (scripts/survival/parent.ts) spawns its stand-in with
  // UPDATE_SCRIPT_SPAWN, so it proves only what the updater does if the updater
  // spawns with exactly those too.
  it("spawns the script with the options the survival check spawns its stand-in with", async (t: TestContext) => {
    recordConsole(t);
    await applyWith(async () => "a".repeat(40));
    // Exactly: an option added beside them at the spawn (shell, uid) is one the survival check does not run.
    const { cwd: _cwd, env: _env, ...options } = spawned;
    assert.deepEqual(options, { ...UPDATE_SCRIPT_SPAWN });
  });

  it("goes ahead unchecked when GitHub cannot say, and logs why", async (t: TestContext) => {
    const said = recordConsole(t);
    const env = await applyWith(async () => {
      throw new Error("Tag read failed: GitHub answered 403");
    });
    assert.equal(env.STAGE_UPDATE_TAG, "v1.10.0-beta.31");
    assert.equal(env.STAGE_UPDATE_TAG_COMMIT, "");
    assert.ok(
      said.text("log", "warn").some((l) => /^\[updater\] could not read the commit GitHub names for v1\.10\.0-beta\.31; .*GitHub answered 403/.test(l)),
      JSON.stringify(said.text()),
    );
  });
});

// A Homebrew box reads the tap's formula on every check. A failure there used to
// return null without a word, so a tap that never answered looked exactly like
// a tap with nothing to say. It is said once per stretch of failures, not once
// per hourly check.
describe("an unreadable Homebrew tap", () => {
  let savedKind: string | undefined;
  before(() => {
    savedKind = process.env.STAGE_UTILITY_INSTALL_KIND;
    process.env.STAGE_UTILITY_INSTALL_KIND = "homebrew";
  });
  after(() => {
    if (savedKind === undefined) delete process.env.STAGE_UTILITY_INSTALL_KIND;
    else process.env.STAGE_UTILITY_INSTALL_KIND = savedKind;
  });

  it("is logged once across repeated checks, with why", async (t: TestContext) => {
    const said = recordConsole(t);
    const u = new Updater({
      git: noRepoGit,
      fetchReleases: async () => RELEASES,
      version: () => "1.10.0-beta.30",
      fetchTap: async () => new Response("", { status: 503 }),
    });
    const { packaged } = u as unknown as { packaged: { installable(track: string): Promise<unknown> } };
    const installableHere = packaged.installable.bind(packaged);
    await installableHere("beta");
    await installableHere("beta");
    await installableHere("beta");
    const told = said.lines.filter((l) => /could not read the Homebrew tap's formula version/.test(l.text));
    assert.deepEqual(told.map((l) => l.level), ["log"], JSON.stringify(said.text()));
    assert.match(told[0]!.text, /^\[updater\] .*the tap answered 503/);
  });
});

// The refusal lived in memory, so a server restarted while an update script was
// still running would start a second one beside it. The script's pid is kept in
// the data dir; the next run holds it while it lives and clears it once it is
// gone. A record from another boot is gone whatever holds its pid now.
describe("an update script from before a restart", () => {
  const record = path.join(TMP, "update-script.json");
  const BOOT = 1_800_000_000_000;
  let savedKind: string | undefined;
  const mine: OwnedProcess[] = [];
  before(() => {
    savedKind = process.env.STAGE_UTILITY_INSTALL_KIND;
    process.env.STAGE_UTILITY_INSTALL_KIND = "tarball";
  });
  after(() => {
    for (const owned of mine) killIfStillOurs(owned);
    fs.rmSync(record, { force: true });
    if (savedKind === undefined) delete process.env.STAGE_UTILITY_INSTALL_KIND;
    else process.env.STAGE_UTILITY_INSTALL_KIND = savedKind;
  });

  const fresh = () =>
    new Updater({
      git: noRepoGit,
      fetchReleases: async () => RELEASES,
      version: () => "1.10.0-beta.30",
      spawn: deadSpawn,
      stallMs: 40,
      bootAt: () => BOOT + 5_000,
    });

  it("is held while it lives: a new update is refused, and allowed once it has exited", async (t: TestContext) => {
    const said = recordConsole(t);
    const sleeper = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const pid = sleeper.pid!;
    mine.push(ownProcess(pid));
    const exited = new Promise((r) => sleeper.once("exit", r));
    fs.writeFileSync(record, JSON.stringify({ pid, bootAt: BOOT }));

    const u = fresh();
    u.recoverApplyRecord();
    assert.ok(said.text("log", "warn").some((l) => new RegExp(`^\\[updater\\] an update script from before this server started \\(pid ${pid}\\) is still running`).test(l)), said.text().join("\n"));
    await u.checkForUpdate();
    await assert.rejects(u.applyUpdate(), /earlier update is still running/);

    process.kill(pidOrThrow(pid), "SIGKILL");
    await exited;
    await u.applyUpdate();
    assert.ok(said.text("log", "warn").some((l) => /has exited; updates may start again/.test(l)), said.text().join("\n"));
    assert.equal(fs.existsSync(record), false, "the record of the exited script is cleared");
    await until(() => u.getStatus().phase === "idle", "the stand-in apply to end", 15_000);
  });

  // Adopted, it is watched as this run's own script is: a restart must not lift
  // the hard ceiling. Its silence counts from its last write; what it wrote
  // before this server started is not replayed onto /log.
  it("is stopped at the hard ceiling, and what it wrote before the restart is not replayed", async (t: TestContext) => {
    const said = recordConsole(t);
    const sleeper = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const pid = sleeper.pid!;
    mine.push(ownProcess(pid));
    let gone = false;
    sleeper.once("exit", () => (gone = true));
    // A real update deletes the result file before it spawns, so the only result an
    // adopted script can meet is its own. Clear the one an earlier test left: compared
    // to the second, a result stamped in this same second would read as this run's.
    fs.rmSync(resultFile(), { force: true });
    fs.writeFileSync(path.join(TMP, "update-live.log"), "[update] said before the restart\n");
    fs.writeFileSync(record, JSON.stringify({ pid, bootAt: BOOT }));

    const u = new Updater({
      git: noRepoGit,
      fetchReleases: async () => RELEASES,
      version: () => "1.10.0-beta.30",
      spawn: deadSpawn,
      bootAt: () => BOOT + 5_000,
      hardStallMs: 1500,
    });
    u.recoverApplyRecord();
    await until(() => gone, "the adopted script to be stopped at the ceiling", 20_000);
    assert.ok(said.text("log", "warn").some((l) => /^\[updater\] the update has written nothing for .*, the hard ceiling; stopping it/.test(l)), said.text().join("\n"));
    assert.ok(said.text("log", "warn").some((l) => new RegExp(`^\\[updater\\] stopping the update script \\(pid ${pid}\\)`).test(l)), said.text().join("\n"));
    assert.ok(!said.text().some((l) => /said before the restart/.test(l)), `the old log must not be replayed: ${said.text().join("\n")}`);
    await until(() => !fs.existsSync(record), "the record to be cleared once it exits", 5_000);
  });

  it("a recorded pid that is gone is cleared at boot", (t: TestContext) => {
    const said = recordConsole(t);
    fs.writeFileSync(record, JSON.stringify({ pid: 999_999, bootAt: BOOT }));
    fresh().recoverApplyRecord();
    assert.equal(fs.existsSync(record), false);
    assert.ok(said.text("log", "warn").some((l) => /cleared the record of an earlier update script \(pid 999999\)/.test(l)), said.text().join("\n"));
  });

  it("a record from another boot is cleared, whatever holds its pid now", (t: TestContext) => {
    const said = recordConsole(t);
    // This test runner's own pid is certainly alive.
    fs.writeFileSync(record, JSON.stringify({ pid: process.pid, bootAt: BOOT - 3_600_000 }));
    fresh().recoverApplyRecord();
    assert.equal(fs.existsSync(record), false);
    assert.ok(said.text("log", "warn").some((l) => /cleared the record/.test(l)), said.text().join("\n"));
  });
});

// A check in flight when an apply launches settles after it. It used to write
// phase "idle" over "updating": the UI and Home Assistant showed no update while
// one ran, the stall watch saw a run already over, and a second apply was taken.
// The check's result is kept (a failed or deferred-restart apply leaves this
// process alive, and the next apply pins from it); only the phase is the run's.
describe("a check that settles during an apply", () => {
  const NEWER = [
    ...parseReleases([
      {
        tag_name: "v1.10.0-beta.32",
        name: "v1.10.0-beta.32",
        draft: false,
        published_at: "2026-08-14T00:00:00Z",
        assets: [{ name: platformAsset("1.10.0-beta.32", process.platform, process.arch) }],
      },
    ]),
    ...RELEASES,
  ];
  let savedKind: string | undefined;
  before(() => {
    savedKind = process.env.STAGE_UTILITY_INSTALL_KIND;
    process.env.STAGE_UTILITY_INSTALL_KIND = "tarball";
  });
  after(() => {
    if (savedKind === undefined) delete process.env.STAGE_UTILITY_INSTALL_KIND;
    else process.env.STAGE_UTILITY_INSTALL_KIND = savedKind;
  });

  /** An updater whose next releases read, once armed, is held until released. */
  function held(stallMs: number) {
    let hold: { release: (r: typeof RELEASES) => void; fail: (e: Error) => void } | null = null;
    let arm = false;
    const u = new Updater({
      git: noRepoGit,
      fetchReleases: () =>
        arm
          ? new Promise((release, fail) => {
              arm = false;
              hold = { release, fail };
            })
          : Promise.resolve(RELEASES),
      version: () => "1.10.0-beta.30",
      spawn: deadSpawn,
      stallMs,
    });
    return {
      u,
      armed: () => (arm = true),
      release: (r: typeof RELEASES) => hold!.release(r),
      fail: (e: Error) => hold!.fail(e),
      waiting: () => hold !== null,
    };
  }

  it("keeps the apply's phase, and the check's result", async () => {
    fs.rmSync(resultFile(), { force: true });
    const h = held(400);
    await h.u.checkForUpdate(); // sets the track, so the apply needs no check of its own
    const before = h.u.getStatus().lastCheckedAt;
    h.armed();
    const check = h.u.checkForUpdate();
    await until(() => h.waiting(), "the check to reach its fetch", 5_000);
    assert.equal((await h.u.applyUpdate()).phase, "updating", "the apply must actually start");

    h.release(NEWER);
    const returned = await check;
    assert.equal(h.u.getStatus().phase, "updating", "a check that settles mid-apply must not end the apply");
    assert.equal(h.u.getStatus().step, "pull");
    assert.equal(returned.phase, "updating", "nor report it ended");
    assert.equal(h.u.getStatus().targetTag, "v1.10.0-beta.32", "the check's result is kept");
    assert.notEqual(h.u.getStatus().lastCheckedAt, before);

    // The run is still watched: the silent child is called stalled and recorded.
    await until(() => h.u.getStatus().phase === "idle" && fs.existsSync(resultFile()), "the stall verdict", 15_000);
    assert.equal(JSON.parse(fs.readFileSync(resultFile(), "utf8")).ok, false, "the failed run ends failed");

    // A check after the run is over writes as any check does.
    const next = await h.u.checkForUpdate();
    assert.equal(next.phase, "idle");
    assert.equal(next.error, null);
  });

  it("a check that fails mid-apply does not end it either", async () => {
    const h = held(60_000);
    await h.u.checkForUpdate();
    h.armed();
    const check = h.u.checkForUpdate();
    await until(() => h.waiting(), "the check to reach its fetch", 5_000);
    await h.u.applyUpdate();
    h.fail(new Error("GitHub unreachable"));
    await check;
    assert.equal(h.u.getStatus().phase, "updating", "a failed check mid-apply must not end the apply");
    assert.match(h.u.getStatus().error ?? "", /unreachable/, "its failure is still reported");
  });
});
