import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";

import {
  CRASH_LOOP_UPTIME_SEC,
  CRASH_STREAK_GAP_MS,
  KICK_DELAYS_SEC,
  crashKickStep,
  exitForRestart,
  prepareRelaunch,
  scheduleRelaunch,
  type RelaunchDeps,
} from "./relaunch.js";
import { DAEMON_LABEL, KNOWN_DAEMON_LABELS, LEGACY_DAEMON_LABELS, type DaemonLabel, type LabelProbe } from "./launchd-label.js";
import type { InstallKind } from "./install-kind.js";
import type { SpawnPlan } from "./strategy.js";
import { FORMULA } from "./homebrew-strategy.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { launchctlStub, readCalls, recordingLaunchctl } from "../fixtures/launchctl-stub.js";
import { EXIT_BOUND_MS, EXIT_WAIT_SEC } from "../exit-bound.js";
import { ownProcess, pidOrThrow } from "../fixtures/own-process.js";

// exitForRestart's way out reaches the baptism timer's store.
tempDataDir("relaunch-");

// The regression this guards: "restart" meant exit(0) and let the service
// manager relaunch us — but launchd PARKS nondemand spawns ("pended nondemand
// spawn = inefficient"), so a Homebrew box that restarted for a config restore
// simply never came back. Observed live 2026-08-13.

const BETA_KEG = `/opt/homebrew/Cellar/${FORMULA.beta}/1.10.0-beta.28/libexec`;
const MAIN_KEG = `/opt/homebrew/Cellar/${FORMULA.main}/1.9.5/libexec`;

/**
 * The plan prepareRelaunch makes for an install whose launchd job is `label`, or
 * for a macOS tarball install where no job can be found when `label` is null.
 * The label reaches prepareRelaunch the way production gives it one: in
 * XPC_SERVICE_NAME, with launchd otherwise reporting nothing loaded.
 */
function planFor(kind: InstallKind, appRoot: string, platform: NodeJS.Platform, label: DaemonLabel | null): SpawnPlan | null {
  const env = { XPC_SERVICE_NAME: label ?? "0" };
  return prepareRelaunch(kind, appRoot, platform, env, () => "not-loaded").plan;
}

