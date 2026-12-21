// parent.ts — stands in for the running server.
//
// Spawns the worker with the options updater.ts spawns its update script with
// (UPDATE_SCRIPT_SPAWN, imported, so a change there is what this measures), and
// unrefs it. Then stays alive, as the server does, so the service manager has a
// live main process to tear down.

import { spawn } from "node:child_process";
import fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { UPDATE_SCRIPT_SPAWN } from "../../main/services/update/spawn-options.ts";
import { isMain } from "../is-main.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Start the worker and say how that went on `note`: PARENT-SPAWNED once it is
 * running, PARENT-SPAWN-FAILED if it could not start. Node reports a spawn that
 * fails (ENOENT, EAGAIN) as an 'error' event after spawn() has returned, so the
 * outcome is read from the events, never from spawn() not throwing.
 */
export function spawnWorker(note: (line: string) => void, command: string = process.execPath, spawnFn: typeof spawn = spawn): void {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawnFn(command, [path.join(here, "child.ts")], { ...UPDATE_SCRIPT_SPAWN, env: process.env });
  } catch (err) {
    note(`PARENT-SPAWN-FAILED ${(err as Error).message}`);
    return;
  }
  child.once("error", (err) => note(`PARENT-SPAWN-FAILED ${err.message}`));
  child.once("spawn", () => note(`PARENT-SPAWNED child=${child.pid}`));
  child.unref();
}

if (isMain(import.meta.url, process.argv[1])) {
  const out = process.env.SURVIVAL_LOG;
  // The parent records itself too. Without this an empty log is ambiguous - it
  // could mean the child was killed, or that the parent never got as far as
  // spawning it, and those need completely different fixes. A run that fails
  // should say which.
  const note = (line: string) => {
    if (!out) return;
    try {
      fs.appendFileSync(out, `${line}\n`);
    } catch (err) {
      // Nowhere to report to but stderr, which the service manager captures.
      console.error(`parent could not write to SURVIVAL_LOG=${out}: ${(err as Error).message}`);
    }
  };
  note(`PARENT-START pid=${process.pid} uid=${process.getuid?.() ?? "?"} node=${process.execPath}`);
  spawnWorker(note);
  setInterval(() => {}, 1000);
}
