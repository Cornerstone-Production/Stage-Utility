// Only the track switch an operator pressed may install an older release.
//
// Moving a box from beta to stable can install a lower version (2.1.0-beta.3 to
// 2.0.0), so switchTrack's launch hands the update script one permission: the
// release it worked out as the chosen track's newest (STAGE_UPDATE_STEP_DOWN), for
// that run. scripts/update-gate.ts refuses any older release without it. This
// drives the real updater, as a git checkout with git, the releases API and the
// spawn stood in for, through each other way an update script is started, and
// hands the environment each spawn got to the real gate on an older release:
//
//   - the scheduled update (stage-controller's auto-update calls
//     applyUpdate({ deferRestart }) on its own),
//   - a retry of a failed update (Update again, POST /api/update/apply),
//   - the restart-pending path (a build applied, its restart waiting),
//   - a relaunch after a crash, whose environment carries a switch's permission
//     and the hand-set override, with a dead script's record on disk.
//
// None may carry the permission, and the gate must refuse each. The first test is
// the control: the switch itself carries it, and the gate lets that run step down.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";

import { APP_ROOT } from "./app-root.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { until } from "./fixtures/within.js";

const TMP = tempDataDir("stage-step-down-", { home: true });

const { Updater } = await import("./updater.js");
const { parseReleases } = await import("./update/release-check.js");
const { FIRST_SIGNED } = await import("./release-tags.js");

// Either side of FIRST_SIGNED, so moving it moves nothing here.
const MAJOR = Number(/^v(\d+)\./.exec(FIRST_SIGNED)?.[1]) + 1;
const INSTALLED = `${MAJOR}.1.0-beta.3`;
const BETA_NEXT = `v${MAJOR}.1.0-beta.4`;
const STABLE = `v${MAJOR}.0.0`;

/** A stable release from before signing began, as main's newest was when this shipped. */
const UNSIGNED_STABLE = "v1.0.0";

const releases = (stable: string) =>
  parseReleases([BETA_NEXT, `v${INSTALLED}`, stable].map((tag) => ({ tag_name: tag, name: tag, draft: false, published_at: "2026-12-01T00:00:00Z", body: "" })));

/** git as a clean checkout on beta, at INSTALLED, with `stable` the newest on main. */
const checkoutGit = (STABLE: string) => async (args: string[]): Promise<string> => {
  const a = args.join(" ");
  if (a === "rev-parse --show-toplevel") return APP_ROOT;
  if (a === "rev-parse --abbrev-ref HEAD") return "beta";
  if (a.startsWith("fetch")) return "";
  if (a.startsWith("tag --list") && a.endsWith("origin/main")) return STABLE;
  if (a.startsWith("tag --list")) return [STABLE, `v${INSTALLED}`, BETA_NEXT].join("\n");
  if (a.startsWith("describe")) return `v${INSTALLED}`;
  if (a.startsWith("rev-parse --short")) return "abc1234";
  if (a.startsWith("show -s")) return "2026-12-01T00:00:00Z";
  if (a.startsWith("rev-list --count")) return "1";
  if (a.startsWith("log")) return "fix(x): a fix";
  if (a === "status --porcelain") return "";
  throw new Error(`unexpected git call: git ${a}`);
};

type Env = Record<string, string | undefined>;

/** An updater whose every spawn is recorded and runs a script that fails at once, as
 *  a refused or broken update does, so the run ends and the next may start. */
function updater(spawned: Env[], stable = STABLE) {
  return new Updater({
    git: checkoutGit(stable),
    fetchReleases: async () => releases(stable),
    fetchTagCommit: async () => "a".repeat(40),
    version: () => INSTALLED,
    pinned: { git: async () => Buffer.alloc(0), readFile: async () => Buffer.alloc(0) },
    stallMs: 60_000,
    spawn: ((_command: string, _args: string[], o: { env: Env }) => {
      spawned.push(o.env);
      return spawn("sh", ["-c", `printf '{"ok":false,"finishedAt":"%s","log":"refused"}' "$(date -u +%Y-%m-%dT%H:%M:%S.999Z)" > "$STAGE_UPDATE_RESULT"`], { env: o.env as NodeJS.ProcessEnv, stdio: "ignore" });
    }) as never,
  });
}

/** Wait for the run to end: the failed result read, the phase back to idle. */
async function ended(u: InstanceType<typeof Updater>): Promise<void> {
  await until(() => u.getStatus().phase === "idle" && u.getStatus().lastResult?.ok === false, "the update run to end", 15_000);
}

