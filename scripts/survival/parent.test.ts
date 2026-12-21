// parent.test.ts — the survival check's stand-in server spawns as the updater does,
// and says so truthfully.
//
// The survival workflow runs parent.ts under a real service manager and judges the
// updater's child by it, so parent.ts must spawn with updater.ts's options (the
// updater's side is held in main/services/updater-stall.test.ts) and must report a
// spawn that failed as failed: Node reports one as an 'error' event after spawn()
// has returned, which a try/catch around spawn() never sees.

import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as path from "node:path";
import { describe, it } from "node:test";
import { UPDATE_SCRIPT_SPAWN } from "../../main/services/update/spawn-options.ts";
import { spawnWorker } from "./parent.ts";

/** Lines noted so far, once `want` matches one or after a second. */
async function noted(lines: string[], want: RegExp): Promise<string[]> {
  for (let i = 0; i < 100 && !lines.some((l) => want.test(l)); i++) await new Promise((r) => setTimeout(r, 10));
  return lines;
}

describe("the survival check's stand-in server", () => {
  it("spawns its worker with the options the updater spawns its script with", () => {
    let opts: unknown;
    const capture = ((_cmd: string, _args: string[], o: unknown) => {
      opts = o;
      return Object.assign(new EventEmitter(), { unref() {} });
    }) as unknown as typeof spawn;
    spawnWorker(() => {}, process.execPath, capture);
    assert.deepEqual(opts, { ...UPDATE_SCRIPT_SPAWN, env: process.env });
  });

  it("reports a spawn that fails after spawn() returns as failed, never as spawned", async () => {
    const lines: string[] = [];
    spawnWorker((l) => lines.push(l), path.join(path.sep, "no", "such", "node"));
    await noted(lines, /^PARENT-SPAWN-FAILED /);
    assert.deepEqual(
      lines.map((l) => l.split(" ")[0]),
      ["PARENT-SPAWN-FAILED"],
      JSON.stringify(lines),
    );
    assert.match(lines[0]!, /ENOENT/);
  });

  it("reports a worker that started as spawned, with its pid", async () => {
    const lines: string[] = [];
    // A command that exits at once: the 'spawn' event is what is under test, not the worker.
    spawnWorker((l) => lines.push(l), process.platform === "win32" ? "cmd.exe" : "true");
    await noted(lines, /^PARENT-SPAWNED /);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0]!, /^PARENT-SPAWNED child=\d+$/);
  });
});
