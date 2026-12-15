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
import { captureConsole } from "./fixtures/capture-console.js";
import { APP_ROOT } from "./app-root.js";
import type { ReleaseInfo } from "./update/release-check.js";
import { releaseCommitAsset } from "./update/release-commit-asset.js";

const TMP = tempDataDir("stage-stall-", { home: true });

const { Updater } = await import("./updater.js");
const { parseReleases } = await import("./update/release-check.js");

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
  const started: number[] = [];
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
    const pidDir = fs.mkdtempSync(path.join(TMP, "stall-pids-"));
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
    await until(() => fs.existsSync(parentFile) && fs.existsSync(childFile), "the stand-in script to start", 15_000);
    const parent = Number(fs.readFileSync(parentFile, "utf8"));
    const child = Number(fs.readFileSync(childFile, "utf8"));
    started.push(parent, child);
    return { u, parent, child };
  }

  before(() => {
    savedKind = process.env.STAGE_UTILITY_INSTALL_KIND;
    process.env.STAGE_UTILITY_INSTALL_KIND = "tarball";
  });
  after(() => {
    // Only the pids this test started, whatever state it failed in.
    for (const pid of started) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    if (savedKind === undefined) delete process.env.STAGE_UTILITY_INSTALL_KIND;
    else process.env.STAGE_UTILITY_INSTALL_KIND = savedKind;
  });

  it("is only marked at the stall, refuses a second update, and is stopped with its children at the hard ceiling", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    const { u, parent, child } = await startStandIn("true", { hardStallMs: 2500 });

    await until(() => u.getStatus().phase === "idle", "the stall mark", 15_000);
    assert.ok(lines.some((l) => /^\[updater\] update STALLED at step pull .*still watching it/.test(l)), lines.join("\n"));

    // Marked, not killed: well past the mark, both are alive.
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(alive(parent) && alive(child), "the stall mark must not kill a quiet script");
    assert.ok(!lines.some((l) => /stopping/.test(l)), `nothing may be stopped at the mark: ${lines.join("\n")}`);
    await assert.rejects(u.applyUpdate(), /earlier update is still running/, "a second update must not start beside the first");
    const record = path.join(TMP, "update-script.json");
    assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).pid, parent, "the running script is recorded, for a restart to find");

    await until(() => !alive(parent) && !alive(child), "the script and its child to be stopped at the ceiling", 20_000);
    await until(() => !fs.existsSync(record), "the record to be cleared once the script exits", 5_000);
    assert.ok(lines.some((l) => /^\[updater\] the update has written nothing for .*, the hard ceiling; stopping it/.test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => /^\[updater\] stopping the update script \(pid \d+\) and everything it started/.test(l)));
  });

  // Windows stops the tree with taskkill; here it is made to fail, as it does on
  // a process it may not end. The script still runs, so updates stay refused,
  // and every place the operator looks says why and what to do.
  it("a stop that does not take says why, keeps refusing with the way out, and lifts once the script is ended by hand", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    const taskkillFails = ((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
      setImmediate(() => cb(new Error("ERROR: The process with PID 1 could not be terminated. Reason: Access is denied.")));
      return {};
    }) as never;
    const { u, parent, child } = await startStandIn("true", { hardStallMs: 1500, platform: "win32", execFile: taskkillFails });
    await until(() => lines.some((l) => /could not stop the update script/.test(l)), "the failed stop to be said", 20_000);
    assert.ok(
      lines.some((l) => new RegExp(`^\\[updater\\] could not stop the update script \\(pid ${parent}, taskkill\\): .*Access is denied.*; new updates are refused until it exits`).test(l)),
      lines.join("\n"),
    );
    assert.ok(alive(parent), "the stand-in was not stopped");
    const way = new RegExp(`Could not stop the update script \\(pid ${parent}, taskkill\\).*New updates are refused until it exits\\. End process ${parent} by hand`);
    assert.match(u.getStatus().lastResult?.log ?? "", way, "the update's result says it, for the panel");
    await assert.rejects(u.applyUpdate(), way, "and so does the refusal");

    process.kill(-parent, "SIGKILL"); // the manual fix
    await until(() => !alive(parent) && !alive(child), "the script to be ended by hand", 10_000);
    await u.applyUpdate();
    const again = JSON.parse(fs.readFileSync(path.join(TMP, "update-script.json"), "utf8")).pid as number;
    started.push(-again); // its group, for cleanup
    assert.equal(u.getStatus().phase, "updating", "updates start again");
    // End the second run too, and wait for this updater to stop watching, so
    // its lines cannot reach the next test.
    process.kill(-again, "SIGKILL");
    await until(() => u.getStatus().phase === "idle" && !fs.existsSync(path.join(TMP, "update-script.json")), "the second run to end", 15_000);
  });

  it("a quiet script that writes again is followed again, and is not stopped", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    const { u, parent } = await startStandIn(`sleep 1; echo "[update] npm ci finished" >> "$STAGE_UPDATE_LIVE_LOG"`, { hardStallMs: 60_000 });
    await until(() => lines.some((l) => /update STALLED/.test(l)), "the stall mark", 15_000);
    await until(() => u.getStatus().phase === "updating", "the update to be followed again", 15_000);
    assert.ok(lines.some((l) => /^\[updater\] the update marked stalled is writing again; following it/.test(l)), lines.join("\n"));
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

  type ReleaseByTag = (tag: string) => Promise<ReleaseInfo | null>;
  /** The release as the workflow publishes it now, with its release-commit asset. */
  const PINNED = "b".repeat(40);
  const pinnedRelease: ReleaseByTag = async (tag) => ({ ...RELEASES[0], tag, assets: ["stage-utility-x.tar.gz", releaseCommitAsset(PINNED)] });
  /** A release from before the asset existed. */
  const unpinnedRelease: ReleaseByTag = async (tag) => ({ ...RELEASES[0], tag, assets: ["stage-utility-x.tar.gz"] });

  function newUpdater(fetchTagCommit: (tag: string) => Promise<string>, fetchReleaseByTag: ReleaseByTag, capture: never) {
    return new Updater({
      git: checkoutGit,
      fetchReleases: async () => RELEASES,
      fetchTagCommit,
      fetchReleaseByTag,
      version: () => "1.10.0-beta.30",
      spawn: capture,
      stallMs: 40,
      pinned: { git: async () => Buffer.alloc(0), readFile: async () => Buffer.alloc(0) },
    });
  }

  async function applyWith(
    fetchTagCommit: (tag: string) => Promise<string>,
    fetchReleaseByTag: ReleaseByTag = unpinnedRelease,
  ): Promise<Record<string, string>> {
    let env: Record<string, string> = {};
    const capture = ((_cmd: string, _args: string[], opts: { env: Record<string, string> }) => {
      env = opts.env;
      return { unref() {}, on() {}, once() {} };
    }) as never;
    const u = newUpdater(fetchTagCommit, fetchReleaseByTag, capture);
    await u.checkForUpdate();
    await u.applyUpdate();
    await until(() => u.getStatus().phase === "idle", "the stand-in apply to end", 15_000);
    return env;
  }

  it("hands the script the commit the release pins, and does not ask the tag's ref", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    const refAsked: string[] = [];
    const env = await applyWith(async (tag) => {
      refAsked.push(tag);
      return "a".repeat(40);
    }, pinnedRelease);
    assert.equal(env.STAGE_UPDATE_TAG, "v1.10.0-beta.31");
    // The ref moves with a tag moved on GitHub; the immutable release does not.
    assert.equal(env.STAGE_UPDATE_TAG_COMMIT, PINNED);
    assert.deepEqual(refAsked, []);
    assert.ok(!lines.some((l) => /could not pin/.test(l)), JSON.stringify(lines));
  });

  it("a release with no release-commit asset falls back to the commit GitHub names for the tag, and says it could not pin it", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    const asked: string[] = [];
    const env = await applyWith(async (tag) => {
      asked.push(tag);
      return "a".repeat(40);
    }, unpinnedRelease);
    assert.deepEqual(asked, ["v1.10.0-beta.31"]);
    assert.equal(env.STAGE_UPDATE_TAG, "v1.10.0-beta.31");
    assert.equal(env.STAGE_UPDATE_TAG_COMMIT, "a".repeat(40));
    assert.equal(lines.filter((l) => /could not pin/.test(l)).length, 1, JSON.stringify(lines));
    assert.ok(
      lines.some((l) => /^\[updater\] could not pin the commit for v1\.10\.0-beta\.31: its release has no release-commit asset; checking the fetched tag against GitHub's tag ref instead/.test(l)),
      JSON.stringify(lines),
    );
    // Where the script asks, before it restarts, whether a service is under way.
    assert.match(env.STAGE_UPDATE_SERVER_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("a release that cannot be read falls back to the tag's ref, and says why", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    const env = await applyWith(
      async () => "a".repeat(40),
      async () => {
        throw new Error("GitHub answered https://api.github.com/x with a redirect, which is refused");
      },
    );
    assert.equal(env.STAGE_UPDATE_TAG_COMMIT, "a".repeat(40));
    assert.ok(
      lines.some((l) => /^\[updater\] could not pin the commit for v1\.10\.0-beta\.31: its release could not be read — .*with a redirect, which is refused/.test(l)),
      JSON.stringify(lines),
    );
  });

  it("a release whose release-commit assets name no single commit refuses the update, and nothing is spawned", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    let spawned = false;
    const capture = (() => {
      spawned = true;
      return { unref() {}, on() {}, once() {} };
    }) as never;
    const u = newUpdater(
      async () => "a".repeat(40),
      async (tag) => ({ ...RELEASES[0], tag, assets: [releaseCommitAsset(PINNED), releaseCommitAsset("c".repeat(40))] }),
      capture,
    );
    await u.checkForUpdate();
    await assert.rejects(u.applyUpdate(), /^Error: Cannot update to v1\.10\.0-beta\.31: the release has 2 release-commit-\* asset\(s\) that do not name one commit/);
    assert.equal(spawned, false);
    assert.ok(lines.some((l) => /^\[updater\] refusing v1\.10\.0-beta\.31: the release has 2 release-commit-\* asset/.test(l)), JSON.stringify(lines));
  });

  it("goes ahead unchecked when GitHub cannot say, and logs why", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    const env = await applyWith(async () => {
      throw new Error("Tag read failed: GitHub answered 403");
    });
    assert.equal(env.STAGE_UPDATE_TAG, "v1.10.0-beta.31");
    assert.equal(env.STAGE_UPDATE_TAG_COMMIT, "");
    assert.ok(
      lines.some((l) => /^\[updater\] could not read the commit GitHub names for v1\.10\.0-beta\.31; .*GitHub answered 403/.test(l)),
      JSON.stringify(lines),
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
    const lines = captureConsole(t, "log", "warn");
    const u = new Updater({
      git: noRepoGit,
      fetchReleases: async () => RELEASES,
      version: () => "1.10.0-beta.30",
      fetchTap: async () => new Response("", { status: 503 }),
    });
    const installableHere = (u as unknown as { installableHere(track: string): Promise<unknown> }).installableHere.bind(u);
    await installableHere("beta");
    await installableHere("beta");
    await installableHere("beta");
    const said = lines.filter((l) => /could not read the Homebrew tap's formula version/.test(l));
    assert.equal(said.length, 1, JSON.stringify(lines));
    assert.match(said[0], /^\[updater\] .*the tap answered 503/);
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
  const mine: number[] = [];
  before(() => {
    savedKind = process.env.STAGE_UTILITY_INSTALL_KIND;
    process.env.STAGE_UTILITY_INSTALL_KIND = "tarball";
  });
  after(() => {
    for (const pid of mine) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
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
    const lines = captureConsole(t, "log", "warn");
    const sleeper = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const pid = sleeper.pid!;
    mine.push(pid);
    const exited = new Promise((r) => sleeper.once("exit", r));
    fs.writeFileSync(record, JSON.stringify({ pid, bootAt: BOOT }));

    const u = fresh();
    u.recoverApplyRecord();
    assert.ok(lines.some((l) => new RegExp(`^\\[updater\\] an update script from before this server started \\(pid ${pid}\\) is still running`).test(l)), lines.join("\n"));
    await u.checkForUpdate();
    await assert.rejects(u.applyUpdate(), /earlier update is still running/);

    process.kill(pid, "SIGKILL");
    await exited;
    await u.applyUpdate();
    assert.ok(lines.some((l) => /has exited; updates may start again/.test(l)), lines.join("\n"));
    assert.equal(fs.existsSync(record), false, "the record of the exited script is cleared");
    await until(() => u.getStatus().phase === "idle", "the stand-in apply to end", 15_000);
  });

  // Adopted, it is watched as this run's own script is: a restart must not lift
  // the hard ceiling. Its silence counts from its last write; what it wrote
  // before this server started is not replayed onto /log.
  it("is stopped at the hard ceiling, and what it wrote before the restart is not replayed", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    const sleeper = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const pid = sleeper.pid!;
    mine.push(pid);
    let gone = false;
    sleeper.once("exit", () => (gone = true));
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
    assert.ok(lines.some((l) => /^\[updater\] the update has written nothing for .*, the hard ceiling; stopping it/.test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => new RegExp(`^\\[updater\\] stopping the update script \\(pid ${pid}\\)`).test(l)), lines.join("\n"));
    assert.ok(!lines.some((l) => /said before the restart/.test(l)), `the old log must not be replayed: ${lines.join("\n")}`);
    await until(() => !fs.existsSync(record), "the record to be cleared once it exits", 5_000);
  });

  it("a recorded pid that is gone is cleared at boot", (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    fs.writeFileSync(record, JSON.stringify({ pid: 999_999, bootAt: BOOT }));
    fresh().recoverApplyRecord();
    assert.equal(fs.existsSync(record), false);
    assert.ok(lines.some((l) => /cleared the record of an earlier update script \(pid 999999\)/.test(l)), lines.join("\n"));
  });

  it("a record from another boot is cleared, whatever holds its pid now", (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    // This test runner's own pid is certainly alive.
    fs.writeFileSync(record, JSON.stringify({ pid: process.pid, bootAt: BOOT - 3_600_000 }));
    fresh().recoverApplyRecord();
    assert.equal(fs.existsSync(record), false);
    assert.ok(lines.some((l) => /cleared the record/.test(l)), lines.join("\n"));
  });
});
