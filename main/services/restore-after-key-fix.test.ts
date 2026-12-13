// A restore refused because the encryption key cannot be read leaves nothing to
// undo: once the right key is back and the server restarted, the same backup
// restores with no other step. Runs the real server.ts twice on one data dir.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { tcpPort } from "./fixtures/free-port.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIR = mkdtempSync(path.join(tmpdir(), "stage-restore-after-key-fix-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

const RIGHT = crypto.randomBytes(32);
function encryptWith(key: Buffer, text: string): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** Start server.ts on DIR, resolved once it listens. */
async function start(): Promise<{ base: string; child: ChildProcess }> {
  const port = await tcpPort();
  const child = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "server.ts")], {
    cwd: ROOT,
    env: { ...process.env, STAGE_UTILITY_DATA: DIR, HOME: path.join(DIR, "home"), STAGE_UTILITY_PORT: String(port), STAGE_UTILITY_KEY: "", STAGE_UTILITY_KEY_FILE: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(`[remote-server] listening on 0.0.0.0:${port}`)) resolve();
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.on("exit", (code) => reject(new Error(`server exited ${code}:\n${output.slice(-2000)}`)));
  });
  return { base: `http://127.0.0.1:${port}`, child };
}
const stop = (child: ChildProcess) => new Promise<void>((resolve) => {
  child.once("exit", () => resolve());
  child.kill("SIGKILL");
});

test("a restore refused for the key succeeds as it is once the key is fixed and the server restarted", { timeout: 120_000 }, async () => {
  writeFileSync(path.join(DIR, "secrets.bin"), encryptWith(RIGHT, JSON.stringify({ obs: { password: "stored" } })));
  writeFileSync(path.join(DIR, "encryption.key"), crypto.randomBytes(32), { mode: 0o600 }); // the wrong key

  let s = await start();
  let bundle: unknown;
  try {
    bundle = await (await fetch(`${s.base}/api/config/export`)).json();
    const refused = await fetch(`${s.base}/api/config/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bundle) });
    assert.equal(refused.status, 503);
    assert.match(String(((await refused.json()) as { error?: string }).error), /^The restore was refused: the encryption key cannot be read \(encryption\.key\)/);
  } finally {
    await stop(s.child);
  }
  assert.deepEqual(readdirSync(DIR).filter((f) => /restore|resume|pending/i.test(f)), [], "the refusal left a marker behind");

  writeFileSync(path.join(DIR, "encryption.key"), RIGHT, { mode: 0o600 }); // the right key back
  s = await start();
  try {
    const restored = await fetch(`${s.base}/api/config/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bundle) });
    assert.equal(restored.status, 200, await restored.text());
  } finally {
    await stop(s.child).catch(() => undefined);
  }
});
