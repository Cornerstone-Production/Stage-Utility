// A stand-in for `launchctl`, for a test that runs the relaunch kick for real
// (relaunch.ts). The real one would kickstart, or with -k end, a launchd job on
// the machine running the tests, so the stand-in can never fall through to it:
//
// - The helper is handed the stand-in's absolute path (`launchctl`, passed as
//   scheduleRelaunch's deps.launchctl) and runs nothing else. A stand-in that is
//   gone is a failed command, not a search of PATH.
// - The PATH `env()` hands out is the stand-in's dir, then a refusing dir that is
//   never removed, then /usr/bin:/bin. Anything that does search PATH finds the
//   stand-in or, once it is gone, the refusal, which records the call and fails.
// - `dispose()` ends the processes the test adopted, waits for every helper it was
//   told of to exit, and only then removes the dir. Register it once, in t.after.
//
// Each call records when (ms since the epoch), whether the process the kick waits
// for was still running (STUB_WATCH_PID when the test sets it, so a kick that never
// learned the pid cannot pass; otherwise STAGE_RELAUNCH_PID from the kick's own
// environment), and the arguments. `print` answers `pid = STUB_JOB_PID` when the
// test sets it, as launchctl does for a running job.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { killIfStillOurs, type OwnedProcess } from "./own-process.js";

/** One call: when, whether the waited-for process was still running, and the arguments. */
export interface LaunchctlCall {
  at: number;
  alive: boolean;
  args: string;
}

/** The dir every stub's PATH falls back to before the system's: a launchctl that refuses. Never removed. */
export const REFUSING_DIR = path.join(os.tmpdir(), `stage-utility-launchctl-refuses-${process.getuid?.() ?? "u"}`);
const REFUSED_LOG = path.join(REFUSING_DIR, "refused-calls");

/** REFUSING_DIR, made: put it on PATH before the system's dirs wherever a script under test could run launchctl. */
export function refusingLaunchctl(): string {
  fs.mkdirSync(REFUSING_DIR, { recursive: true });
  fs.writeFileSync(path.join(REFUSING_DIR, "launchctl"), `#!/bin/sh\necho "$*" >> "${REFUSED_LOG}"\nexit 1\n`, { mode: 0o755 });
  return REFUSING_DIR;
}

/** Calls that reached the refusing launchctl, from any test, ever. */
export function refusedCalls(): string[] {
  return fs.existsSync(REFUSED_LOG) ? fs.readFileSync(REFUSED_LOG, "utf8").split("\n").filter(Boolean) : [];
}

/** A launchctl that records its calls into `log`: the stand-in, or a canary a test puts behind it. */
export function recordingLaunchctl(dir: string, log: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "launchctl");
  // node for a millisecond clock: date has none on macOS.
  fs.writeFileSync(
    file,
    `#!/bin/sh\n` +
      `if kill -0 "\${STUB_WATCH_PID:-$STAGE_RELAUNCH_PID}" 2>/dev/null; then alive=1; else alive=0; fi\n` +
      `printf '%s %s %s\\n' "$("${process.execPath}" -e 'process.stdout.write(String(Date.now()))')" "$alive" "$*" >> "${log}"\n` +
      `if [ "$1" = print ] && [ -n "$STUB_JOB_PID" ]; then printf '\\tpid = %s\\n' "$STUB_JOB_PID"; fi\n` +
      `exit 0\n`,
    { mode: 0o755 },
  );
  return file;
}

export function readCalls(log: string): LaunchctlCall[] {
  return fs.existsSync(log)
    ? fs
        .readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [at, alive, ...args] = l.split(" ");
          return { at: Number(at), alive: alive === "1", args: args.join(" ") };
        })
    : [];
}

export interface LaunchctlStub {
  /** The stand-in's absolute path: what the helper runs (deps.launchctl). */
  launchctl: string;
  /** `base` with PATH as above, checked to resolve to the stand-in; `watch` is the pid each call reports on. */
  env(base: NodeJS.ProcessEnv, watch?: number, opts?: { behind?: string; jobPid?: number }): NodeJS.ProcessEnv;
  /** A process dispose() ends first (the fake server). */
  adopt(owned: OwnedProcess): void;
  /** A helper dispose() waits for before it removes anything. */
  helper(pid: number | undefined): void;
  calls(): LaunchctlCall[];
  /** Resolves with the calls once there are `n`, or rejects after `ms`. */
  waitForCalls(n: number, ms: number): Promise<LaunchctlCall[]>;
  /** End the adopted processes, wait for the helpers, then remove the dir. */
  dispose(): Promise<void>;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function launchctlStub(dir: string): LaunchctlStub {
  refusingLaunchctl();
  const bin = path.join(dir, "stub-bin");
  const log = path.join(dir, "launchctl-calls");
  const stub = recordingLaunchctl(bin, log);
  const adopted: OwnedProcess[] = [];
  const helpers: number[] = [];
  const calls = () => readCalls(log);
  return {
    launchctl: stub,
    env(base, watch, opts = {}) {
      const env: NodeJS.ProcessEnv = {
        ...base,
        PATH: [bin, ...(opts.behind ? [opts.behind] : []), REFUSING_DIR, "/usr/bin", "/bin"].join(path.delimiter),
        ...(watch === undefined ? {} : { STUB_WATCH_PID: String(watch) }),
        ...(opts.jobPid === undefined ? {} : { STUB_JOB_PID: String(opts.jobPid) }),
      };
      const found = spawnSync("sh", ["-c", "command -v launchctl"], { env, encoding: "utf8" }).stdout.trim();
      if (found !== stub) throw new Error(`launchctl resolves to ${found || "nothing"}, not the stub: refusing to run a kick that could reach the real one`);
      return env;
    },
    adopt: (owned) => void adopted.push(owned),
    helper: (pid) => void (pid !== undefined && helpers.push(pid)),
    calls,
    async waitForCalls(n, ms) {
      const until = Date.now() + ms;
      while (calls().length < n) {
        if (Date.now() > until) throw new Error(`${calls().length} launchctl call(s) after ${ms} ms, wanted ${n}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return calls();
    },
    async dispose() {
      for (const owned of adopted) killIfStillOurs(owned);
      // A helper waits for its server, pauses, kicks and exits: well inside this.
      const until = Date.now() + 40_000;
      while (helpers.some(alive)) {
        // Still running: leave the stand-in where it is rather than remove it from under a helper.
        if (Date.now() > until) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