/** A checkout installed at INSTALLED, for the gate to read HEAD:package.json from. */
const installedTree = (() => {
  const dir = fs.mkdtempSync(path.join(TMP, "installed-"));
  const g = (...a: string[]) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: dir }).status, 0, a.join(" "));
  g("init", "-q");
  fs.writeFileSync(path.join(dir, "package.json"), `{"version":"${INSTALLED}"}\n`);
  g("add", "-A");
  g("commit", "-q", "-m", "installed");
  return dir;
})();

/** The real gate, run as the update script runs it, with the permissions a spawn's environment carried. */
function gate(env: Env, tag: string): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, ["--no-warnings", path.join(APP_ROOT, "scripts", "update-gate.ts"), env.STAGE_UPDATE_BRANCH ?? "", tag], {
    cwd: installedTree,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      STAGE_UPDATE_CHECKOUT: env.STAGE_UPDATE_CHECKOUT ?? "",
      STAGE_UPDATE_STEP_DOWN: env.STAGE_UPDATE_STEP_DOWN ?? "",
      STAGE_UPDATE_ALLOW_UNSIGNED: env.STAGE_UPDATE_ALLOW_UNSIGNED ?? "",
    },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

/** No permission in what was spawned, and the gate refuses the older release with what was. */
function refusesOlder(env: Env): void {
  assert.equal(env.STAGE_UPDATE_STEP_DOWN, "", "no track-switch permission");
  assert.equal(env.STAGE_UPDATE_ALLOW_UNSIGNED, "", "no override");
  const r = gate(env, STABLE);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, new RegExp(`\\[update\\] ${STABLE.replace(/\./g, "\\.")} is older than the installed v${INSTALLED.replace(/\./g, "\\.")} - refusing a downgrade`));
}

const KEYS = ["STAGE_UTILITY_INSTALL_KIND", "STAGE_UPDATE_STEP_DOWN", "STAGE_UPDATE_ALLOW_UNSIGNED", "STAGE_UPDATE_CHECKOUT"];
let saved: Env = {};
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  process.env.STAGE_UTILITY_INSTALL_KIND = "git";
  for (const f of ["update-track", "update-result.json", "update-progress.json", "update-live.log", "update-restart-pending", "update-script.json"]) {
    fs.rmSync(path.join(TMP, f), { force: true });
  }
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("a track switch to a track with no signed release", () => {
  it("is refused before anything runs, saying there is no signed release on this track yet, and logged", async (t: TestContext) => {
    const logs = captureConsole(t, "log", "warn");
    const spawned: Env[] = [];
    const u = updater(spawned, UNSIGNED_STABLE);
    await u.checkForUpdate();
    await assert.rejects(u.switchTrack("main"), (err: Error & { status?: number }) => {
      assert.match(err.message, /^Cannot switch to main: no signed release on this track yet: the newest release on main is v1\.0\.0, older than v[\d.]+-beta\.\d+, the first with a signed manifest/);
      assert.equal(err.status, 409);
      return true;
    });
    assert.deepEqual(spawned, [], "no update script was started");
    assert.equal(u.getStatus().phase, "idle");
    assert.ok(logs.some((l) => /\[updater\] refused the switch to main: no signed release on this track yet/.test(l)), "a line /log shows");
  });
});

describe("a packaged install's track switch to a track with no signed release", () => {
  // A packaged install is not git: it installs from release archives checked by their
  // own SHA256 and never runs the git gate, so the signed-manifest refusal is not its.
  it("is not refused for want of a signed release, and runs", async (t: TestContext) => {
    const logs = captureConsole(t, "log", "warn");
    process.env.STAGE_UTILITY_INSTALL_KIND = "tarball";
    const spawned: Env[] = [];
    const u = new Updater({
      git: async (args: string[]) => {
        if (args[0] === "rev-parse" && args[1] === "--show-toplevel") throw new Error("fatal: not a git repository");
        throw new Error(`unexpected git call on a packaged install: git ${args.join(" ")}`);
      },
      fetchReleases: async () => releases(UNSIGNED_STABLE),
      version: () => INSTALLED,
      pinned: { git: async () => Buffer.alloc(0), readFile: async () => Buffer.alloc(0) },
      stallMs: 60_000,
      spawn: ((_command: string, _args: string[], o: { env: Env }) => {
        spawned.push(o.env);
        return spawn("sh", ["-c", `printf '{"ok":false,"finishedAt":"%s","log":"refused"}' "$(date -u +%Y-%m-%dT%H:%M:%S.999Z)" > "$STAGE_UPDATE_RESULT"`], { env: o.env as NodeJS.ProcessEnv, stdio: "ignore" });
      }) as never,
    });
    await u.checkForUpdate();
    await u.switchTrack("main");
    assert.equal(spawned.length, 1, "the switch ran its installer");
    assert.equal(spawned[0].STAGE_TRACK, "main");
    assert.equal(spawned[0].STAGE_VERSION, UNSIGNED_STABLE, "to the newest release on main, signed manifest or not");
    assert.ok(!logs.some((l) => /no signed release on this track yet/.test(l)), "no refusal is logged");
    await ended(u);
  });
});

