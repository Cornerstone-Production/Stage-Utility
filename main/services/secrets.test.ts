// A decrypt failure used to be indistinguishable from "no secrets yet": both
// produced an empty blob, and the next setSecret() wrote that empty blob back
// over the file. The realistic trigger is a wrong key — setting
// $STAGE_UTILITY_KEY on a box that already has an encryption.key — after which
// every integration reports "not configured", the operator re-enters one
// credential to fix it, and that save destroys the rest permanently.

import assert from "node:assert/strict";
import { describe, it, before } from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const TMP = await fs.mkdtemp(path.join(os.tmpdir(), "stage-secrets-"));
process.env.STAGE_UTILITY_DATA = TMP;
process.env.HOME = path.join(TMP, "home");

const { secretsStore } = await import("./secrets.js");
const { getEncryptionBackend } = await import("./encryption.js");
const BIN = path.join(TMP, "secrets.bin");

const keptFiles = async (): Promise<string[]> =>
  (await fs.readdir(TMP)).filter((f) => f.startsWith("secrets.bin.unreadable-"));

const UNREADABLE = "not a valid GCM payload";

describe("secrets store", () => {
  before(async () => {
    await secretsStore.setSecrets("planning-center", { appId: "app-1", secret: "sec-1" });
    await secretsStore.setSecrets("propresenter", { password: "pp-pass" });
  });

  it("round-trips what it was given", async () => {
    assert.deepEqual(await secretsStore.getSecrets("planning-center"), { appId: "app-1", secret: "sec-1" });
  });

  it("leaves no plaintext credential in the file on disk", async () => {
    const raw = await fs.readFile(BIN);
    assert.ok(!raw.toString("utf8").includes("sec-1"), "secret found in cleartext on disk");
  });

  it("writes atomically, leaving no temp file behind", async () => {
    assert.equal((await fs.readdir(TMP)).filter((f) => f.endsWith(".tmp")).length, 0);
  });

  it("survives concurrent saves without corrupting the blob", async () => {
    // The bug: every caller wrote a fixed `${file}.tmp`. Two overlapping saves
    // — wireless persisting per connection while integration config saves, both
    // reachable from unauthenticated LAN POSTs — interleaved their bytes, and the
    // winning rename promoted a blob whose GCM tag no longer verified. Every
    // credential gone, and the loser's rename threw ENOENT at an HTTP handler.
    const ids = Array.from({ length: 12 }, (_, i) => `svc-${i}`);
    await Promise.all(ids.map((id) => secretsStore.setSecrets(id, { token: `t-${id}` })));

    // Re-read from disk, not from the cache, or this proves nothing.
    (secretsStore as unknown as { cache: unknown }).cache = null;
    for (const id of ids) {
      assert.deepEqual(await secretsStore.getSecrets(id), { token: `t-${id}` }, `${id} lost`);
    }
    assert.equal((await fs.readdir(TMP)).filter((f) => f.includes(".tmp")).length, 0, "temp file left behind");
  });

  describe("when the file cannot be read", () => {
    before(async () => {
      // Stands in for both causes that look identical here: damaged ciphertext,
      // and a wrong or unavailable key. Drop the memoised cache so the next read
      // actually goes to disk.
      await fs.writeFile(BIN, Buffer.from(UNREADABLE));
      (secretsStore as unknown as { cache: unknown; unreadable: boolean }).cache = null;
    });

    it("reports empty rather than throwing, so the app still starts", async () => {
      assert.deepEqual(await secretsStore.getSecrets("planning-center"), {});
    });

    it("leaves the file completely untouched on a read", async () => {
      // The important case: the KEY may be what is wrong, and the file perfectly
      // good. Moving it aside here would turn "fix the key and restart" into
      // permanent loss.
      await secretsStore.getSecrets("propresenter");
      assert.equal(await fs.readFile(BIN, "utf8"), UNREADABLE, "the file must not be modified");
      assert.deepEqual(await keptFiles(), [], "nothing should be set aside on a read");
    });

    it("preserves the old bytes at the moment a save would destroy them", async () => {
      // Re-entering one credential used to overwrite the file holding the others.
      await secretsStore.setSecrets("planning-center", { appId: "new", secret: "new" });
      const kept = await keptFiles();
      assert.equal(kept.length, 1, "expected the old file to be set aside exactly once");
      assert.equal(
        await fs.readFile(path.join(TMP, kept[0]!), "utf8"),
        UNREADABLE,
        "the preserved copy must be the original bytes, byte for byte",
      );
    });

    it("writes the new secrets normally once the old file is preserved", async () => {
      assert.deepEqual(await secretsStore.getSecrets("planning-center"), { appId: "new", secret: "new" });
    });

    it("does not set the file aside again on the next save", async () => {
      await secretsStore.setSecrets("obs", { password: "p" });
      assert.equal((await keptFiles()).length, 1, "one preserved copy, not one per save");
    });
  });

  describe("when the file cannot be opened at all", () => {
    // Distinct from "will not decrypt": here the read itself fails — EACCES after
    // a restore changed ownership, EIO on a dying card, EPERM on a late mount.
    // This used to rethrow. getSecrets is awaited unguarded inside
    // integrationManager.init(), itself a top-level await in server.ts, so an
    // unreadable file stopped the appliance booting at all and it kept dying on
    // every supervisor restart — where beta came up degraded but fully serving.
    // Root ignores mode bits, so skip rather than pass vacuously.
    const asRoot = process.getuid?.() === 0;

    it("resolves empty instead of rejecting, so boot survives", async (t) => {
      if (asRoot) return t.skip("mode bits do not apply to root");
      await secretsStore.setSecrets("planning-center", { appId: "keep-me" });
      await fs.chmod(BIN, 0o000);
      (secretsStore as unknown as { cache: unknown; unreadable: boolean }).cache = null;
      try {
        assert.deepEqual(
          await secretsStore.getSecrets("planning-center"),
          {},
          "must degrade to empty, not reject",
        );
      } finally {
        await fs.chmod(BIN, 0o600);
      }
    });

    it("leaves the unreadable file untouched", async (t) => {
      if (asRoot) return t.skip("mode bits do not apply to root");
      // Fixing the permissions and restarting must recover in place.
      (secretsStore as unknown as { cache: unknown; unreadable: boolean }).cache = null;
      (secretsStore as unknown as { unreadable: boolean }).unreadable = false;
      assert.deepEqual(await secretsStore.getSecrets("planning-center"), { appId: "keep-me" });
    });
  });

  describe("when the file holds an entry that is not text", () => {
    // A hand-edited or damaged secrets.bin decrypts and parses, then hands a
    // number, an object or null to every reader that expects a string. The entry
    // reads as absent, is named once on a tagged line (never its value), and the
    // file keeps it: nothing here may delete what an operator wrote.
    const WRONG = {
      good: { token: "keep-me", pin: 1234, nested: { a: "leak-1" }, gone: null },
      "not-a-slot": 7,
      "null-slot": null,
      "text-slot": "leak-2",
    };
    const reload = async (blob: unknown) => {
      await fs.writeFile(BIN, await getEncryptionBackend().encrypt(JSON.stringify(blob)));
      const s = secretsStore as unknown as { cache: unknown; unreadable: boolean };
      s.cache = null;
      s.unreadable = false;
    };
    const onDisk = async () => JSON.parse((await getEncryptionBackend().decrypt(await fs.readFile(BIN))) as string);

    it("reads a non-string entry as absent, and a non-object slot as empty", async () => {
      await reload(WRONG);
      assert.deepEqual(await secretsStore.getSecrets("good"), { token: "keep-me" });
      for (const slot of ["not-a-slot", "null-slot", "text-slot"]) {
        assert.deepEqual(await secretsStore.getSecrets(slot), {}, slot);
      }
    });

    it("names each key once, never a value", async (t) => {
      await reload(WRONG);
      const lines: string[] = [];
      t.mock.method(console, "error", (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
      await secretsStore.getSecrets("good");
      await secretsStore.getSecrets("good");
      const text = lines.join("\n");
      for (const key of ["good.pin", "good.nested", "good.gone", "not-a-slot", "null-slot", "text-slot"]) {
        assert.equal(text.split(key).length - 1, 1, `${key} should be named exactly once:\n${text}`);
      }
      assert.ok(!/1234|leak-1|leak-2|keep-me/.test(text), "a value reached the log");
    });

    it("setSecret into a slot that is not an object starts it fresh, never respreads it", async () => {
      await reload(WRONG);
      await secretsStore.setSecret("text-slot", "k", "v");
      assert.deepEqual((await onDisk())["text-slot"], { k: "v" });
    });

    it("treats a file that is not an object at all as damaged, not as empty, and says so", async (t) => {
      const lines: string[] = [];
      t.mock.method(console, "error", (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
      await reload(5);
      assert.deepEqual(await secretsStore.getSecrets("good"), {});
      assert.equal(await secretsStore.isUnreadable(), true);
      const text = lines.join("\n");
      assert.match(text, /not a JSON object/);
      assert.doesNotMatch(text, /encryption key/, `a damaged file read as a key problem:\n${text}`);
    });

    // The rule lives in the store, where slots are written: a save replaces a
    // slot's text entries and carries every other entry along. Callers read text
    // only, so without this a save rebuilt the slot from that read and the entry
    // an operator wrote vanished from disk.
    it("saves a slot through every writer without losing its non-text entries", async () => {
      const keep = { pin: 1234, nested: { a: "leak-1" }, gone: null };
      const cases: [string, () => Promise<void>, string | undefined][] = [
        ["setSecrets", () => secretsStore.setSecrets("good", { token: "new" }), "new"],
        ["setManySecrets", () => secretsStore.setManySecrets({ good: { token: "new" } }), "new"],
        ["setSecret", () => secretsStore.setSecret("good", "token", "new"), "new"],
        ["clearSecrets", () => secretsStore.clearSecrets("good"), undefined],
        ["setSecrets with none", () => secretsStore.setSecrets("good", {}), undefined],
      ];
      for (const [name, save, token] of cases) {
        await reload(WRONG);
        await save();
        const slot = (await onDisk()).good;
        assert.deepEqual({ pin: slot.pin, nested: slot.nested, gone: slot.gone }, keep, name);
        assert.equal(slot.token, token, name);
      }
    });

    it("a slot with only non-text entries survives being cleared, and a slot with none is removed", async () => {
      await reload({ only: { pin: 1 }, text: { token: "t" } });
      await secretsStore.clearSecrets("only");
      await secretsStore.clearSecrets("text");
      assert.deepEqual(await onDisk(), { only: { pin: 1 } });
    });

    it("keeps entries named like Object.prototype members, and leaves a non-slot alone when cleared", async () => {
      await reload({ good: { constructor: 5, toString: 7, token: "a" }, "not-a-slot": 7 });
      await secretsStore.setSecrets("good", { token: "b" });
      await secretsStore.clearSecrets("not-a-slot");
      await secretsStore.setSecrets("not-a-slot", {});
      assert.deepEqual(await onDisk(), { good: { constructor: 5, toString: 7, token: "b" }, "not-a-slot": 7 });
    });

    it("says nothing about a replacement when the save fails", async (t) => {
      await reload(WRONG);
      const lines: string[] = [];
      t.mock.method(console, "error", (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
      await fs.chmod(TMP, 0o500);
      try {
        await assert.rejects(secretsStore.setSecrets("good", { pin: "x" }));
      } finally {
        await fs.chmod(TMP, 0o700);
      }
      assert.ok(!lines.some((l) => /replaced/.test(l)), lines.join("\n"));
    });

    it("drops an entry only when the save sets that key, and names the key, never the value", async (t) => {
      await reload(WRONG);
      const lines: string[] = [];
      t.mock.method(console, "error", (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
      await secretsStore.setSecrets("good", { pin: "5678" });
      await secretsStore.setSecrets("text-slot", { k: "v" });
      const disk = await onDisk();
      assert.equal(disk.good.pin, "5678");
      assert.deepEqual(disk.good.nested, { a: "leak-1" });
      assert.deepEqual(disk["text-slot"], { k: "v" });
      const text = lines.filter((l) => /replaced/.test(l)).join("\n");
      assert.match(text, /good\.pin/);
      assert.match(text, /text-slot/);
      assert.doesNotMatch(text, /1234|5678|leak-1|leak-2/);
      assert.doesNotMatch(text, /good\.nested|good\.gone/, "an entry the save did not set was reported dropped");
    });

    it("leaves the file as it was across a save of another slot", async () => {
      await reload(WRONG);
      await secretsStore.setSecret("other", "k", "v");
      assert.deepEqual(await onDisk(), { ...WRONG, other: { k: "v" } });
    });
  });
});
