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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HELD_PORT = path.join(path.dirname(fileURLToPath(import.meta.url)), "held-port.ts");

export interface Booted {
  /** "listening" once /api/state answered, else how the process ended. */
  ended: number | "listening" | "timeout";
  /** The status /api/state answered with, or null when it was never asked. */
  stateStatus: number | null;
  /** Everything it printed, stdout and stderr together. */
  output: string;
}

export interface BootOptions {
  /** Run against the listening server's port before the stop (an edit through
   *  the API); its throw is the boot's, after the stop. */
  whileUp?: (port: number) => Promise<void>;
  /** A module loaded before server.ts (`--import`), to put a fault into one
   *  part of the real start. */
  preload?: string;
  /** More environment for the server (a key it is to be started with). */
  env?: Record<string, string>;
}

const SETTLE_MS = 15_000;
const QUIET_MS = 1_000;

/** Start server.ts once on `dir` and stop it once /api/state has answered (or
 *  the process ended, or `timeoutMs` passed). With `settled`, it is stopped only
 *  once `settled(output)` is true as well, for up to SETTLE_MS more: a store
 *  read after the server listens says so after /api/state answers.
 *
 *  The port cannot be lost (held-port.ts), so a start that did not listen is
 *  the test's answer: it is never started again on the same dir, where a second
 *  start would read what the first one wrote. */
export async function bootServer(
  dir: string,
  timeoutMs = 60_000,
  settled?: (output: string) => boolean,
  { whileUp, preload, env }: BootOptions = {},
): Promise<Booted> {
  const child = spawn(process.execPath, ["--import", "tsx", "--import", HELD_PORT, ...(preload ? ["--import", preload] : []), path.join(ROOT, "server.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      STAGE_UTILITY_DATA: dir,
      HOME: path.join(dir, "home"),
      STAGE_UTILITY_FRIENDLY_PORT: "0",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Whatever it printed before the kill is read to the end, so a line written
  // just before it is not lost. Listened for from the start: a process that
  // ended on its own may have closed before the kill.
  const closed = new Promise((r) => child.once("close", r));
  let output = "";
  let port = 0;
  let stateStatus: number | null = null;
  const ended = await new Promise<Booted["ended"]>((resolve) => {
    let asked = false;
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      port ||= heldPortIn(output);
      if (asked || !port || !output.includes(`[remote-server] listening on 0.0.0.0:${port} `)) return;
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
  if (ended === "listening" && settled) {
    // True twice, QUIET_MS apart: a store that moved its file aside between
    // two checks says so a moment later, and a kill in that moment loses it.
    const until = Date.now() + SETTLE_MS;
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    while (Date.now() < until) {
      if (settled(output)) {
        await pause(QUIET_MS);
        if (settled(output)) break;
      } else await pause(50);
    }
  }
  let failed: { err: unknown } | null = null;
  if (ended === "listening" && whileUp) await whileUp(port).catch((err: unknown) => (failed = { err }));
  child.kill("SIGKILL");
  await closed;
  if (failed) throw (failed as { err: unknown }).err;
  return { ended, stateStatus, output };
}

/** The port held-port.ts named in `output`, or 0 before its whole line is in:
 *  a chunk can end mid-number. */
export function heldPortIn(output: string): number {
  return Number(/^\[held-port\] (\d+)\n/m.exec(output)?.[1] ?? 0);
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
