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
// and update.sh has no timeout of its own, so a hung fetch or npm could resume
// hours later, finish, and kill the server mid-service; meanwhile a second
// update could start in the same tree. Here the "script" is a real detached
// bash that ignores SIGTERM and leaves a grandchild in its group, spawned with
// the Updater's own options, so dropping `detached` or signalling only the
// leader leaves a pid alive and the test red.
describe("a stalled apply's script", () => {
  const pidDir = fs.mkdtempSync(path.join(TMP, "stall-pids-"));
  const parentPidFile = path.join(pidDir, "parent.pid");
  const childPidFile = path.join(pidDir, "child.pid");
  const started: number[] = [];
  let savedKind: string | undefined;

  /** Runs a hung stand-in script under the options launch() passes. */
  const hungSpawn = ((_cmd: string, _args: string[], opts: Parameters<typeof spawn>[2]) =>
    spawn(
      "bash",
      ["-c", `trap '' TERM; sleep 300 & echo $! > "${childPidFile}"; echo $$ > "${parentPidFile}"; wait`],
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

  it("is stopped with everything it started, and no second update starts until it has exited", async () => {
    const u = new Updater({
      git: noRepoGit,
      fetchReleases: async () => RELEASES,
      version: () => "1.10.0-beta.30",
      spawn: hungSpawn,
      stallMs: 40,
      stopGraceMs: 3000,
    });
    await u.checkForUpdate();
    await u.applyUpdate();

    await until(() => fs.existsSync(parentPidFile) && fs.existsSync(childPidFile), "the stand-in script to start", 15_000);
    const parent = Number(fs.readFileSync(parentPidFile, "utf8"));
    const child = Number(fs.readFileSync(childPidFile, "utf8"));
    started.push(parent, child);
    assert.ok(alive(parent) && alive(child), "both stand-in processes run before the stall");

    await until(() => u.getStatus().phase === "idle", "the stall verdict", 15_000);

    // The script ignores SIGTERM, so it is still alive inside the grace period:
    // the phase says idle, and a new update must still be refused.
    assert.ok(alive(parent), "the script outlives SIGTERM until the grace period ends");
    await assert.rejects(u.applyUpdate(), /earlier update is still running/, "a second update must not start beside the first");

    await until(() => !alive(parent) && !alive(child), "the script and its child to be killed", 15_000);
    const recorded = JSON.parse(fs.readFileSync(resultFile(), "utf8")) as { log: string };
    assert.match(recorded.log, /was stopped/);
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

  async function applyWith(fetchTagCommit: (tag: string) => Promise<string>): Promise<Record<string, string>> {
    let env: Record<string, string> = {};
    const capture = ((_cmd: string, _args: string[], opts: { env: Record<string, string> }) => {
      env = opts.env;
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
    captureConsole(t, "log", "warn");
    const asked: string[] = [];
    const env = await applyWith(async (tag) => {
      asked.push(tag);
      return "a".repeat(40);
    });
    assert.deepEqual(asked, ["v1.10.0-beta.31"]);
    assert.equal(env.STAGE_UPDATE_TAG, "v1.10.0-beta.31");
    assert.equal(env.STAGE_UPDATE_TAG_COMMIT, "a".repeat(40));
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
