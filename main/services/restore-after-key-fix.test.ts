// A restore refused because the encryption key cannot be read leaves nothing to
// undo: once the right key is back and the server restarted, the same backup
// restores with no other step. Runs the real server.ts twice on one data dir.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { bootServer } from "./fixtures/boot-server.js";

const DIR = mkdtempSync(path.join(tmpdir(), "stage-restore-after-key-fix-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

const RIGHT = crypto.randomBytes(32);
function encryptWith(key: Buffer, text: string): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** Start server.ts on DIR, run `whileUp` against it, and stop it. */
async function withServer(whileUp: (base: string) => Promise<void>): Promise<void> {
  const booted = await bootServer(DIR, 100_000, undefined, {
    env: { STAGE_UTILITY_KEY: "", STAGE_UTILITY_KEY_FILE: "" },
    whileUp: (port) => whileUp(`http://127.0.0.1:${port}`),
  });
  assert.equal(booted.ended, "listening", `the server did not start:\n${booted.output.slice(-2000)}`);
}

test("a restore refused for the key succeeds as it is once the key is fixed and the server restarted", { timeout: 120_000 }, async () => {
  writeFileSync(path.join(DIR, "secrets.bin"), encryptWith(RIGHT, JSON.stringify({ obs: { password: "stored" } })));
  writeFileSync(path.join(DIR, "encryption.key"), crypto.randomBytes(32), { mode: 0o600 }); // the wrong key

  let bundle: unknown;
  await withServer(async (base) => {
    bundle = await (await fetch(`${base}/api/config/export`)).json();
    const refused = await fetch(`${base}/api/config/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bundle) });
    assert.equal(refused.status, 503);
    assert.match(String(((await refused.json()) as { error?: string }).error), /^The restore was refused: the encryption key cannot be read \(encryption\.key\)/);
  });
  assert.deepEqual(readdirSync(DIR).filter((f) => /restore|resume|pending/i.test(f)), [], "the refusal left a marker behind");

  writeFileSync(path.join(DIR, "encryption.key"), RIGHT, { mode: 0o600 }); // the right key back
  await withServer(async (base) => {
    const restored = await fetch(`${base}/api/config/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bundle) });
    assert.equal(restored.status, 200, await restored.text());
  });
});
