// The key every stored credential is encrypted with. Losing it is losing every
// credential, so what matters here is when a key is generated: only on a fresh
// install, never over a key file that is short or unreadable, and never when a
// secrets.bin exists that some earlier key encrypted.
//
// Each case imports a fresh copy of the module (the key is memoised per process)
// and points $STAGE_UTILITY_KEY_FILE at its own path.

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import * as fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tearing } from "./fixtures/tear-writes.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-encryption-", { home: true });
const SECRETS = path.join(TMP, "secrets.bin");
const fsp = createRequire(import.meta.url)("node:fs/promises") as Record<string, (...args: unknown[]) => Promise<unknown>>;

let n = 0;
/** A fresh encryption module whose key file is `keyFile` (a new path unless given). */
async function fresh(keyFile = path.join(TMP, `key-${n}.key`)) {
  delete process.env.STAGE_UTILITY_KEY;
  process.env.STAGE_UTILITY_KEY_FILE = keyFile;
  const mod = (await import(`./encryption.js?case=${n++}`)) as typeof import("./encryption.js");
  return { keyFile, encrypt: () => mod.getEncryptionBackend().encrypt("x"), ensure: () => mod.ensureEncryptionKey() };
}

const exists = (file: string) => fs.access(file).then(() => true, () => false);

afterEach(async () => {
  await fs.rm(SECRETS, { force: true });
});

describe("the encryption key", () => {
  test("a fresh install (no key, no secrets.bin) generates a 32-byte key only its owner can read", async () => {
    const { keyFile, ensure, encrypt } = await fresh();
    await ensure();
    const key = await fs.readFile(keyFile);
    assert.equal(key.length, 32);
    if (process.platform !== "win32") assert.equal((await fs.stat(keyFile)).mode & 0o777, 0o600);
    await encrypt();
  });

  test("a missing key beside an existing secrets.bin is refused, not replaced", async () => {
    await fs.writeFile(SECRETS, "encrypted with a key that is gone");
    const { keyFile, encrypt } = await fresh();
    await assert.rejects(encrypt(), (err: Error) => {
      assert.match(err.message, /^\[encryption\] /);
      assert.ok(err.message.includes(keyFile), err.message);
      assert.match(err.message, /secrets\.bin/);
      assert.match(err.message, /put the key file back/i);
      return true;
    });
    assert.equal(await exists(keyFile), false, "no new key was generated over the secrets");
  });

  for (const withSecrets of [false, true]) {
    test(`a short key file is refused with what to do, and left as it is (secrets.bin ${withSecrets ? "present" : "absent"})`, async () => {
      if (withSecrets) await fs.writeFile(SECRETS, "encrypted");
      const { keyFile, encrypt } = await fresh();
      await fs.writeFile(keyFile, Buffer.alloc(10, 7));
      await assert.rejects(encrypt(), (err: Error) => {
        assert.match(err.message, /^\[encryption\] /);
        assert.ok(err.message.includes(keyFile), err.message);
        assert.match(err.message, /10 bytes/);
        assert.match(err.message, /put the original key file back/i);
        // Deleting it is only safe advice when nothing was encrypted with it.
        assert.equal(/delete it/i.test(err.message), !withSecrets, err.message);
        return true;
      });
      assert.equal((await fs.readFile(keyFile)).length, 10, "the short key is untouched, not regenerated");
    });
  }

  test("an unreadable key file is refused with what to do, and no key is generated", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const { keyFile, encrypt } = await fresh();
    await fs.writeFile(keyFile, Buffer.alloc(32, 7));
    await fs.chmod(keyFile, 0o000);
    try {
      await assert.rejects(encrypt(), (err: Error) => {
        assert.match(err.message, /^\[encryption\] /);
        assert.ok(err.message.includes(keyFile), err.message);
        assert.match(err.message, /EACCES/);
        assert.match(err.message, /permissions/i);
        return true;
      });
    } finally {
      await fs.chmod(keyFile, 0o600);
    }
    assert.deepEqual(await fs.readFile(keyFile), Buffer.alloc(32, 7), "the key is untouched");
  });

  test("a key write that fails partway leaves no short key behind", async () => {
    // The disk fills ten bytes into the key. Written in place, that left a
    // ten-byte encryption.key that stopped every later boot.
    const { keyFile, encrypt } = await fresh();
    await tearing((file) => file.includes(path.basename(keyFile)), async () => {
      await assert.rejects(encrypt(), /ENOSPC/);
    });
    assert.equal(await exists(keyFile), false, "no short key file is left to stop the next boot");
    assert.deepEqual((await fs.readdir(TMP)).filter((f) => f.endsWith(".tmp")), [], "no scratch file is left either");
    const next = await fresh(keyFile);
    await next.encrypt();
    assert.equal((await fs.readFile(keyFile)).length, 32, "the next start generates the key whole");
  });

  test("a key file whose permissions cannot be tightened says so on [encryption]", async () => {
    const { keyFile, encrypt } = await fresh();
    const key = Buffer.alloc(32, 9);
    await fs.writeFile(keyFile, key);
    const realChmod = fsp.chmod!;
    fsp.chmod = async () => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    };
    syncBuiltinESMExports();
    let lines: string[];
    try {
      lines = await captureConsoleDuringAsync(["warn", "error"], async () => {
        await encrypt();
        await new Promise((r) => setImmediate(r));
      });
    } finally {
      fsp.chmod = realChmod;
      syncBuiltinESMExports();
    }
    const said = lines.filter((l) => l.startsWith("[encryption]"));
    assert.equal(said.length, 1, lines.join("\n"));
    assert.match(said[0]!, /EPERM/);
    assert.ok(!said[0]!.includes(key.toString("hex")) && !said[0]!.includes(key.toString("base64")), "no key material in the log");
  });
});
