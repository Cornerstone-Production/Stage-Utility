// main/services/video/supervisor.ts — running MediaMTX as a child of this
// process, and never giving up on it.
//
// One RelaySupervisor per server. start() spawns the relay binary, reads its
// stdout and stderr line by line, and — on any exit that is not a stop() —
// schedules another spawn with backoff from 1 s to 60 s. There is no ceiling
// on retries: a misconfigured relay stays in `failing`, forever retried,
// rather than ever going quiet. Turning `status()` into the page's relay
// state lives in video-service.ts; reconciling paths once the relay's own
// API answers lives in mediamtx-relay.ts and reconcile-plan.ts, called by
// the service once the relay does.

import { execFile, spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as readline from "node:readline";
import type { Readable } from "node:stream";
import { promisify } from "node:util";

import { errorMessage, isNotFound } from "../errors.js";
import { OutageLog } from "../repeat-log.js";
import { scrubCause } from "../scrub.js";
import { armTimeout, backoffMs, cleared } from "../timers.js";
import { relayDir } from "./acquire.js";
import { RelayLogWatcher } from "./relay-log.js";

const execFileAsync = promisify(execFile);

/** 1 s, doubling on every consecutive failure, capped at 60 s. There is no
 *  attempt past which this returns something larger — the cap IS the "never
 *  gives up" behavior; a spawn always follows, just no sooner than a minute
 *  apart. */
export function restartDelayMs(attempt: number): number {
  return backoffMs(attempt + 1, 1000, 60_000);
}

/** How long a child must run, uninterrupted, before it counts as healthy
 *  again: the attempt count resets to 0 and, if this closes out a failing
 *  run, a recovery is logged. */
const HEALTHY_AFTER_MS = 60_000;

/** How long stop() waits for a graceful SIGTERM before escalating to
 *  SIGKILL. */
const STOP_KILL_AFTER_MS = 5_000;

const PID_FILE_NAME = "relay.pid";

type PidfileOp = "read" | "write" | "remove";
const PIDFILE_DONE: Record<PidfileOp, string> = { read: "read", write: "written", remove: "removed" };

/** How long a leftover relay has to exit after SIGTERM before SIGKILL, and
 *  how often it is looked for meanwhile. */
const LEFTOVER_EXIT_WAIT_MS = 5_000;
const LEFTOVER_POLL_MS = 100;

/** What a check for a relay left over from the last run found. */
export type LeftoverResult =
  | { kind: "none" }
  | { kind: "stopped"; pid: number }
  | { kind: "would-not-stop"; pid: number; error: string };

export type SupervisorStatus =
  | { state: "off" }
  | { state: "starting" }
  | { state: "running"; since: number }
  /** `neverStarted`: true only for a genuine spawn failure (node's own
   *  spawn() never created a process at all — ENOENT, EACCES) — the ONE
   *  case nothing could have received a source, so its feeds read
   *  "standby"; false for a real child that ran and exited, which
   *  video-service.ts's own kind mapping reads as "offline" instead. */
  | { state: "failing"; reason: string; retryAt: number; neverStarted: boolean };

/**
 * The slice of `child_process.spawn`'s return value the supervisor actually
 * uses. Deliberately narrow, rather than the real `ChildProcessByStdio`
 * type: a test's fake child only has to implement these four members plus
 * EventEmitter, not the dozens of fields a real ChildProcess carries. A real
 * spawned child satisfies this structurally with no cast.
 */
export interface SupervisedChild extends EventEmitter {
  readonly pid?: number;
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type SpawnImpl = (binary: string, args: string[]) => SupervisedChild;

/**
 * A running pid's command line, or null if it is not running. Rejects when it
 * cannot tell. The real implementation shells out; every test injects a fake
 * so the suite never depends on, or signals, a real host process.
 */
export type PsLookup = (pid: number) => Promise<string | null>;

/** Whether a failed `ps -p` means "no such process": exit 1 with nothing on
 *  either stream. Anything else (no `ps`, a busybox one refusing the options,
 *  a killed one) says nothing about the pid. */
export function psSaysNotRunning(err: unknown): boolean {
  const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
  return e?.code === 1 && !String(e.stdout ?? "").trim() && !String(e.stderr ?? "").trim();
}

async function realPsLookup(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "command="]);
    const text = stdout.trim();
    return text.length > 0 ? text : null;
  } catch (err) {
    if (psSaysNotRunning(err)) return null;
    throw err;
  }
}

