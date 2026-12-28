// Launchd can defer a KeepAlive respawn, so a detached helper kicks the job after exit.
//
// The kick is timed by the exit, not by a clock. `kickstart -p` starts a job only
// when it is not running, so a kick that lands while this process is still on its
// way out (shutdown.ts: up to EXIT_BOUND_MS, 15.5 s) does nothing, and the respawn
// is left to KeepAlive, which launchd can park. So the helper polls this process's
// pid (`kill -0`, every 0.2 s) until it is gone, waits the kick step's pause, and
// then kicks with `-p`. A process still there after EXIT_WAIT_SEC (22 s) is past
// every bound its way out has: the helper says so in server.log and kicks with
// `-k -p`, which ends it and starts the job. The pid is not checked for reuse: the
// kernel would have to hand the number on within one 0.2 s poll of the exit.

import { spawn, type SpawnOptions } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { APP_ROOT } from "../app-root.js";
import { detectInstallKind, type InstallKind } from "./install-kind.js";
import { FORMULA, kickstartLabel, serviceLabel } from "./homebrew-strategy.js";
import { launchctlProbe, resolveDaemonLabel, type LabelProbe } from "./launchd-label.js";
import type { SpawnPlan } from "./strategy.js";
import { armTimeout } from "../timers.js";
import { getUserDataPath } from "../app-paths.js";
import { errorMessage } from "../errors.js";
import { serverLogPath } from "../log-persist.js";
import { scrub, scrubError } from "../scrub.js";
import { EXIT_WAIT_SEC } from "../exit-bound.js";

/**
 * The seconds a kick waits after this process has exited, by how many crashes in a row came
 * soon after a start. The first is the ordinary pause; a server that crashes at
 * every boot doubles it up to a minute rather than restarting every 2 s
 * forever. A table of literals so the number that reaches the `bash -c` string
 * is written here, not derived from a file.
 */
export const KICK_DELAYS_SEC = [2, 4, 8, 16, 32, 60] as const;

/** A crash this soon after the process started counts toward a crash loop. A
 *  crash after longer than this is one crash: it is restarted at the ordinary
 *  pause, whatever came before, so a service under way is never held dark by
 *  an old streak. */
export const CRASH_LOOP_UPTIME_SEC = 60;

/** A streak whose last crash is older than this has ended, whatever happened
 *  between (a clean restart, a stop by hand): the longest kick plus a slow boot
 *  stays well inside it. */
export const CRASH_STREAK_GAP_MS = 5 * 60 * 1000;

/** The streak, as kept between runs. */
export interface CrashStreak {
  count: number;
  /** When its last crash happened, epoch ms. */
  at: number;
}

/** What exitForRestart set up, and — when it could not — why not. */
export interface RelaunchPrep {
  /** What to spawn; null when nothing is to be kicked. */
  plan: SpawnPlan | null;
  /** The launchd job the plan kicks, for the log. */
  job: string | null;
  /** Set when a launchd install needed a kick and no job could be found. */
  failure: string | null;
}

/** Nothing to kick, and nothing wrong. */
function nothingToKick(): RelaunchPrep {
  return { plan: null, job: null, failure: null };
}

/**
 * Wait for the exit, pause, then kick, leaving any successor launchd already
 * started running (`-p`). Past the bound, the process that would not exit is
 * ended (`-k -p`) only when it is the job: this process runs as that job
 * (`isThisJob`: launchd named it in XPC_SERVICE_NAME, not a probe that found it
 * loaded), and launchd's own pid for the job, read with `launchctl print`, is
 * the pid being waited on. Otherwise the hang is said and the job is only
 * kicked with `-p`: a hand-run server, or one under another job, never gets the
 * installed daemon ended in its place, and a reused pid is never ended either.
 *
 * What changes per run (the pid, the bound, server.log's path, the launchctl to
 * run) comes from the environment scheduleRelaunch spawns it with, never from
 * the script's text. SECONDS is reset first: bash takes it from the environment.
 * bash 3.2, as macOS ships it.
 */
