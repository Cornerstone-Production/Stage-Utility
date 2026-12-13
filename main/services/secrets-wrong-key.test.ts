// A key that is 32 bytes but not the one that wrote secrets.bin is as unusable as
// a short one: secrets stay unset, one [encryption] line says so, and the next
// credential save fails with the reason (503) rather than setting secrets.bin
// aside and writing a new one under this key. Putting the right key back then
// recovers every credential in place. Its own process: the key is read once.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-secrets-wrong-key-", { home: true });
const BIN = path.join(TMP, "secrets.bin");
const KEY = path.join(TMP, "encryption.key");

// secrets.bin written under one key; encryption.key holds another.
function encryptWith(key: Buffer, text: string): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}
const STORED = encryptWith(crypto.randomBytes(32), JSON.stringify({ obs: { password: "the-real-one" } }));
await fs.writeFile(BIN, STORED);
await fs.writeFile(KEY, crypto.randomBytes(32), { mode: 0o600 });
delete process.env.STAGE_UTILITY_KEY;
delete process.env.STAGE_UTILITY_KEY_FILE;

const { secretsStore } = await import("./secrets.js");

test("a 32-byte key that does not decrypt secrets.bin leaves secrets unset, and a save fails without touching the file", async () => {
  const lines = await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    assert.deepEqual(await secretsStore.getSecrets("obs"), {}, "secrets read as unset");
    await assert.rejects(secretsStore.setSecrets("obs", { password: "new" }), (err: Error & { status?: number }) => {
      assert.match(err.message, /^Saved secrets are unavailable: the encryption key does not decrypt secrets\.bin/);
      assert.equal(err.status, 503);
      assert.ok(!err.message.includes(TMP), "the reply names no path on the server");
      return true;
    });
  });
  assert.equal(lines.filter((l) => l.startsWith("[encryption]")).length, 1, lines.join("\n"));
  assert.deepEqual(await fs.readFile(BIN), STORED, "secrets.bin was replaced");
  assert.deepEqual((await fs.readdir(TMP)).filter((f) => f.startsWith("secrets.bin.")), [], "secrets.bin was set aside");
});
