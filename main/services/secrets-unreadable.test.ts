// secrets.bin is never written over, and only set aside when it is real damage.
//
//  - A file that cannot be opened (EACCES, EIO) may be perfectly good: secrets
//    read as unset and a credential save is refused (503), the file untouched,
//    so fixing the permissions and restarting recovers everything in place.
//  - A file that decrypts with the right key to something that is not an object
//    is damage: the next save sets it aside by RENAME, says where on
//    [encryption], and only then writes. A rename that fails refuses the save
//    (503) rather than write over the file.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { beforeEach, describe, test } from "node:test";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-secrets-unreadable-", { home: true });
const BIN = path.join(TMP, "secrets.bin");
delete process.env.STAGE_UTILITY_KEY;
delete process.env.STAGE_UTILITY_KEY_FILE;

const { secretsStore } = await import("./secrets.js");
const { getEncryptionBackend } = await import("./encryption.js");
const fsp = createRequire(import.meta.url)("node:fs/promises") as Record<string, (...args: unknown[]) => Promise<unknown>>;

/** Forget what this process read, as a restart would. */
function restart(): void {
  const s = secretsStore as unknown as Record<string, unknown>;
  s.cache = null;
  s.unreadable = false;
  s.unavailable = null;
}
const aside = async () => (await fs.readdir(TMP)).filter((f) => f.startsWith("secrets.bin."));
const refused = (err: Error & { status?: number }, why: RegExp) => {
  assert.equal(err.status, 503, String(err));
  assert.match(err.message, /^Saved secrets are unavailable: /);
  assert.match(err.message, why);
  assert.ok(!err.message.includes(TMP), "the reply names no path on the server");
  return true;
};

describe("a secrets.bin that cannot be used", () => {
  beforeEach(async () => {
    for (const f of await fs.readdir(TMP)) if (f.startsWith("secrets.bin")) await fs.rm(path.join(TMP, f), { force: true });
    restart();
  });

  test("one that cannot be opened refuses a save with the reason, and is left exactly as it was", { skip: process.getuid?.() === 0 }, async () => {
    await secretsStore.setSecrets("obs", { password: "keep-me" });
    const before = await fs.readFile(BIN);
    await fs.chmod(BIN, 0o000);
    restart();
    try {
      const lines = await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
        assert.deepEqual(await secretsStore.getSecrets("obs"), {});
        await assert.rejects(secretsStore.setSecrets("obs", { password: "new" }), (err: Error) => refused(err, /could not be read \(EACCES\)/));
      });
      const said = lines.filter((l) => l.startsWith("[encryption]"));
      assert.equal(said.length, 1, lines.join("\n"));
      assert.match(said[0]!, /permissions/);
    } finally {
      await fs.chmod(BIN, 0o600);
    }
    assert.deepEqual(await fs.readFile(BIN), before, "secrets.bin was written");
    assert.deepEqual(await aside(), [], "secrets.bin was set aside");
    restart();
    assert.deepEqual(await secretsStore.getSecrets("obs"), { password: "keep-me" }, "fixing the permissions recovers in place");
  });

  test("one that decrypts to something not an object is set aside by rename, said where, and the save then lands", async () => {
    const damaged = await getEncryptionBackend().encrypt("[1, 2]");
    await fs.writeFile(BIN, damaged);
    const lines = await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
      assert.deepEqual(await secretsStore.getSecrets("obs"), {});
      await secretsStore.setSecrets("obs", { password: "new" });
    });
    const kept = await aside();
    assert.equal(kept.length, 1);
    assert.deepEqual(await fs.readFile(path.join(TMP, kept[0]!)), damaged, "the damaged bytes are kept whole");
    const said = lines.filter((l) => l.startsWith("[encryption]"));
    assert.equal(said.length, 1, lines.join("\n"));
    assert.ok(said[0]!.includes(kept[0]!), `the line names where it went: ${said[0]}`);
    restart();
    assert.deepEqual(await secretsStore.getSecrets("obs"), { password: "new" });
  });

  test("a damaged one whose rename fails refuses the save, never writing over it", async () => {
    const damaged = await getEncryptionBackend().encrypt("[1, 2]");
    await fs.writeFile(BIN, damaged);
    assert.deepEqual(await secretsStore.getSecrets("obs"), {});
    const realRename = fsp.rename!;
    fsp.rename = async (...args: unknown[]) => {
      if (args[0] === BIN) throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
      return realRename(...args);
    };
    syncBuiltinESMExports();
    try {
      await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
        await assert.rejects(secretsStore.setSecrets("obs", { password: "new" }), (err: Error) => refused(err, /could not be set aside/));
      });
    } finally {
      fsp.rename = realRename;
      syncBuiltinESMExports();
    }
    assert.deepEqual(await fs.readFile(BIN), damaged, "secrets.bin was written over");
    assert.deepEqual(await aside(), []);
  });
});