function kickPrep(job: string, step: number, isThisJob: boolean): RelaunchPrep {
  const pause = KICK_DELAYS_SEC[Math.min(Math.max(0, step), KICK_DELAYS_SEC.length - 1)];
  const keep = (why: string) =>
    `say error "the server (pid $pid) was still running $bound s after it began to exit, and ${why}; not ending it, and kickstarting job ${job} only if it is not running"; ${kickstartLabel(job, { kill: false, bin: '"$lc"' })}`;
  const script = [
    `SECONDS=0; pid="$STAGE_RELAUNCH_PID"; bound="$STAGE_RELAUNCH_WAIT_SEC"; log="$STAGE_RELAUNCH_LOG"; lc="$STAGE_RELAUNCH_LAUNCHCTL"`,
    // One line in server.log's own format (log-persist.ts), which the next start replays into /log.
    `say() { [ -n "$log" ] && printf '%s\\t%s:e\\t[relaunch] %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" >>"$log" 2>/dev/null; }`,
    `jobpid() { { "$lc" print "gui/$(id -u)/${job}" 2>/dev/null || "$lc" print "system/${job}" 2>/dev/null; } | awk '$1 == "pid" && $2 == "=" { print $3; exit }'; }`,
    `while kill -0 "$pid" 2>/dev/null && [ "$SECONDS" -lt "$bound" ]; do sleep 0.2; done`,
    `if kill -0 "$pid" 2>/dev/null; then ` +
      (isThisJob
        ? `if [ "$(jobpid)" = "$pid" ]; then say error "the server (pid $pid) was still running $bound s after it began to exit; kickstarting job ${job} with -k, which ends it"; ${kickstartLabel(job, { kill: true, bin: '"$lc"' })}; else ${keep(`launchd's job ${job} is not that process`)}; fi`
        : keep(`it is not launchd's job ${job}`)),
    `else waited=$SECONDS; sleep ${pause}; say info "the server (pid $pid) exited within $waited s; kickstarting job ${job} ${pause} s later"; ${kickstartLabel(job, { kill: false, bin: '"$lc"' })}; fi`,
  ].join("; ");
  return { plan: { command: "bash", args: ["-c", script], env: {} }, job, failure: null };
}

/**
 * What to spawn so this server comes back after it exits — a null plan where the
 * service manager already does that reliably (everything that is not launchd, and
 * an install that is not one of ours).
 *
 * A macOS tarball install has no fixed label (see launchd-label.ts), so this
 * finds out which job it is running as. When none can be found there is nothing
 * safe to kick: the plan is null and `failure` says why, never a guess.
 * Everything that touches the system arrives as an argument, so the decision runs
 * under test with the real code and a fake launchd.
 */
export function prepareRelaunch(
  kind: InstallKind,
  appRoot: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  probe: LabelProbe = launchctlProbe,
  /** Index into KICK_DELAYS_SEC: 0 for an ordinary restart. */
  kickStep = 0,
): RelaunchPrep {
  if (platform !== "darwin") return nothingToKick();

  // Switch on a discriminant to keep appRoot-derived strings out of bash -c.
  switch (launchdKind(kind, appRoot)) {
    case "tarball": {
      const found = resolveDaemonLabel(env, probe);
      if (!found.ok) return { plan: null, job: null, failure: found.reason };
      return kickPrep(found.label, kickStep, found.via === "environment");
    }
    case "beta":
      return kickPrep(serviceLabel(FORMULA.beta), kickStep, env.XPC_SERVICE_NAME === serviceLabel(FORMULA.beta));
    case "main":
      return kickPrep(serviceLabel(FORMULA.main), kickStep, env.XPC_SERVICE_NAME === serviceLabel(FORMULA.main));
    default:
      return nothingToKick();
  }
}

function launchdKind(kind: InstallKind, appRoot: string): "tarball" | "beta" | "main" | null {
  if (kind === "tarball") return "tarball";
  if (kind !== "homebrew") return null;
  // The keg path names the formula, and the formula names the label. Matched on
  // a path segment so "stage-utility" inside "stage-utility-beta" cannot win by
  // being checked first.
  const segments = appRoot.split(/[\\/]+/);
  if (segments.includes(FORMULA.beta)) return "beta";
  if (segments.includes(FORMULA.main)) return "main";
  return null;
}