function realSpawn(binary: string, args: string[]): SupervisedChild {
  return nodeSpawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Whether a `process.kill()` failure is the expected "already gone" case
 * (ESRCH — quiet; SIGTERM was going to reach that outcome anyway) rather
 * than something an operator needs to know about (EPERM, most commonly —
 * the leftover is still there and still holding the relay's ports).
 *
 * Split out from the default killPid below so the decision itself — the
 * part with a bug to have — is unit-testable on a synthetic error, without
 * ever calling the real `process.kill()`: there is no host pid safe to
 * signal on purpose to prove the non-ESRCH branch (pid 1 exists on every
 * host, but is not safe to touch even to have it refuse — a container's own
 * init can be pid 1 and does not universally refuse a signal the way a
 * bare host's does).
 */
export function isExpectedKillFailure(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ESRCH";
}

export interface RelaySupervisorOptions {
  spawnImpl?: SpawnImpl;
  psImpl?: PsLookup;
  /** Test seam for the leftover-pid kill. Default is process.kill, swallowing ESRCH and rethrowing the rest. */
  killPid?: (pid: number, signal: NodeJS.Signals) => void;
  /** The caller runs stopLeftoverRelay() itself just before every start()
   *  (relay-lifecycle.ts does), so start() does not check again and say what
   *  it found a second time. */
  leftoverCheckedByCaller?: boolean;
}

/** Live supervisors, for the ONE module-level exit listener; a per-instance process.once leaked every supervisor. */
const liveSupervisors = new Set<RelaySupervisor>();
let exitHandlerRegistered = false;

function ensureExitHandlerRegistered(): void {
  if (exitHandlerRegistered) return;
  exitHandlerRegistered = true;
  process.once("exit", () => {
    for (const supervisor of liveSupervisors) supervisor.killChildOnProcessExit();
  });
}

/**
 * Runs MediaMTX as a child of this process and restarts it forever, with
 * backoff from 1 s to 60 s. It never gives up — `status()` says it is
 * failing and why, and the caller decides what an operator sees.
 */
export class RelaySupervisor extends EventEmitter {
  private readonly spawnImpl: SpawnImpl;
  private readonly psImpl: PsLookup;
  private readonly killPid: (pid: number, signal: NodeJS.Signals) => void;
  private readonly leftoverCheckedByCaller: boolean;
  private readonly watcher = new RelayLogWatcher();
  // ok() runs once per run, 61 s after the failure that opened it, so settleMs must be <= 60 s;
  // much smaller would let a rapid crash loop read its next spawn as a recovery.
  private readonly outage = new OutageLog(HEALTHY_AFTER_MS);
  /** Leftover check and relay.pid operations: not timer-driven, so a success ends the run at once; one key per operation. */
  private readonly bookkeepingOutage = new OutageLog(0);

  private binary = "";
  private configPath = "";
  /** Rewrites the config before every respawn — see start(). */
  private beforeRespawn: (() => Promise<void>) | null = null;
  /** Bumped by start() and stop() so a respawn whose rewrite was in flight never spawns for a finished run. */
  private run = 0;
  private child: SupervisedChild | null = null;
  private attempt = 0;
  private stopping = false;
  private current: SupervisorStatus = { state: "off" };
  private restartTimer: NodeJS.Timeout | null = null;
  private healthyTimer: NodeJS.Timeout | null = null;
  private killTimer: NodeJS.Timeout | null = null;
  private stopWaiters: Array<() => void> = [];

  constructor(opts: RelaySupervisorOptions = {}) {
    super();
    this.spawnImpl = opts.spawnImpl ?? realSpawn;
    this.psImpl = opts.psImpl ?? realPsLookup;
    this.leftoverCheckedByCaller = opts.leftoverCheckedByCaller ?? false;
    this.killPid =
      opts.killPid ??
      ((pid, signal) => {
        try {
          process.kill(pid, signal);
        } catch (err) {
          if (isExpectedKillFailure(err)) return;
          // stopLeftover() below is the only caller, and decides what to
          // tell the operator.
          throw err;
        }
      });
    // Kill the current child once when the server exits (best effort); the listener is shared, see liveSupervisors.
    ensureExitHandlerRegistered();
  }

  /** Called only from the shared module-level "exit" listener above. */
  killChildOnProcessExit(): void {
    this.child?.kill();
  }

  status(): SupervisorStatus {
    return this.current;
  }

  /** Sets `this.current`, then emits, so a listener reading status() sees the new value. */
  private setStatus(status: SupervisorStatus): void {
    this.current = status;
    this.emit("status", status);
  }

  /** The relay's version from its startup log line; null until printed. Survives a restart. */
  version(): string | null {
    return this.watcher.version();
  }

  /** A no-op unless the relay is off: a second start() would re-run stopLeftover(), find the current child's pid in
   *  relay.pid and SIGTERM its own healthy child. The check and the "starting" state both precede the first await, so
   *  back-to-back calls cannot both pass. A throw resets to "off" and is rethrown, so the guard never wedges. */
  async start(binary: string, configPath: string, beforeRespawn?: () => Promise<void>): Promise<void> {
    if (this.current.state !== "off") return;
    this.binary = binary;
    this.configPath = configPath;
    this.beforeRespawn = beforeRespawn ?? null;
    const run = ++this.run;
    this.stopping = false;
    this.attempt = 0;
    this.setStatus({ state: "starting" });
    try {
      const leftover = this.leftoverCheckedByCaller ? null : await this.stopLeftover(binary);
      if (leftover?.kind === "would-not-stop") {
        const result = this.bookkeepingOutage.fail("relay-leftover-kill", leftover.error, Date.now());
        if (result.log) {
          console.warn(
            `[video] a relay left over from the last run (pid ${leftover.pid}) would not stop: ` +
              `${leftover.error}${result.note} — it may still be holding the relay's ports`,
          );
        }
      } else if (leftover) {
        const result = this.bookkeepingOutage.ok("relay-leftover-kill", Date.now());
        if (result.log) console.log(`[video] the relay left over from the last run is gone${result.note}`);
      }
      // A stop() that raced ahead of stopLeftover()'s await already set state
      // "off", and a start() after it began a run of its own: this one is over.
      if (run !== this.run) return;
      this.spawnChild();
    } catch (err) {
      this.setStatus({ state: "off" });
      throw err;
    }
  }

  /** SIGTERM, then SIGKILL after STOP_KILL_AFTER_MS if the child has not
   *  exited, and no restart is scheduled either way — for a relay that was
   *  mid-backoff wait with no live child, this resolves immediately. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.run++;
    this.restartTimer = cleared(this.restartTimer);
    if (!this.child) {
      this.setStatus({ state: "off" });
      return;
    }
    const child = this.child;
    const done = new Promise<void>((resolve) => this.stopWaiters.push(resolve));
    child.kill("SIGTERM");
    // A second stop() before the exit replaces the first one's timer, which
    // onExit() could then never clear.
    this.killTimer = cleared(this.killTimer);
    this.killTimer = setTimeout(() => {
      child.kill("SIGKILL");
    }, STOP_KILL_AFTER_MS);
    await done;
  }

  /**
   * If `relay.pid` names a still-live process running `binary`, stop it: the
   * previous run of this server never cleaned up after itself (the server
   * killed with SIGKILL, a crash, a power loss), and its relay still holds
   * every relay port. SIGTERM, then SIGKILL if it is still there after
   * LEFTOVER_EXIT_WAIT_MS; resolves once it has gone, so a port check made
   * after this sees the ports free. Public so relay-lifecycle.ts can run it
   * before its own port check; start() runs it too unless leftoverCheckedByCaller.
   * The caller decides what to tell an operator about one that would not
   * stop. Skipped on Windows, which has no `ps`.
   */
  async stopLeftover(binary: string): Promise<LeftoverResult> {
    if (process.platform === "win32") return { kind: "none" };
    let text: string;
    try {
      text = await fsp.readFile(path.join(relayDir(), PID_FILE_NAME), "utf8");
    } catch (err) {
      if (isNotFound(err)) {
        this.pidfileWorks("read"); // No pid file — nothing left over.
        return { kind: "none" };
      }
      this.reportPidfileTrouble("read", err);
      return { kind: "none" };
    }
    this.pidfileWorks("read");
    const pid = Number(text.trim());
    if (!Number.isInteger(pid) || pid <= 0) return { kind: "none" };
    const running = async () => (await this.psImpl(pid))?.includes(binary) === true;
    // A lookup that fails is unknown, not "not running". It does not hold the
    // start: a leftover still holding the ports fails the port check, which
    // retries on its backoff, and every start looks again.
    let found: boolean;
    try {
      found = await running();
    } catch (err) {
      const result = this.bookkeepingOutage.fail("relay-leftover-check", errorMessage(err), Date.now());
      if (result.log) {
        console.warn(
          `[video] could not tell whether a relay left over from the last run (pid ${pid}) is still running: ` +
            `${scrubCause(errorMessage(err))}; trying again at the next start${result.note}`,
        );
      }
      return { kind: "none" };
    }
    const checked = this.bookkeepingOutage.ok("relay-leftover-check", Date.now());
    if (checked.log) console.log(`[video] the check for a relay left over from the last run is working again${checked.note}`);
    if (!found) return { kind: "none" };
    // After a signal, a lookup that fails is read as still running: waited
    // out, then escalated, never reported as stopped.
    const stillRunning = () => running().catch(() => true);
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      try {
        this.killPid(pid, signal);
      } catch (err) {
        return { kind: "would-not-stop", pid, error: errorMessage(err) };
      }
      for (let waited = 0; waited < LEFTOVER_EXIT_WAIT_MS; waited += LEFTOVER_POLL_MS) {
        if (!(await stillRunning())) {
          console.log(`[video] stopped a relay left over from the last run (pid ${pid})`);
          return { kind: "stopped", pid };
        }
        await new Promise((resolve) => setTimeout(resolve, LEFTOVER_POLL_MS));
      }
    }
    return { kind: "would-not-stop", pid, error: "still running after SIGTERM and SIGKILL" };
  }

  /** `relay.pid` itself could not be written, read or removed — every case
   *  has some real cause (disk full, permissions) and none is expected, so
   *  every one is worth a line: once per outage of that operation, and once
   *  more when it works again (pidfileWorks). */
  private reportPidfileTrouble(op: PidfileOp, err: unknown): void {
    const result = this.bookkeepingOutage.fail(`relay-pidfile-${op}`, errorMessage(err), Date.now());
    if (result.log) console.warn(`[video] could not ${op} relay.pid: ${scrubCause(errorMessage(err))}${result.note}`);
  }

  private pidfileWorks(op: PidfileOp): void {
    const result = this.bookkeepingOutage.ok(`relay-pidfile-${op}`, Date.now());
    if (result.log) console.log(`[video] relay.pid can be ${PIDFILE_DONE[op]} again${result.note}`);
  }

  private writePidFile(pid: number | undefined): void {
    if (pid === undefined) return;
    try {
      fs.mkdirSync(relayDir(), { recursive: true });
      fs.writeFileSync(path.join(relayDir(), PID_FILE_NAME), String(pid), "utf8");
    } catch (err) {
      // Bookkeeping for the NEXT run's leftover check; reported, not returned (nobody waits on it).
      this.reportPidfileTrouble("write", err);
      return;
    }
    this.pidfileWorks("write");
  }

  private deletePidFile(): void {
    try {
      fs.unlinkSync(path.join(relayDir(), PID_FILE_NAME));
    } catch (err) {
      // ENOENT: already gone, nothing stale left. Anything else leaves a stale pid file that misfires stopLeftover().
      if (!isNotFound(err)) {
        this.reportPidfileTrouble("remove", err);
        return;
      }
    }
    this.pidfileWorks("remove");
  }

  private spawnChild(): void {
    this.watcher.newProcess();
    const child = this.spawnImpl(this.binary, [this.configPath]);
    this.child = child;
    liveSupervisors.add(this);
    this.writePidFile(child.pid);
    this.setStatus({ state: "running", since: Date.now() });
    this.emit("spawned");
    this.attachReader(child.stdout);
    this.attachReader(child.stderr);
    // 'error' with pid undefined = spawn() never created a process (bad path, not executable); it never reaches 'exit'.
    // `on`, not `once`: a kill can fail more than once, and an 'error' with no listener throws and takes the server down.
    child.on("error", (err: Error) => {
      if (this.child !== child) return;
      // A failed kill() (EPERM) also fires 'error' on a running child; only pid === undefined is a spawn failure.
      if (child.pid === undefined) {
        this.onExit(null, `could not start: ${errorMessage(err)}`);
        return;
      }
      console.warn(`[video] the relay's own process reported an error: ${scrubCause(errorMessage(err))}`);
    });
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      // Stale exit: this.child has moved on, and that newer child's timers, pid file and status are not this one's to touch.
      if (this.child !== child) return;
      this.onExit(code, undefined, signal ?? null);
    });
    this.armHealthyTimer();
  }

  private attachReader(stream: Readable): void {
    const rl = readline.createInterface({ input: stream });
    rl.on("line", (text: string) => {
      this.watcher.line(text);
      this.emit("line", text);
    });
  }

  private armHealthyTimer(): void {
    this.healthyTimer = setTimeout(() => {
      this.attempt = 0;
      const result = this.outage.ok("relay", Date.now());
      if (result.log) console.log(`[video] relay recovered${result.note}`);
    }, HEALTHY_AFTER_MS);
  }

  /**
   * `setStatus()` assigns `this.current` before it emits "status", so any
   * listener reading `status()` from inside its own handler always sees the
   * value it was just told about, never the one it is replacing. "exit" is
   * emitted after "status" for the same reason, one step further out: a
   * listener reacting to "exit" (kept for existing callers) can trust
   * `status()` already reflects where this process landed, not whatever it
   * was on its way out.
   */
  private onExit(code: number | null, spawnError?: string, signal: NodeJS.Signals | null = null): void {
    this.healthyTimer = cleared(this.healthyTimer);
    this.killTimer = cleared(this.killTimer);
    this.child = null;
    liveSupervisors.delete(this);
    this.deletePidFile();
    const lastError = spawnError ?? this.watcher.lastError();

    if (this.stopping) {
      this.setStatus({ state: "off" });
      this.emit("exit", code, lastError);
      const waiters = this.stopWaiters;
      this.stopWaiters = [];
      for (const resolve of waiters) resolve();
      return;
    }

    // "killed by SIGKILL" or "exited with code 1": a signal kill has no
    // code, and "code null" said nothing.
    const how = signal ? `killed by ${signal}` : `exited with code ${code}`;
    const reason = lastError ?? how;
    const delay = restartDelayMs(this.attempt);
    this.attempt += 1;
    this.setStatus({ state: "failing", reason, retryAt: Date.now() + delay, neverStarted: spawnError !== undefined });
    this.emit("exit", code, lastError);

    const result = this.outage.fail("relay", reason, Date.now());
    if (result.log) {
      const what = spawnError ? spawnError : lastError ? `${how}: ${lastError}` : how;
      console.warn(`[video] relay ${what}; restarting in ${delay / 1000} s${result.note}`);
    }
    this.restartTimer = armTimeout(() => void this.respawn(), delay);
  }

  /**
   * The next attempt after an exit. The config is rewritten first when
   * start() was handed a way to: the file on disk is whatever the last start
   * wrote, and a push feed's password rotated since then lives only in the
   * relay's memory, which the exit just lost. A rewrite that fails is a
   * failed attempt like a spawn that fails: failing with why, and retried.
   */
  private async respawn(): Promise<void> {
    this.restartTimer = null;
    const rewrite = this.beforeRespawn;
    if (!rewrite) {
      this.spawnOrFail();
      return;
    }
    const run = this.run;
    try {
      await rewrite();
    } catch (err) {
      if (run === this.run) this.onExit(null, `could not rewrite its config: ${errorMessage(err)}`);
      return;
    }
    if (run === this.run) this.spawnOrFail();
  }

  /** spawnChild() for a respawn, which no caller awaits: a spawn() that throws
   *  (ENOMEM, ENOEXEC) is a failed attempt like any other, backed off and
   *  retried. Left to escape, it would be an unhandled rejection that ends
   *  the retry loop with the status stuck on "failing" and no timer behind it. */
  private spawnOrFail(): void {
    try {
      this.spawnChild();
    } catch (err) {
      this.onExit(null, `could not start: ${errorMessage(err)}`);
    }
  }
}

/** The leftover check relay-lifecycle.ts runs before every start, on one
 *  supervisor for the life of the process: its once-per-outage lines are kept
 *  on the instance, and a new one per attempt said them again every retry. */
let leftoverChecker: RelaySupervisor | null = null;
export function stopLeftoverRelay(binary: string): Promise<LeftoverResult> {
  leftoverChecker ??= new RelaySupervisor();
  return leftoverChecker.stopLeftover(binary);
}