describe("the plan prepareRelaunch makes", () => {
  it("kickstarts the beta formula's label on a Homebrew beta install", () => {
    const p = planFor("homebrew", BETA_KEG, "darwin", null);
    assert.ok(p, "must plan a relaunch on launchd");
    // Every kick target, extracted — not substring absence, which "-beta"
    // containing "stage-utility" would satisfy under any quoting change.
    const targets = [...p.args.join(" ").matchAll(/-p "[^"]*\/([^"]+)"/g)].map((m) => m[1]);
    assert.equal(targets.length, 4, "exactly the gui and system domains, once the process has exited and once past the bound");
    for (const t of targets) assert.equal(t, `homebrew.mxcl.${FORMULA.beta}`);
  });

  it("matches the formula on a path segment, so main cannot win inside the beta keg's name", () => {
    const p = planFor("homebrew", MAIN_KEG, "darwin", null);
    assert.ok(p!.args.join(" ").includes(`homebrew.mxcl.${FORMULA.main}`));
  });

  it("kickstarts whichever daemon label the caller resolved on a macOS tarball install", () => {
    for (const label of KNOWN_DAEMON_LABELS) {
      const p = planFor("tarball", "/usr/local/stage-utility/current", "darwin", label);
      const targets = [...p!.args.join(" ").matchAll(/-p "[^"]*\/([^"]+)"/g)].map((m) => m[1]);
      assert.equal(targets.length, 6, "exactly the gui and system domains, in each of the three ways it kicks");
      for (const t of targets) assert.equal(t, label);
    }
  });

  it("a macOS tarball install with no resolved label plans nothing rather than kicking a guess", () => {
    assert.equal(planFor("tarball", "/usr/local/stage-utility/current", "darwin", null), null);
  });

  it("kicks WITHOUT killing once the process has gone, and with -k only past the bound and only as this job: both domains, never fatal", () => {
    // -p is "start if not running": if KeepAlive already relaunched the server
    // (a box where launchd did not park it), the healthy successor is left
    // alone. -k there would kill it mid-boot and start a third instance. Past
    // the bound the process has not exited, and -k is what ends it, only when
    // launchd runs this process as the job (XPC_SERVICE_NAME), never a probed one.
    const asJob = planFor("tarball", "/usr/local/stage-utility/current", "darwin", DAEMON_LABEL)!.args.join(" ");
    const [past, waited] = [asJob.slice(0, asJob.indexOf("else waited=")), asJob.slice(asJob.indexOf("else waited="))];
    assert.match(waited, /"\$lc" kickstart -p "gui\/\$\(id -u\)\//, "gui domain for brew services as a user");
    assert.match(waited, /"\$lc" kickstart -p "system\//, "system domain for a root daemon");
    assert.ok(!waited.includes("-k"), "must not kill a successor KeepAlive already started");
    assert.match(past, /"\$lc" kickstart -k -p "gui\/\$\(id -u\)\/[^"]+" 2>\/dev\/null \|\| "\$lc" kickstart -k -p "system\/[^"]+" 2>\/dev\/null \|\| true/);
    assert.ok(waited.trimEnd().endsWith("|| true; fi"), "a failed kickstart must not become a crash");
    const notJob = planFor("homebrew", BETA_KEG, "darwin", null)!.args.join(" ");
    assert.ok(!notJob.includes("-k"), "a server launchd does not run as the job is never ended");
  });

  it("plans nothing where the service manager already relaunches reliably", () => {
    // systemd has Restart=always; Task Scheduler has RestartCount.
    //
    // Every case is handed a RESOLVED label and a recognisable install, so the
    // only thing that can make it null is the platform / kind itself. Without
    // the label the tarball cases returned null for want of one, and deleting
    // the platform check left this green.
    assert.equal(planFor("tarball", "/opt/stage-utility/current", "linux", DAEMON_LABEL), null);
    assert.equal(planFor("tarball", "C:\\Program Files\\Stage Utility\\current", "win32", DAEMON_LABEL), null);
    assert.equal(planFor("homebrew", BETA_KEG, "linux", DAEMON_LABEL), null);
    assert.equal(planFor("git", "/Users/x/stage-utility", "darwin", DAEMON_LABEL), null);
    assert.equal(planFor("unknown", "/somewhere", "darwin", DAEMON_LABEL), null);
  });

  it("an unrecognisable keg path plans nothing rather than kicking a guessed label", () => {
    assert.equal(planFor("homebrew", "/weird/place/libexec", "darwin", null), null);
  });
});

describe("prepareRelaunch: the label comes from the running job, not a constant", () => {
  const ROOT = "/usr/local/stage-utility/current";
  const nothingLoaded: LabelProbe = () => "not-loaded";

  it("a box launchd started under the NEW label kicks the new label", () => {
    const r = prepareRelaunch("tarball", ROOT, "darwin", { XPC_SERVICE_NAME: DAEMON_LABEL }, nothingLoaded);
    assert.equal(r.job, DAEMON_LABEL);
    const script = r.plan!.args.join(" ");
    assert.ok(script.includes(`/${DAEMON_LABEL}"`));
    assert.ok(!script.includes(LEGACY_DAEMON_LABELS[0]));
    assert.equal(r.failure, null);
  });

  it("a pre-rename box, still under the LEGACY label, kicks the legacy label", () => {
    // The in-app update never rewrites the plist, so this is what every Mac
    // installed before the rename looks like after upgrading to this code.
    const r = prepareRelaunch("tarball", ROOT, "darwin", { XPC_SERVICE_NAME: LEGACY_DAEMON_LABELS[0] }, nothingLoaded);
    assert.equal(r.job, LEGACY_DAEMON_LABELS[0]);
    const script = r.plan!.args.join(" ");
    assert.ok(script.includes(`/${LEGACY_DAEMON_LABELS[0]}"`));
    assert.ok(!script.includes(DAEMON_LABEL));
  });

  it("no usable environment: probes launchd and finds the legacy job", () => {
    const r = prepareRelaunch("tarball", ROOT, "darwin", { XPC_SERVICE_NAME: "0" }, (l) => (l === LEGACY_DAEMON_LABELS[0] ? "loaded" : "not-loaded"));
    assert.equal(r.job, LEGACY_DAEMON_LABELS[0]);
    assert.equal(r.failure, null);
  });

  it("no known job anywhere: plans nothing and SAYS why", () => {
    const r = prepareRelaunch("tarball", ROOT, "darwin", { XPC_SERVICE_NAME: "0" }, nothingLoaded);
    assert.equal(r.plan, null);
    assert.equal(r.job, null);
    assert.match(r.failure ?? "", /no known launchd job/);
  });

  it("an install that is not a launchd tarball neither probes nor reports a failure", () => {
    let probed = false;
    const probe: LabelProbe = () => ((probed = true), "not-loaded");
    for (const [kind, platform] of [
      ["tarball", "linux"],
      ["checkout", "darwin"],
    ] as const) {
      const r = prepareRelaunch(kind === "checkout" ? "git" : kind, ROOT, platform, {}, probe);
      assert.equal(r.plan, null);
      assert.equal(r.failure, null);
    }
    assert.equal(probed, false);
  });

  it("a Homebrew install keeps its own label whatever the environment says", () => {
    const r = prepareRelaunch("homebrew", BETA_KEG, "darwin", { XPC_SERVICE_NAME: DAEMON_LABEL }, nothingLoaded);
    assert.equal(r.job, `homebrew.mxcl.${FORMULA.beta}`);
  });
});

describe("scheduleRelaunch: the real exit path, with launchd and the spawn faked", () => {
  const ROOT = "/usr/local/stage-utility/current";

  interface Spawned {
    command: string;
    args: string[];
  }

  /** Runs scheduleRelaunch with fakes and reports what it spawned and logged. */
  function run(over: Partial<RelaunchDeps>) {
    const spawned: Spawned[] = [];
    let unrefs = 0;
    const logs: string[] = [];
    const errors: string[] = [];
    const prep = scheduleRelaunch({
      kind: "tarball",
      appRoot: ROOT,
      platform: "darwin",
      env: {},
      probe: () => "not-loaded",
      spawn: (command, args) => {
        spawned.push({ command, args });
        return { unref: () => void unrefs++ };
      },
      log: { log: (m: string) => void logs.push(m), error: (m: string) => void errors.push(m) },
      ...over,
    });
    return { prep, spawned, unrefs, logs, errors };
  }

  it("a pre-rename Mac spawns bash with a script that kicks the LEGACY label", () => {
    const r = run({ env: { XPC_SERVICE_NAME: LEGACY_DAEMON_LABELS[0] } });
    assert.equal(r.spawned.length, 1, "must spawn exactly one helper");
    assert.equal(r.spawned[0].command, "bash");
    const script = r.spawned[0].args.at(-1)!;
    assert.ok(script.includes(`/${LEGACY_DAEMON_LABELS[0]}"`), script);
    assert.ok(!script.includes(DAEMON_LABEL), "must not also kick the new label");
    assert.equal(r.unrefs, 1, "the helper must be detached from our exit");
    assert.equal(r.errors.length, 0);
  });

  it("a Mac on the new label spawns a script that kicks the NEW label", () => {
    const r = run({ env: { XPC_SERVICE_NAME: DAEMON_LABEL } });
    assert.equal(r.spawned.length, 1);
    const script = r.spawned[0].args.at(-1)!;
    assert.ok(script.includes(`/${DAEMON_LABEL}"`), script);
    assert.ok(!script.includes(LEGACY_DAEMON_LABELS[0]));
  });

  it("logs ONE line naming the job it kicks", () => {
    const r = run({ env: { XPC_SERVICE_NAME: DAEMON_LABEL } });
    assert.equal(r.logs.length, 1);
    assert.match(r.logs[0], /^\[relaunch\] /);
    assert.ok(r.logs[0].includes(`job ${DAEMON_LABEL}`), r.logs[0]);
  });

  it("the helper is spawned detached with stdio ignored, so it outlives us", () => {
    let options: unknown;
    run({
      env: { XPC_SERVICE_NAME: DAEMON_LABEL },
      spawn: (_c, _a, o) => ((options = o), { unref: () => {} }),
    });
    assert.equal((options as { detached?: boolean }).detached, true);
    assert.equal((options as { stdio?: string }).stdio, "ignore");
  });

  it("a job it cannot find: logs the failure on [relaunch] and spawns NOTHING", () => {
    const r = run({ env: { XPC_SERVICE_NAME: "0" } });
    assert.equal(r.spawned.length, 0);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /^\[relaunch\] cannot kick this server back up/);
    assert.match(r.errors[0], /no known launchd job/);
    assert.equal(r.prep.failure !== null, true, "the caller is told too");
  });

  it("an install that is not a launchd job neither spawns nor complains", () => {
    const r = run({ platform: "linux" });
    assert.equal(r.spawned.length, 0);
    assert.equal(r.errors.length, 0);
    assert.equal(r.logs.length, 0);
    assert.equal(r.prep.failure, null);
  });

  it("a Homebrew install spawns a kick of its own formula's label", () => {
    const r = run({ kind: "homebrew", appRoot: BETA_KEG });
    assert.equal(r.spawned.length, 1);
    assert.ok(r.spawned[0].args.at(-1)!.includes(`homebrew.mxcl.${FORMULA.beta}`));
  });
});

// A server that crashed at every boot was kicked back up every ~2.1 s on macOS
// (100 ms to exit, a 2 s sleep, kickstart), with no end. A crash soon after a
// start now extends a streak kept in the data dir, and the kick waits longer
// each time, up to a minute. A crash after real uptime, or long after the last
// one, is restarted at the ordinary pause: a live service is never held dark by
// an old streak.
describe("a crash loop at boot backs off", () => {
  const T0 = 1_800_000_000_000;
  const quiet = { warn: () => {} };
  const streakFile = () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "crash-streak-")), "crash-streak.json");
    return () => file;
  };

  it("waits longer with each early crash, up to the ceiling", () => {
    const file = streakFile();
    const steps = Array.from({ length: 8 }, (_, i) => crashKickStep(file, 3, T0 + i * 10_000, quiet));
    assert.deepEqual(steps.map((s) => KICK_DELAYS_SEC[s]), [2, 4, 8, 16, 32, 60, 60, 60]);
  });

  it("a crash after real uptime is restarted at the ordinary pause", () => {
    const file = streakFile();
    for (let i = 0; i < 4; i++) crashKickStep(file, 3, T0 + i * 10_000, quiet);
    assert.equal(crashKickStep(file, CRASH_LOOP_UPTIME_SEC + 1, T0 + 50_000, quiet), 0);
    assert.equal(crashKickStep(file, 3, T0 + 60_000, quiet), 1, "and a new streak starts from there");
  });

  it("a streak whose last crash is long past has ended", () => {
    const file = streakFile();
    for (let i = 0; i < 4; i++) crashKickStep(file, 3, T0 + i * 10_000, quiet);
    assert.equal(crashKickStep(file, 3, T0 + 30_000 + CRASH_STREAK_GAP_MS + 1, quiet), 0);
  });

  it("never throws on the crash path: an unreadable or unwritable streak is a first crash, and says so", () => {
    const corrupt = streakFile();
    fs.writeFileSync(corrupt(), "{not json");
    assert.equal(crashKickStep(corrupt, 3, T0, quiet), 0);
    const warned: string[] = [];
    const nowhere = path.join(os.tmpdir(), "no-such-dir-for-crash-streak", "crash-streak.json");
    assert.equal(crashKickStep(() => nowhere, 3, T0, { warn: (m: string) => void warned.push(m) }), 0);
    assert.match(warned[0] ?? "", /^\[relaunch\] could not keep the crash count/);
    // The data dir itself failing to resolve still leaves a kick to schedule.
    const unresolvable = () => {
      throw new Error("no data dir");
    };
    assert.equal(crashKickStep(unresolvable, 3, T0, quiet), 0);
  });

  it("says when it waits longer than usual", () => {
    const file = streakFile();
    const warned: string[] = [];
    crashKickStep(file, 3, T0, { warn: (m: string) => void warned.push(m) });
    assert.equal(warned.length, 0, "a first crash is not a loop");
    crashKickStep(file, 3, T0 + 10_000, { warn: (m: string) => void warned.push(m) });
    assert.match(warned[0] ?? "", /^\[relaunch\] crashed 2 times in a row within 60 s of starting; kickstarting again in 4 s instead of 2 s/);
  });

  // Through the caller, as server.ts's uncaught-exception handler reaches it
  // (exitForRestart(100, 1)): the streak must reach the kick it spawns.
  it("exitForRestart: a crash soon after another kicks later, and an ordinary restart does not count", async () => {
    const file = streakFile();
    const crash = (code: number, at: number) => {
      const spawned: string[] = [];
      const exited: number[] = [];
      exitForRestart(0, code, {
        kind: "homebrew",
        appRoot: BETA_KEG,
        platform: "darwin",
        env: { XPC_SERVICE_NAME: "homebrew.mxcl.stage-utility-beta" },
        probe: () => "not-loaded",
        spawn: (_command, args) => {
          spawned.push(args.at(-1)!);
          return { unref: () => {} };
        },
        log: { log: () => {}, error: () => {} },
        streakFile: file,
        uptimeSec: 3,
        now: at,
        warn: quiet,
        // The way out has its own tests (shutdown.test.ts); here only the streak.
        leave: (c, _delayMs, exit) => exit(c),
        exit: (c) => void exited.push(c),
      });
      return { spawned, exited };
    };
    const first = crash(1, T0);
    const second = crash(1, T0 + 10_000);
    const ordinary = crash(0, T0 + 20_000);
    assert.equal(pauseOf(first.spawned[0]), 2);
    assert.equal(pauseOf(second.spawned[0]), 4, "the second crash in a row waits 4 s");
    assert.equal(pauseOf(ordinary.spawned[0]), 2, "a deliberate restart keeps the ordinary pause");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual([...first.exited, ...second.exited, ...ordinary.exited], [1, 1, 0], "each exits with its code");
  });

  // A config restore holds its lock until the process exits: a throw out of the
  // kick that skipped the exit left a server refusing every restore and backup.
  it("exitForRestart still exits when the kick cannot be spawned, and says why", async () => {
    const exited: number[] = [];
    const warned: string[] = [];
    const prep = exitForRestart(0, 0, {
      kind: "homebrew",
      appRoot: BETA_KEG,
      platform: "darwin",
      env: { XPC_SERVICE_NAME: "homebrew.mxcl.stage-utility-beta" },
      probe: () => "not-loaded",
      spawn: () => {
        throw new Error("spawn E2BIG");
      },
      log: { log: () => {}, error: () => {} },
      warn: { warn: (m: string) => void warned.push(m) },
      leave: (c, _delayMs, exit) => exit(c),
      exit: (c) => void exited.push(c),
    });
    assert.match(prep.failure ?? "", /the relaunch could not be arranged \(spawn E2BIG\)/);
    assert.match(warned.join("\n"), /^\[relaunch\] the relaunch could not be arranged \(spawn E2BIG\); exiting anyway/m);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(exited, [0], "the exit is armed whatever the kick did");
  });

  // Before shutdown.js is loaded (the next test loads it): nothing has
  // registered the way out. The exit still happens, and a line says what it skipped.
  it("exitForRestart with no way out registered still exits, and says so", async (t) => {
    const said: string[] = [];
    t.mock.method(console, "error", (...a: unknown[]) => void said.push(a.join(" ")));
    const exited: number[] = [];
    exitForRestart(0, 1, {
      kind: "git",
      platform: "linux",
      env: {},
      log: { log: () => {}, error: () => {} },
      warn: quiet,
      exit: (c) => void exited.push(c),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(exited, [1], "the exit was not armed");
    assert.match(said.join("\n"), /^\[relaunch\] exiting without the way out: shutdown\.ts never registered it/m);
  });

  // The updater's restart, a config restore and the crash path all leave through
  // here: rows a recorder queued, or a merge or import held, are written first.
  it("exitForRestart writes the archive's last rows before it exits, by default through the way out a signal takes", async (t) => {
    const { sampleArchive } = await import("../archive/sample-archive.js");
    await import("../shutdown.js"); // registers the way out, as server.ts's import of it does
    const order: string[] = [];
    let settled!: () => void;
    const settling = new Promise<void>((resolve) => (settled = resolve));
    const real = sampleArchive.settleForExit.bind(sampleArchive);
    t.mock.method(sampleArchive, "settleForExit", async () => {
      order.push("settle");
      await settling;
      order.push("settled");
      return real();
    });
    let exited!: () => void;
    const exiting = new Promise<void>((resolve) => (exited = resolve));
    exitForRestart(0, 0, {
      kind: "git",
      platform: "linux",
      env: {},
      log: { log: () => {}, error: () => {} },
      warn: quiet,
      exit: (c) => {
        order.push(`exit ${c}`);
        exited();
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order, ["settle"], "exited before the archive's rows were written");
    settled();
    await exiting; // the rest of the way out (the baptism timer's save) takes its own time
    assert.deepEqual(order, ["settle", "settled", "exit 0"]);
  });

  it("the kick's pause after the exit is the step's delay", () => {
    const spawned: string[] = [];
    scheduleRelaunch({
      kind: "homebrew",
      appRoot: BETA_KEG,
      platform: "darwin",
      env: {},
      probe: () => "not-loaded",
      spawn: (_command, args) => {
        spawned.push(args.at(-1)!);
        return { unref: () => {} };
      },
      log: { log: () => {}, error: () => {} },
      kickStep: 3,
    });
    assert.equal(pauseOf(spawned[0]), 16);
  });
});

/** The pause a kick script takes between the exit and the kick. */
function pauseOf(script: string | undefined): number | null {
  const m = /waited=\$SECONDS; sleep (\d+);/.exec(script ?? "");
  return m ? Number(m[1]) : null;
}

// The kick was timed by a clock: `sleep 2; kickstart -p`. A way out that takes
// longer than that (shutdown.ts allows 15.5 s) was still running when the kick
// came, `-p` left a running job alone, and the respawn fell to KeepAlive, which
// launchd can park. These run the real helper (bash, `kill -0`) against a fake
// server process and a stand-in launchctl: the kick has to come after the
// process is gone, and a process that never goes is ended, said and bounded.
describe("the kick waits for the process to exit, not for a clock", { concurrency: true, timeout: 90_000 }, () => {
  /** A stand-in server: a `sleep` this test started, reparented away so it is reaped when it ends. */
  const fakeServer = (seconds: number) => ownProcess(pidOrThrow(Number(spawnSync("sh", ["-c", `sleep ${seconds} >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }).stdout.trim())));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** When `pid` was first seen gone, polling every 50 ms. */
  const goneAt = async (pid: number, ms: number) => {
    const until = Date.now() + ms;
    while (alive(pid)) {
      if (Date.now() > until) throw new Error(`pid ${pid} still running after ${ms} ms`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return Date.now();
  };
  const label = DAEMON_LABEL.replace(/\./g, "\\.");

  /**
   * A kick for a fake server living `seconds`, through the stand-in launchctl. One
   * t.after ends the server, waits for the helper, and only then removes the
   * stand-in (launchctl-stub.ts). `env` is the server's own environment: launchd
   * names the job it runs as in XPC_SERVICE_NAME; "0" is a login shell.
   */
  const kick = (t: TestContext, seconds: number, opts: { waitSec?: number; xpc?: string; jobPid?: (server: number) => number; extraEnv?: NodeJS.ProcessEnv } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kick-"));
    const stub = launchctlStub(dir);
    t.after(() => stub.dispose());
    const server = fakeServer(seconds);
    stub.adopt(server);
    const log = path.join(dir, "server.log");
    const started = Date.now();
    scheduleRelaunch({
      kind: "tarball",
      appRoot: "/usr/local/stage-utility/current",
      platform: "darwin",
      env: stub.env({ ...process.env, XPC_SERVICE_NAME: opts.xpc ?? DAEMON_LABEL, ...opts.extraEnv }, server.pid, { jobPid: opts.jobPid?.(server.pid) }),
      // Probed: launchd says the installed job is loaded, as it is on a Mac where
      // this server was started by hand.
      probe: () => "loaded",
      log: { log: () => {}, error: () => {} },
      pid: server.pid,
      ...(opts.waitSec === undefined ? {} : { waitSec: opts.waitSec }),
      logFile: () => log,
      launchctl: stub.launchctl,
      spawn: (command, args, options) => {
        const child = spawn(command, args, options);
        stub.helper(child.pid);
        return child;
      },
    });
    return { stub, server, started, serverLog: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "") };
  };

  it("waits past the longest way out a restart takes", () => {
    assert.ok(EXIT_WAIT_SEC * 1000 > EXIT_BOUND_MS + 1_200, `${EXIT_WAIT_SEC} s is not past the way out (${EXIT_BOUND_MS} ms) plus exitForRestart's longest delay`);
  });

  it("kicks once, with -p, after a server that takes 5 s to exit is gone", async (t) => {
    const { stub, server, started, serverLog } = kick(t, 5);
    const gone = await goneAt(server.pid, 15_000);
    const [call] = await stub.waitForCalls(1, 15_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const calls = stub.calls();
    assert.equal(calls.length, 1, `kicked more than once: ${JSON.stringify(calls)}`);
    assert.equal(call.alive, false, `kicked ${call.at - started} ms after the helper started, while the server was still running`);
    assert.ok(call.at >= gone + (KICK_DELAYS_SEC[0] - 0.3) * 1000, `kicked ${call.at - gone} ms after the server was gone, not after the ${KICK_DELAYS_SEC[0]} s pause`);
    assert.equal(call.args, `kickstart -p gui/${process.getuid!()}/${DAEMON_LABEL}`);
    assert.match(serverLog(), new RegExp(`^\\S+\\tinfo:e\\t\\[relaunch\\] the server \\(pid ${server.pid}\\) exited within \\d+ s; kickstarting job ${label} 2 s later$`, "m"));
  });

  // bash takes SECONDS from its environment: inherited at 100, the wait was over before it began.
  it("waits even when SECONDS comes in from the environment", async (t) => {
    const { stub, server } = kick(t, 3, { extraEnv: { SECONDS: "100" } });
    const gone = await goneAt(server.pid, 10_000);
    const [call] = await stub.waitForCalls(1, 10_000);
    assert.equal(call.alive, false, "kicked while the server was still running");
    assert.ok(call.at >= gone, "kicked before the server was gone");
  });

  it("ends a server past the bound that IS launchd's job, by its pid, and says so in server.log", async (t) => {
    const { stub, server, started, serverLog } = kick(t, 60, { waitSec: 2, jobPid: (pid) => pid });
    await stub.waitForCalls(1, 10_000);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const kickCall = stub.calls().find((c) => c.args.startsWith("kickstart"))!;
    assert.deepEqual(stub.calls().map((c) => c.args.split(" ")[0]), ["print", "kickstart"], "it reads the job's pid, then kicks once");
    assert.equal(kickCall.alive, true);
    assert.equal(kickCall.args, `kickstart -k -p gui/${process.getuid!()}/${DAEMON_LABEL}`, "a server past the bound is ended with -k");
    assert.ok(kickCall.at - started >= 1_000 && kickCall.at - started < 4_000, `forced ${kickCall.at - started} ms after the helper started, with a 2 s bound`);
    assert.match(
      serverLog(),
      new RegExp(`^\\S+\\terror:e\\t\\[relaunch\\] the server \\(pid ${server.pid}\\) was still running 2 s after it began to exit; kickstarting job ${label} with -k, which ends it$`, "m"),
    );
  });

  // -k ends whatever launchd runs as the job. A server that is not that job, or a
  // job that launchd runs as another pid, must not be ended in its place.
  for (const [what, opts, why] of [
    ["a server launchd found only by probing (run by hand)", { xpc: "0" }, `it is not launchd's job ${label}`],
    ["a server whose job launchd runs as another pid", { jobPid: (pid: number) => pid + 100_000 }, `launchd's job ${label} is not that process`],
  ] as const) {
    it(`does not end ${what} past the bound: it says so, and only kicks with -p`, async (t) => {
      const { stub, server, serverLog } = kick(t, 60, { waitSec: 2, ...opts });
      await stub.waitForCalls(1, 10_000);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const kicks = stub.calls().filter((c) => c.args.startsWith("kickstart"));
      assert.deepEqual(kicks.map((c) => c.args), [`kickstart -p gui/${process.getuid!()}/${DAEMON_LABEL}`], "the installed job was ended in this server's place");
      assert.match(
        serverLog(),
        new RegExp(`^\\S+\\terror:e\\t\\[relaunch\\] the server \\(pid ${server.pid}\\) was still running 2 s after it began to exit, and ${why}; not ending it, and kickstarting job ${label} only if it is not running$`, "m"),
      );
    });
  }

  // A test that fails part-way must not leave a helper that later finds the real
  // launchctl. The failing test runs as its own process (fixtures/kick-canary-child.ts)
  // with a canary launchctl on PATH right behind the stand-in: no call may reach it.
  it("a test that fails part-way never lets the kick fall through to another launchctl", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kick-canary-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const canaryLog = path.join(dir, "canary-calls");
    const canary = path.join(dir, "canary-bin");
    recordingLaunchctl(canary, canaryLog);
    const loader = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "node_modules", "tsx", "dist", "loader.mjs");
    const child = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "kick-canary-child.ts");
    const r = spawnSync(process.execPath, ["--import", loader, "--test", child], {
      // Its own run, not a subtest reporting to this one's runner.
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT")), CANARY_DIR: canary },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.notEqual(r.status, 0, `the child test was to fail:\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout + r.stderr, /failing part-way, on purpose/);
    // Its teardown waited for the helper; give a helper that escaped it time to reach a launchctl.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.deepEqual(readCalls(canaryLog), [], "the kick reached the launchctl behind the stand-in");
  });
});
