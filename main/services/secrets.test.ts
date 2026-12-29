// A decrypt failure used to be indistinguishable from "no secrets yet": both
// produced an empty blob, and the next setSecret() wrote that empty blob back
// over the file. The realistic trigger is a wrong key — setting
// $STAGE_UTILITY_KEY on a box that already has an encryption.key — after which
// every integration reports "not configured", the operator re-enters one
// credential to fix it, and that save destroys the rest permanently.

import assert from "node:assert/strict";
import { after, describe, it, before } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-secrets-", { home: true });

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

    it("fails a save with the reason, rather than setting the file aside and writing a new one", async () => {
      // The key may be what is wrong and the file perfectly good: a save under
      // this key, with the old file set aside, made "fix the key and restart"
      // recover nothing new since. So the save fails, saying why, and nothing moves.
      await assert.rejects(
        secretsStore.setSecrets("planning-center", { appId: "new", secret: "new" }),
        (err: Error & { status?: number }) => {
          assert.match(err.message, /^Saved secrets are unavailable: the encryption key does not decrypt secrets\.bin/);
          assert.equal(err.status, 503);
          return true;
        },
      );
      assert.equal(await fs.readFile(BIN, "utf8"), UNREADABLE, "the file must not be modified");
      assert.deepEqual(await keptFiles(), [], "nothing is set aside");
    });

    after(async () => {
      // Out of this state for the cases below: as if the right key came back.
      const internals = secretsStore as unknown as { cache: unknown; unavailable: unknown };
      internals.cache = null;
      internals.unavailable = null;
      await fs.rm(BIN, { force: true });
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
      (secretsStore as unknown as { unreadable: boolean; unavailable: unknown }).unreadable = false;
      (secretsStore as unknown as { unavailable: unknown }).unavailable = null;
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

    it("says each slot once, by a label the app fixes, never a name or a value from the file", async (t) => {
      // Recording from before the reload, so the check at the end that no name or value
      // from the file reached the log covers everything the code wrote, at every level.
      const said = recordConsole(t);
      await reload({ ...WRONG, obs: { password: 5 }, "wireless:rack-1": { pin: 9 } });
      await secretsStore.getSecrets("good");
      await secretsStore.getSecrets("good");
      const text = said.text().join("\n");
      assert.deepEqual(said.text("error").sort(), [
        "[secrets] a slot this version does not use in secrets.bin has 3 field(s) that are not text (null, number, object), so it reads as absent. The file has been left untouched.",
        "[secrets] a slot this version does not use in secrets.bin is not a slot (it holds null), so it reads as absent. The file has been left untouched.",
        "[secrets] a slot this version does not use in secrets.bin is not a slot (it holds number), so it reads as absent. The file has been left untouched.",
        "[secrets] a slot this version does not use in secrets.bin is not a slot (it holds string), so it reads as absent. The file has been left untouched.",
        "[secrets] a wireless connection's slot in secrets.bin has 1 field(s) that are not text (number), so it reads as absent. The file has been left untouched.",
        "[secrets] the obs slot in secrets.bin has 1 field(s) that are not text (number), so it reads as absent. The file has been left untouched.",
      ]);
      assert.ok(!/1234|leak-1|leak-2|keep-me|pin|nested|gone|rack-1|password/.test(text), "a name or value from the file reached the log");
    });

    it("setSecret into a slot that is not an object starts it fresh, never respreads it", async () => {
      await reload(WRONG);
      await secretsStore.setSecret("text-slot", "k", "v");
      assert.deepEqual((await onDisk())["text-slot"], { k: "v" });
    });

    it("treats a file that is not an object at all as damaged, not as empty, and says so", async (t) => {
      const said = recordConsole(t);
      await reload(5);
      assert.deepEqual(await secretsStore.getSecrets("good"), {});
      assert.match((await secretsStore.notNow()) ?? "", /damaged/);
      const text = said.text("error").join("\n");
      assert.match(text, /not a JSON object/);
      assert.doesNotMatch(text, /encryption key/, `a damaged file read as a key problem:\n${text}`);
    });

    // The rule lives in the store, where slots are written: a save replaces the
    // slot, and a non-text entry it held goes with it, named once on a line
    // logged after the write lands, never its value.
    it("a save replaces its slot through every writer, and says what it replaced", async (t) => {
      const said = recordConsole(t);
      const cases: [string, () => Promise<void>, string | undefined][] = [
        ["setSecrets", () => secretsStore.setSecrets("good", { token: "new" }), "new"],
        ["setManySecrets", () => secretsStore.setManySecrets({ good: { token: "new" } }), "new"],
        ["setSecret", () => secretsStore.setSecret("good", "token", "new"), "new"],
        ["clearSecrets", () => secretsStore.clearSecrets("good"), undefined],
      ];
      for (const [name, save, token] of cases) {
        said.lines.length = 0;
        await reload(WRONG);
        await save();
        assert.equal((await onDisk()).good?.token, token, name);
        assert.deepEqual((await onDisk()).good?.pin, undefined, name);
        const text = said.text("error").filter((l) => /replaced/.test(l)).join("\n");
        assert.match(text, /a slot this version does not use, which has 3 field\(s\) that are not text \(null, number, object\)/, `${name}: ${text}`);
        // Every line at every level, from before the reload on: none carries a name or value from the file.
        assert.doesNotMatch(said.text().join("\n"), /1234|leak-1|new|pin|nested|gone/, `${name}: a name or value from the file reached the log`);
      }
    });

    it("a save with nothing removes the slot from the file, rather than leaving {}", async () => {
      for (const save of [() => secretsStore.clearSecrets("good"), () => secretsStore.setSecrets("good", {}), () => secretsStore.setManySecrets({ good: {} })]) {
        await reload(WRONG);
        await save();
        assert.equal("good" in (await onDisk()), false);
      }
    });

    it("says a slot that is not an object when a save replaces it", async (t) => {
      await reload(WRONG);
      const said = recordConsole(t);
      await secretsStore.setSecrets("text-slot", { k: "v" });
      assert.match(said.text("error").filter((l) => /replaced/.test(l)).join("\n"), /a slot this version does not use, which is not a slot \(it holds string\)/);
    });

    it("says nothing about a replacement when the save fails", async (t) => {
      await reload(WRONG);
      const said = recordConsole(t);
      await fs.chmod(TMP, 0o500);
      try {
        await assert.rejects(secretsStore.setSecrets("good", { pin: "x" }));
      } finally {
        await fs.chmod(TMP, 0o700);
      }
      // Nothing said at any level, not only at error.
      const lines = said.text();
      assert.ok(!lines.some((l) => /^\[secrets\] replaced /.test(l)), lines.join("\n"));
    });

    it("leaves the file as it was across a save of another slot", async () => {
      await reload(WRONG);
      await secretsStore.setSecret("other", "k", "v");
      assert.deepEqual(await onDisk(), { ...WRONG, other: { k: "v" } });
    });
  });
});

describe("the slot labels a log line may use", () => {
  // The list in secrets.ts is fixed text, never a name read out of the file, so a
  // slot the app starts writing must be added there or its lines read "a slot this
  // version does not use". Every writer's slot name, from where the writer gets it.
  it("name every slot the app writes", async () => {
    const { slotLabel } = await import("./secrets.js");
    const { INTEGRATION_IDS } = await import("./integration-ids.js");
    const { DEPLOY_SECRET_SLOT, PUBLISH_SECRET_SLOT } = await import("./secret-slots.js");
    const { wirelessSecretSlot } = await import("./wireless-credentials.js");
    const { feedSecretSlot } = await import("./video/feed-id.js");
    const written = [...INTEGRATION_IDS, DEPLOY_SECRET_SLOT, PUBLISH_SECRET_SLOT, wirelessSecretSlot("x"), feedSecretSlot("x")];
    assert.deepEqual(written.filter((id) => slotLabel(id) === "a slot this version does not use"), []);
    assert.equal(slotLabel("wireless:a-connection-id"), "a wireless connection's slot", "a connection id is file content");
  });
});
