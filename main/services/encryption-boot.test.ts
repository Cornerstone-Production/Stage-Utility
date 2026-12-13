// A key that cannot be used stops the server at boot. encryption.test.ts proves
// the key loader refuses; only server.ts turns that refusal into not starting, so
// this runs the real server.ts on an empty data dir and watches what it does:
// exit 1 with the [encryption] line, or carry on to listening, which is the bug.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { tcpPort } from "./fixtures/free-port.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Boot server.ts on a fresh data dir set up by `seed`. Resolves with how it
 *  ended: its exit code, or "listening" (killed) if it got that far. */
async function boot(seed: (dir: string) => void, env: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "stage-encryption-boot-"));
  dirs.push(dir);
  seed(dir);
  const child = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "server.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      STAGE_UTILITY_DATA: dir,
      HOME: path.join(dir, "home"),
      STAGE_UTILITY_PORT: String(await tcpPort()),
      STAGE_UTILITY_KEY: "",
      STAGE_UTILITY_KEY_FILE: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  return new Promise<{ ended: number | "listening"; output: string }>((resolve) => {
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (/listening on/.test(output)) {
        child.kill("SIGKILL");
        resolve({ ended: "listening", output });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => resolve({ ended: code ?? -1, output }));
  });
}

const refused = (r: { ended: number | "listening"; output: string }, file: RegExp) => {
  assert.equal(r.ended, 1, `the server did not refuse to start:\n${r.output.slice(-2000)}`);
  const line = r.output.split("\n").find((l) => l.startsWith("[encryption]") && file.test(l));
  assert.ok(line, `no [encryption] line saying why:\n${r.output.slice(-2000)}`);
};

describe("server.ts refuses to start on a key it cannot use", { timeout: 120_000 }, () => {
  test("a short key file", async () => {
    refused(await boot((d) => writeFileSync(path.join(d, "encryption.key"), Buffer.alloc(10, 1))), /encryption\.key is 10 bytes/);
  });

  test("a missing key beside a secrets.bin", async () => {
    refused(await boot((d) => writeFileSync(path.join(d, "secrets.bin"), "encrypted with a key that is gone")), /encryption\.key is missing/);
  });

  test("a $STAGE_UTILITY_KEY that is not 32 bytes", async () => {
    refused(await boot(() => {}, { STAGE_UTILITY_KEY: "dG9vIHNob3J0" }), /STAGE_UTILITY_KEY must decode to 32 bytes/);
  });
});
