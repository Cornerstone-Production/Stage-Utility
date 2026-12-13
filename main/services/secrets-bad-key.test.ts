// With a secrets.bin there and a key that cannot be used, secrets stay unset and
// a save that needs one fails with the reason, touching nothing: no new key, and
// secrets.bin neither replaced nor set aside. Fixing the key then recovers every
// credential in place. Its own process: the key is read once per process.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-secrets-bad-key-", { home: true });
const BIN = path.join(TMP, "secrets.bin");
const KEY = path.join(TMP, "encryption.key");
const STORED = Buffer.from("ciphertext written under the key that was cut short");
await fs.writeFile(BIN, STORED);
await fs.writeFile(KEY, Buffer.alloc(10, 3));
delete process.env.STAGE_UTILITY_KEY;
delete process.env.STAGE_UTILITY_KEY_FILE;

const { secretsStore } = await import("./secrets.js");

test("a secret saved while the key is short fails with the reason, and secrets.bin and the key are untouched", async () => {
  await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    assert.deepEqual(await secretsStore.getSecrets("obs"), {}, "secrets read as unset");
    await assert.rejects(secretsStore.setSecrets("obs", { password: "new" }), (err: Error) => {
      assert.match(err.message, /^Saved secrets are unavailable: the encryption key file is 10 bytes, not 32/);
      assert.ok(!err.message.includes(TMP), "the reply names no path on the server");
      return true;
    });
  });
  assert.deepEqual(await fs.readFile(BIN), STORED, "secrets.bin was replaced");
  assert.deepEqual((await fs.readdir(TMP)).filter((f) => f.startsWith("secrets.bin.")), [], "secrets.bin was set aside");
  assert.equal((await fs.readFile(KEY)).length, 10, "the key was replaced");
});
