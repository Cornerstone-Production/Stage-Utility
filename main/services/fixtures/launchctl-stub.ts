// A stand-in for `launchctl`, first on PATH, for a test that runs the relaunch
// kick for real (relaunch.ts): it records each call and whether the process the
// kick waits for was still running at that moment (STUB_WATCH_PID when the test
// sets it, so a kick that never learned the pid cannot pass; otherwise
// STAGE_RELAUNCH_PID, from the kick's own environment), and succeeds. The real
// one would kickstart, or with -k end, a launchd job on the machine running the
// tests, so `env()` refuses to hand out a PATH on which `launchctl` is anything
// else.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** One call: when (ms since the epoch), whether the waited-for process was still running, and the arguments. */
export interface LaunchctlCall {
  at: number;
  alive: boolean;
  args: string;
}

export interface LaunchctlStub {
  /** `base` with the stub first on PATH, checked to resolve there; `watch` is the pid each call reports on. */
  env(base: NodeJS.ProcessEnv, watch?: number): NodeJS.ProcessEnv;
  calls(): LaunchctlCall[];
  /** Resolves with the calls once there are `n`, or rejects after `ms`. */
  waitForCalls(n: number, ms: number): Promise<LaunchctlCall[]>;
}

export function launchctlStub(dir: string): LaunchctlStub {
  const bin = path.join(dir, "stub-bin");
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(dir, "launchctl-calls");
  const stub = path.join(bin, "launchctl");
  // node for a millisecond clock: date has none on macOS.
  fs.writeFileSync(
    stub,
    `#!/bin/sh\n` +
      `if kill -0 "\${STUB_WATCH_PID:-$STAGE_RELAUNCH_PID}" 2>/dev/null; then alive=1; else alive=0; fi\n` +
      `printf '%s %s %s\\n' "$("${process.execPath}" -e 'process.stdout.write(String(Date.now()))')" "$alive" "$*" >> "${log}"\n` +
      `exit 0\n`,
    { mode: 0o755 },
  );
  const calls = (): LaunchctlCall[] =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => {
            const [at, alive, ...args] = l.split(" ");
            return { at: Number(at), alive: alive === "1", args: args.join(" ") };
          })
      : [];
  return {
    env(base, watch) {
      const env = { ...base, PATH: `${bin}${path.delimiter}${base.PATH ?? ""}`, ...(watch === undefined ? {} : { STUB_WATCH_PID: String(watch) }) };
      const found = spawnSync("sh", ["-c", "command -v launchctl"], { env, encoding: "utf8" }).stdout.trim();
      if (found !== stub) throw new Error(`launchctl resolves to ${found || "nothing"}, not the stub: refusing to run a kick that could reach the real one`);
      return env;
    },
    calls,
    async waitForCalls(n, ms) {
      const until = Date.now() + ms;
      while (calls().length < n) {
        if (Date.now() > until) throw new Error(`${calls().length} launchctl call(s) after ${ms} ms, wanted ${n}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return calls();
    },
  };
}
