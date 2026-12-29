// A process a test started, remembered by more than its pid.
//
// Cleanup that kills by pid number alone can hit a stranger: once a stand-in has
// exited, the kernel may hand its number to another process, and a SIGKILL at
// teardown then ends whatever owns it now (another session's test run, an
// editor, a server). So a test records the process's start time and command
// line when it starts it, and the kill goes ahead only while that pid still
// names the same process.
//
// A pid that is not a real one is worse: process.kill(0) signals the caller's
// own process group, and process.kill(-0) is the same call, so a pid read as 0
// (an empty pid file) took down the whole test runner. Every pid here is
// checked before anything is signalled or remembered.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";

import { untilValue } from "./within.js";

export interface OwnedProcess {
  pid: number;
  /** Signal the process group whose leader is `pid`, not the process alone. */
  group: boolean;
  /** `ps`'s start time and command line when the test took it; null if it was already gone. */
  identity: string | null;
}

/** Start time and command line of `pid`, or null when no such process runs. */
function identityOf(pid: number): string | null {
  try {
    // In the C locale: macOS prints the start time in the user's language, at that language's length.
    const env = { ...process.env, LC_ALL: "C" };
    const out = execFileSync("ps", ["-o", "lstart=,command=", "-p", String(pid)], { encoding: "utf8", env }).trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

/**
 * `pid`, or a throw when it cannot name a process a test started: 0 and
 * negatives signal process groups (0 is the caller's own), 1 is init, and NaN is
 * what Number() makes of an unreadable pid. Wrap any pid a test signals itself,
 * `process.kill(-pidOrThrow(pid), ...)`, so a bad read fails the test rather
 * than reaching the runner.
 */
export function pidOrThrow(pid: number): number {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`not a pid a test may signal: ${String(pid)}`);
  return pid;
}

/** Remember `pid` as this test's own, as it is now. Throws on a pid that is not one (see pidOrThrow). */
export function ownProcess(pid: number, opts: { group?: boolean } = {}): OwnedProcess {
  return { pid: pidOrThrow(pid), group: opts.group ?? false, identity: identityOf(pid) };
}

/**
 * The pid a stand-in wrote to `file`, once the whole number is there.
 *
 * `echo $$ > file` creates the file before it writes, so a read as soon as the
 * file exists can find it empty, and Number("") is 0. This waits for a
 * newline-terminated number (echo's, so a write cut short is not read either)
 * and checks it with pidOrThrow.
 */
export async function readPidFile(file: string, ms = 15_000): Promise<number> {
  const text = await untilValue(
    () => {
      const t = fs.readFileSync(file, "utf8");
      return /^\d+\n$/.test(t) && t;
    },
    () => `a whole pid in ${file}`,
    ms,
  );
  return pidOrThrow(Number(text));
}

/** Signal the process only if its pid still names the process the test took. Returns whether it did. */
export function killIfStillOurs(owned: OwnedProcess, signal: NodeJS.Signals = "SIGKILL"): boolean {
  if (owned.identity === null || identityOf(owned.pid) !== owned.identity) return false;
  try {
    process.kill(owned.group ? -owned.pid : owned.pid, signal);
    return true;
  } catch {
    return false;
  }
}
