// A key that cannot be used does not stop the server: it runs on with saved
// secrets unset, says why on one [encryption] line, and writes nothing under a
// new key while secrets.bin is there. This runs the real server.ts on an empty
// data dir with each bad key, until it is listening.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

const SECRETS = Buffer.from("ciphertext written under a key this server cannot use");

/** Boot server.ts on a fresh data dir holding a secrets.bin, set up further by
 *  `seed`. Resolves with how it ended (its exit code, or "listening", killed
 *  then), what it printed, and the dir. */
async function boot(seed: (dir: string) => void, env: Record<string, string> = {}) {
  const top = mkdtempSync(path.join(tmpdir(), "stage-encryption-boot-"));
  dirs.push(top);
  // A long path, as an install's data dir can be: the line's job is naming the file.
  const dir = path.join(top, "a-data-directory-with-a-long-name-".repeat(5));
  mkdirSync(dir);
  writeFileSync(path.join(dir, "secrets.bin"), SECRETS);
  seed(dir);
  const port = await tcpPort();
  const child = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "server.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      STAGE_UTILITY_DATA: dir,
      HOME: path.join(dir, "home"),
      STAGE_UTILITY_PORT: String(port),
      STAGE_UTILITY_KEY: "",
      STAGE_UTILITY_KEY_FILE: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const ended = await new Promise<number | "listening">((resolve) => {
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(`[remote-server] listening on 0.0.0.0:${port}`)) {
        child.kill("SIGKILL");
        resolve("listening");
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => resolve(code ?? -1));
  });
  return { ended, output, dir };
}

function ranOn(r: { ended: number | "listening"; output: string; dir: string }, why: RegExp, source = path.join(r.dir, "encryption.key")) {
  assert.equal(r.ended, "listening", `the server did not finish starting:\n${r.output.slice(-2000)}`);
  const said = r.output.split("\n").filter((l) => l.startsWith("[encryption]"));
  assert.equal(said.length, 1, said.join("\n") || r.output.slice(-2000));
  assert.match(said[0]!, /Saved secrets are unavailable/);
  assert.match(said[0]!, why);
  assert.ok(said[0]!.startsWith(`[encryption] ${source}: `), `the line does not name the key whole:\n${said[0]}`);
  assert.deepEqual(readFileSync(path.join(r.dir, "secrets.bin")), SECRETS, "secrets.bin changed");
  assert.deepEqual(readdirSync(r.dir).filter((f) => f.startsWith("secrets.bin.")), [], "secrets.bin was set aside");
}

describe("server.ts runs on with saved secrets unavailable when the key cannot be used", { timeout: 120_000 }, () => {
  test("a short key file beside a secrets.bin", async () => {
    const r = await boot((d) => writeFileSync(path.join(d, "encryption.key"), Buffer.alloc(10, 1)));
    ranOn(r, /encryption\.key: .*file is 10 bytes, not 32/);
    assert.equal(readFileSync(path.join(r.dir, "encryption.key")).length, 10, "the key was replaced");
  });

  test("a missing key beside a secrets.bin", async () => {
    const r = await boot(() => {});
    ranOn(r, /encryption\.key: .*file is missing/);
    assert.ok(!readdirSync(r.dir).includes("encryption.key"), "a new key was generated");
  });

  test("a $STAGE_UTILITY_KEY that is not 32 bytes", async () => {
    ranOn(await boot(() => {}, { STAGE_UTILITY_KEY: "AAAA" }), /STAGE_UTILITY_KEY: .*decodes to 3 bytes, not 32/, "$STAGE_UTILITY_KEY");
  });
});
