// boot-server.ts — the real server.ts, started on a data dir a test has seeded,
// asked for /api/state once it listens, then killed.
//
// A boot is only a boot in a fresh process: an in-process init() shares the
// stores' caches with whatever ran before it, so what it reads is not what is
// on disk.

import { spawn } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { tcpPort } from "./free-port.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export interface Booted {
  /** "listening" once /api/state answered, else how the process ended. */
  ended: number | "listening" | "timeout";
  /** The status /api/state answered with, or null when it was never asked. */
  stateStatus: number | null;
  /** Everything it printed, stdout and stderr together. */
  output: string;
}

/** Start server.ts on `dir` and stop it once /api/state has answered (or the
 *  process ended, or `timeoutMs` passed). */
export async function bootServer(dir: string, timeoutMs = 60_000): Promise<Booted> {
  // A free port is free when asked, not when the server binds it: under a full
  // suite another boot can take it in between. Only that is tried again; any
  // other way a start ends is the test's answer.
  for (let attempt = 1; ; attempt++) {
    const booted = await bootOnce(dir, timeoutMs);
    if (attempt === 3 || booted.ended === "listening" || !booted.output.includes("EADDRINUSE")) return booted;
  }
}

async function bootOnce(dir: string, timeoutMs: number): Promise<Booted> {
  const port = await tcpPort();
  const child = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "server.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      STAGE_UTILITY_DATA: dir,
      HOME: path.join(dir, "home"),
      STAGE_UTILITY_PORT: String(port),
      STAGE_UTILITY_FRIENDLY_PORT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let stateStatus: number | null = null;
  const ended = await new Promise<Booted["ended"]>((resolve) => {
    let asked = false;
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (asked || !output.includes(`[remote-server] listening on 0.0.0.0:${port}`)) return;
      asked = true;
      fetch(`http://127.0.0.1:${port}/api/state`).then(
        (r) => {
          stateStatus = r.status;
          clearTimeout(timer);
          resolve("listening");
        },
        () => {
          clearTimeout(timer);
          resolve("listening");
        },
      );
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
  });
  child.kill("SIGKILL");
  return { ended, stateStatus, output };
}

/** Every file directly in `dir` with its bytes, to compare before and after a
 *  boot. Directories are listed by name only. */
export function snapshotDir(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    out.set(name, statSync(p).isDirectory() ? "<dir>" : readFileSync(p).toString("base64"));
  }
  return out;
}
