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
import { recordConsole } from "./fixtures/console-record.js";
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

  test("a missing key beside an existing secrets.bin makes secrets unavailable, and is not replaced", async () => {
    await fs.writeFile(SECRETS, "encrypted with a key that is gone");
    const { keyFile, encrypt } = await fresh();
    await assert.rejects(encrypt(), (err: Error & { source?: string }) => {
      assert.equal(err.name, "EncryptionKeyUnavailable");
      assert.equal(err.source, keyFile);
      assert.match(err.message, /^Saved secrets are unavailable: the encryption key file is missing/);
      assert.match(err.message, /put the key file back/i);
      return true;
    });
    assert.equal(await exists(keyFile), false, "no new key was generated over the secrets");
  });

  /** Make the key file at `keyFile` unusable the way `how` says. Returns its bytes. */
  async function spoil(keyFile: string, how: "short" | "unreadable"): Promise<Buffer> {
    const bytes = how === "short" ? Buffer.alloc(10, 7) : Buffer.alloc(32, 7);
    await fs.writeFile(keyFile, bytes);
    if (how === "unreadable") await fs.chmod(keyFile, 0o000);
    return bytes;
  }
  const unreadableSkip = process.platform === "win32" || process.getuid?.() === 0;
  const why = { short: /10 bytes/, unreadable: /EACCES/ } as const;

  for (const how of ["short", "unreadable"] as const) {
    test(`a ${how} key file beside a secrets.bin makes secrets unavailable with what to do, and is left as it is`, { skip: how === "unreadable" && unreadableSkip }, async () => {
      await fs.writeFile(SECRETS, "encrypted");
      const { keyFile, encrypt } = await fresh();
      const bytes = await spoil(keyFile, how);
      try {
        await assert.rejects(encrypt(), (err: Error & { source?: string }) => {
          assert.equal(err.name, "EncryptionKeyUnavailable");
          assert.equal(err.source, keyFile);
          assert.match(err.message, /^Saved secrets are unavailable/);
          assert.match(err.message, why[how]);
          assert.match(err.message, how === "short" ? /put the original key file back/i : /permissions/i);
          return true;
        });
      } finally {
        await fs.chmod(keyFile, 0o600);
      }
      assert.deepEqual(await fs.readFile(keyFile), bytes, "the key is untouched, not regenerated");
    });

    test(`a ${how} key file with no secrets.bin is kept aside and a new key generated, said once`, { skip: how === "unreadable" && unreadableSkip }, async (t) => {
      const heard = recordConsole(t);
      const { keyFile, encrypt } = await fresh();
      const bytes = await spoil(keyFile, how);
      heard.lines.length = 0;
      await encrypt();
      const lines = heard.text("log", "warn", "error");
      assert.equal((await fs.readFile(keyFile)).length, 32, "a new key is in place");
      const aside = (await fs.readdir(TMP)).filter((f) => f.startsWith(`${path.basename(keyFile)}.invalid-`));
      assert.equal(aside.length, 1, "the old key is kept, not deleted");
      await fs.chmod(path.join(TMP, aside[0]!), 0o600);
      assert.deepEqual(await fs.readFile(path.join(TMP, aside[0]!)), bytes);
      const said = lines.filter((l) => l.startsWith("[encryption]"));
      assert.equal(said.length, 1, said.join("\n"));
      assert.match(said[0]!, why[how]);
      assert.ok(said[0]!.includes(aside[0]!), `the line names where the old key went: ${said[0]}`);
    });
  }

  test("a $STAGE_UTILITY_KEY that is not 32 bytes, on a fresh install, says why without blaming a secrets.bin", async () => {
    await fresh();
    process.env.STAGE_UTILITY_KEY = "AAAA";
    const mod = (await import(`./encryption.js?case=inline-${n++}`)) as typeof import("./encryption.js");
    try {
      await assert.rejects(mod.getEncryptionBackend().encrypt("x"), (err: Error & { source?: string }) => {
        assert.equal(err.source, "$STAGE_UTILITY_KEY");
        assert.match(err.message, /decodes to 3 bytes, not 32/);
        assert.doesNotMatch(err.message, /secrets\.bin/, "there is no secrets.bin to blame");
        assert.match(err.message, /never replaced/);
        return true;
      });
    } finally {
      delete process.env.STAGE_UTILITY_KEY;
    }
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

  test("a key file whose permissions cannot be tightened says so on [encryption]", async (t) => {
    const heard = recordConsole(t);
    const { keyFile, encrypt } = await fresh();
    const key = Buffer.alloc(32, 9);
    await fs.writeFile(keyFile, key);
    const realChmod = fsp.chmod!;
    fsp.chmod = async () => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    };
    syncBuiltinESMExports();
    try {
      await encrypt();
      await new Promise((r) => setImmediate(r));
    } finally {
      fsp.chmod = realChmod;
      syncBuiltinESMExports();
    }
    const lines = heard.text("warn", "error");
    const said = lines.filter((l) => l.startsWith("[encryption]"));
    assert.equal(said.length, 1, lines.join("\n"));
    assert.match(said[0]!, /EPERM/);
    // No key material in any line at any level.
    const everything = heard.text().join("\n");
    // As hex, as base64, and as the console writes a Buffer: spaced hex.
    const hex = key.toString("hex");
    for (const form of [hex, key.toString("base64"), hex.replace(/..(?!$)/g, "$& ")]) assert.ok(!everything.includes(form), "no key material in the log");
  });
});