/** Schedule the relaunch with the exit, delaying exit so the HTTP response can flush. */
export function exitForRestart(delayMs: number, code = 0, deps: Partial<ExitDeps> = {}): RelaunchPrep {
  // Only launchd's kick waits longer: everywhere else the supervisor keeps its
  // own restart pace (systemd RestartSec, the Windows service's delay).
  const platform = deps.platform ?? process.platform;
  const kickStep =
    code !== 0 && platform === "darwin"
      ? crashKickStep(deps.streakFile ?? crashStreakFile, deps.uptimeSec ?? process.uptime(), deps.now ?? Date.now(), deps.warn ?? console)
      : 0;
  // The exit must follow whatever the kick does: a config restore holds its lock
  // until this process is gone, so a throw out of here (spawn refusing the
  // helper) would leave a server that refuses every restore and backup until
  // someone restarts it.
  let prep: RelaunchPrep;
  try {
    prep = scheduleRelaunch({ ...deps, platform, kickStep });
  } catch (err) {
    const failure = `the relaunch could not be arranged (${scrub(errorMessage(err))})`;
    (deps.warn ?? console).warn(`[relaunch] ${failure}; exiting anyway`);
    prep = { plan: null, job: null, failure };
  }
  if (!selfRecovers(deps.kind, deps.env)) {
    console.warn(
      "[relaunch] exiting, and NOTHING will start this server again: no service " +
        "manager is known for this install kind. Start it again by hand.",
    );
  }
  // The way out a SIGTERM takes (shutdown.ts): the services stopped, the
  // archive's rows written, each step bounded. Registered by shutdown.ts as it
  // loads rather than imported here: shutdown.ts reaches the recorders, and
  // this module is imported by modules they import, so an import is a cycle
  // that leaves a recorder class undefined while it loads.
  const exit = deps.exit ?? ((c: number) => process.exit(c));
  const leave = deps.leave ?? leaveThenExit;
  if (leave) leave(code, delayMs, exit);
  else {
    console.error("[relaunch] exiting without the way out: shutdown.ts never registered it, so rows the archive still holds are not written");
    armTimeout(() => exit(code), delayMs);
  }
  return prep;
}

/** The way out, then the exit: after `delayMs`, exit through `exit` with `code`. */
export type LeaveThenExit = (code: number, delayMs: number, exit: (code: number) => void) => void;

let leaveThenExit: LeaveThenExit | null = null;

/** shutdown.ts registers its way out here as it loads; exitForRestart leaves through it. */
export function setWayOut(fn: LeaveThenExit): void {
  leaveThenExit = fn;
}

/**
 * On an uncaught exception: say it, then exit through exitForRestart, not a
 * bare exit. "The supervisor restarts us" is not true on launchd, which parks
 * the respawn of a background job that exits ("pended nondemand spawn =
 * inefficient") and leaves the box dark until a human runs kickstart; and the
 * way out writes what the archive holds first. Exits 1, so a crash loop backs
 * off (crashKickStep). server.ts registers this above its first await.
 *
 * Exit, rather than keep serving: a synchronous throw can leave a lock held or
 * a socket unpaused, so resuming risks a process that is alive and quietly
 * wrong. The return value (RelaunchPrep) is not read: there is no operator to
 * tell, and a failure to arrange the relaunch is already on [relaunch] lines.
 */
export function exitOnCrash(): void {
  process.on("uncaughtException", (err) => {
    console.error("[server] uncaught exception — exiting so the supervisor restarts us:", scrubError(err));
    exitForRestart(100, 1);
  });
}

/** Everything exitForRestart touches beyond scheduleRelaunch's, so the crash
 *  path runs under test on any platform without exiting the test runner. */
export interface ExitDeps extends Omit<RelaunchDeps, "kickStep"> {
  streakFile: () => string;
  uptimeSec: number;
  now: number;
  warn: Pick<Console, "warn">;
  exit: (code: number) => void;
  /** The way out and the exit after it; the one shutdown.ts registers (setWayOut) when unset. */
  leave: LeaveThenExit;
}

/** A systemd or launchd fingerprint takes precedence over install kind.
 *  The production git checkout runs under systemd. */
export function selfRecovers(
  kind: InstallKind = detectInstallKind(process.env, APP_ROOT, fs.existsSync),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (supervisorInEnv(env)) return true;
  return kind === "tarball" || kind === "homebrew";
}

/** The fingerprint a service manager leaves on our environment. */
function supervisorInEnv(env: NodeJS.ProcessEnv): boolean {
  // systemd, every unit, since v232. JOURNAL_STREAM comes with it when logs go
  // to the journal, which is the default and what install.sh's unit produces.
  if (env.INVOCATION_ID || env.JOURNAL_STREAM) return true;
  // launchd sets this for managed jobs. "0" is what a plain login shell inherits
  // on macOS, so it means the opposite and must not count.
  if (env.XPC_SERVICE_NAME && env.XPC_SERVICE_NAME !== "0") return true;
  return false;
}

/** Where the crash streak is kept between runs. */
function crashStreakFile(): string {
  return path.join(getUserDataPath(), "crash-streak.json");
}

/**
 * The next streak, from the last one and how long this process ran. A crash
 * soon after starting extends it; a crash after real uptime starts it again.
 */
export function nextCrashStreak(prev: CrashStreak | null, uptimeSec: number, now: number): CrashStreak {
  const continues = prev !== null && uptimeSec <= CRASH_LOOP_UPTIME_SEC && now - prev.at >= 0 && now - prev.at <= CRASH_STREAK_GAP_MS;
  return { count: continues ? prev.count + 1 : 1, at: now };
}

