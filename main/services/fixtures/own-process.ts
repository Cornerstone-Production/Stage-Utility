// A process a test started, remembered by more than its pid.
//
// Cleanup that kills by pid number alone can hit a stranger: once a stand-in has
// exited, the kernel may hand its number to another process, and a SIGKILL at
// teardown then ends whatever owns it now (another session's test run, an
// editor, a server). So a test records the process's start time and command
// line when it starts it, and the kill goes ahead only while that pid still
// names the same process.

import { execFileSync } from "node:child_process";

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
    const out = execFileSync("ps", ["-o", "lstart=,command=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

/** Remember `pid` as this test's own, as it is now. */
export function ownProcess(pid: number, opts: { group?: boolean } = {}): OwnedProcess {
  return { pid, group: opts.group ?? false, identity: identityOf(pid) };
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