describe("the track-switch permission", () => {
  it("is carried by the track switch alone, and lets that run step down to the newest release on the chosen track", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const spawned: Env[] = [];
    const u = updater(spawned);
    await u.checkForUpdate();
    await u.switchTrack("main");
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].STAGE_UPDATE_STEP_DOWN, STABLE);
    assert.equal(spawned[0].STAGE_UPDATE_CHECKOUT, "1");
    const r = gate(spawned[0], STABLE);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, new RegExp(`the track switch to main steps down from v${INSTALLED.replace(/\./g, "\\.")} to ${STABLE.replace(/\./g, "\\.")}`));
    await ended(u);
  });

  it("never rides the scheduled update, even the one right after a failed switch", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const spawned: Env[] = [];
    const u = updater(spawned);
    await u.checkForUpdate();
    await u.switchTrack("main");
    await ended(u);
    // What stage-controller's auto-update runs, in either of its modes.
    await u.applyUpdate({ deferRestart: true });
    await ended(u);
    await u.applyUpdate({ deferRestart: false });
    await ended(u);
    assert.equal(spawned.length, 3);
    refusesOlder(spawned[1]);
    refusesOlder(spawned[2]);
  });

  // The git strategy drops stepDown unless checkout is set, so the env checks above stay
  // green if applyUpdate hands it the tag. Asked of the strategy's own input instead.
  it("is never handed to the strategy by applyUpdate, only by the track switch", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const u = updater([]);
    const strategy = (u as unknown as { strategy: { plan: (o: { stepDown: string | null; checkout: boolean }) => unknown } }).strategy;
    const asked = t.mock.method(strategy, "plan");
    await u.checkForUpdate();
    await u.applyUpdate({ deferRestart: true });
    await ended(u);
    await u.applyUpdate();
    await ended(u);
    await u.switchTrack("main");
    await ended(u);
    assert.deepEqual(asked.mock.calls.map((c) => [c.arguments[0].checkout, c.arguments[0].stepDown]), [[false, null], [false, null], [true, STABLE]]);
  });

  it("never rides a retry of the failed switch", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const spawned: Env[] = [];
    const u = updater(spawned);
    await u.checkForUpdate();
    await u.switchTrack("main");
    await ended(u);
    // Update again from Settings (POST /api/update/apply), and Switch on the track already followed.
    await u.applyUpdate();
    await ended(u);
    await u.switchTrack("beta");
    await ended(u);
    assert.equal(spawned.length, 3);
    refusesOlder(spawned[1]);
    refusesOlder(spawned[2]);
  });

  it("never rides an update while a restart is pending", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const spawned: Env[] = [];
    const u = updater(spawned);
    await u.checkForUpdate();
    await u.switchTrack("main");
    await ended(u);
    // The marker a script leaves when it applied a build and its restart waits.
    fs.writeFileSync(path.join(TMP, "update-restart-pending"), new Date().toISOString());
    assert.equal(u.getStatus().restartPending, true);
    await u.applyUpdate({ deferRestart: true });
    await ended(u);
    assert.equal(spawned.length, 2);
    refusesOlder(spawned[1]);
  });

  it("never rides a relaunch after a crash, whatever environment the new process inherited", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    // The crashed run's script left its record, and the relaunched server's
    // environment carries a switch's permission and the hand-set override.
    fs.writeFileSync(path.join(TMP, "update-script.json"), JSON.stringify({ pid: 2_147_483_000, bootAt: 1 }));
    process.env.STAGE_UPDATE_STEP_DOWN = STABLE;
    process.env.STAGE_UPDATE_ALLOW_UNSIGNED = "1";
    process.env.STAGE_UPDATE_CHECKOUT = "1";
    const spawned: Env[] = [];
    const u = updater(spawned);
    u.recoverApplyRecord();
    await u.checkForUpdate();
    await u.applyUpdate();
    await ended(u);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].STAGE_UPDATE_CHECKOUT, "", "not a track switch");
    refusesOlder(spawned[0]);
  });
});