/**
 * The kick step for a crash, keeping the streak in the file `where` names.
 *
 * On the uncaught-exception path, so nothing here may throw, the path lookup
 * included (a data dir that cannot be resolved must not cost the kickstart): an
 * unreadable streak is a first crash, and a streak that cannot be written is
 * said on the log and costs only the backoff.
 */
export function crashKickStep(where: () => string, uptimeSec: number, now = Date.now(), log: Pick<Console, "warn"> = console): number {
  let file: string | null = null;
  let prev: CrashStreak | null = null;
  try {
    file = where();
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { count?: unknown; at?: unknown };
    if (Number.isInteger(raw?.count) && (raw.count as number) > 0 && Number.isFinite(raw?.at)) {
      prev = { count: raw.count as number, at: raw.at as number };
    }
  } catch {
    // No streak yet, or not one this build can read: a first crash.
  }
  const next = nextCrashStreak(prev, uptimeSec, now);
  try {
    if (file === null) throw new Error("the data dir could not be resolved");
    fs.writeFileSync(file, JSON.stringify(next));
  } catch (err) {
    log.warn(`[relaunch] could not keep the crash count (${scrub(errorMessage(err))}); a crash at every start will restart every ${KICK_DELAYS_SEC[0]} s`);
  }
  const step = Math.min(next.count - 1, KICK_DELAYS_SEC.length - 1);
  if (step > 0) {
    log.warn(
      `[relaunch] crashed ${next.count} times in a row within ${CRASH_LOOP_UPTIME_SEC} s of starting; ` +
        `kickstarting again in ${KICK_DELAYS_SEC[step]} s instead of ${KICK_DELAYS_SEC[0]} s`,
    );
  }
  return step;
}

/** Everything scheduleRelaunch touches, so the real exit path runs under test. */
export interface RelaunchDeps {
  env: NodeJS.ProcessEnv;
  kind: InstallKind;
  appRoot: string;
  platform: NodeJS.Platform;
  probe: LabelProbe;
  spawn: (command: string, args: string[], options: SpawnOptions) => { unref(): void };
  log: Pick<Console, "log" | "error">;
  /** Index into KICK_DELAYS_SEC; 0 (the ordinary pause) unless a crash loop. */
  kickStep: number;
  /** The process the kick waits for: this one. */
  pid: number;
  /** How long it waits before ending that process: EXIT_WAIT_SEC. */
  waitSec: number;
  /** Where the kick says what it did: server.log in the data dir. */
  logFile: () => string;
  /** The launchctl the helper runs: `launchctl`, found on PATH. A test hands it a stand-in's absolute path. */
  launchctl: string;
}

/** Spawn the detached kickstart helper (survives our exit); a no-op off macOS
 *  and on unrecognised installs. */
export function scheduleRelaunch(deps: Partial<RelaunchDeps> = {}): RelaunchPrep {
  const env = deps.env ?? process.env;
  const appRoot = deps.appRoot ?? APP_ROOT;
  const platform = deps.platform ?? process.platform;
  const log = deps.log ?? console;
  const spawnChild = deps.spawn ?? spawn;
  const kind = deps.kind ?? detectInstallKind(env, appRoot, fs.existsSync);

  const prep = prepareRelaunch(kind, appRoot, platform, env, deps.probe, deps.kickStep ?? 0);
  if (prep.failure) {
    log.error(
      `[relaunch] cannot kick this server back up through launchd: ${prep.failure}. ` +
        "Nothing was scheduled; if launchd leaves it stopped, start it by hand.",
    );
  }
  if (!prep.plan) return prep;
  const pid = deps.pid ?? process.pid;
  const waitSec = deps.waitSec ?? EXIT_WAIT_SEC;
  // On the crash path too, so this may not throw: a data dir that cannot be
  // resolved costs the kick's own line in server.log, not the kick.
  let logFile = "";
  try {
    logFile = (deps.logFile ?? serverLogPath)();
  } catch (err) {
    log.error(`[relaunch] the kick cannot write to server.log (${scrub(errorMessage(err))}); it still runs, and says nothing after this process exits`);
  }
  log.log(`[relaunch] kickstarting launchd job ${prep.job} once this process (pid ${pid}) has exited; one still running after ${waitSec} s is ended with -k`);
  const child = spawnChild(prep.plan.command, prep.plan.args, {
    detached: true,
    stdio: "ignore",
    env: { ...env, ...prep.plan.env, STAGE_RELAUNCH_PID: String(pid), STAGE_RELAUNCH_WAIT_SEC: String(waitSec), STAGE_RELAUNCH_LOG: logFile, STAGE_RELAUNCH_LAUNCHCTL: deps.launchctl ?? "launchctl" },
  });
  child.unref();
  return prep;
}
