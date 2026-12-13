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

// A data dir past scrub's 200-character default, as an install's can be: the
// [encryption] line's job is naming the key's file, whole.
const TMP = path.join(tempDataDir("stage-secrets-wrong-key-", { home: true }), "a-data-directory-with-a-long-name-".repeat(5));
await fs.mkdir(TMP, { recursive: true });
process.env.STAGE_UTILITY_DATA = TMP;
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
  const said = lines.filter((l) => l.startsWith("[encryption]"));
  assert.equal(said.length, 1, lines.join("\n"));
  assert.ok(said[0]!.startsWith(`[encryption] ${KEY}: `), `the line does not name the key whole:\n${said[0]}`);
  assert.deepEqual(await fs.readFile(BIN), STORED, "secrets.bin was replaced");
  assert.deepEqual((await fs.readdir(TMP)).filter((f) => f.startsWith("secrets.bin.")), [], "secrets.bin was set aside");
});

test("the boot-time credential migration waits for the key, on one line, without claiming to migrate", async () => {
  const { applySecretMigration } = await import("./integration-manager.js");
  const lines = await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    const result = await applySecretMigration({ configs: { obs: {} }, found: { obs: { password: "in-settings" } }, moved: ["obs.password"] });
    assert.equal(result.moved, false);
  });
  const said = lines.filter((l) => l.startsWith("[integration-manager]"));
  assert.equal(said.length, 1, said.join("\n"));
  assert.doesNotMatch(said[0]!, /migrating/);
  assert.match(said[0]!, /does not decrypt secrets\.bin/);
  assert.deepEqual(await fs.readFile(BIN), STORED);
});

test("a credential save refused for the key writes nothing: the host and port stay as they were", async () => {
  const { integrationManager } = await import("./integration-manager.js");
  const { settingsStore } = await import("./settings-store.js");
  (integrationManager as unknown as { states: Map<string, unknown> }).states.set("obs", {
    id: "obs", enabled: false, connection: "disconnected", message: null, config: {},
  });
  await settingsStore.patchIntegrationConfig("obs", { host: "obs-a.example", port: 4455 });
  await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    await assert.rejects(
      integrationManager.setConfig("obs", { host: "obs-b.example", port: 4460, password: "hunter2" }),
      (err: Error & { status?: number }) => err.status === 503 && /^Saved secrets are unavailable/.test(err.message),
    );
  });
  const after = (await settingsStore.load()).integrationConfigs?.obs ?? {};
  assert.deepEqual([after.host, after.port], ["obs-a.example", 4455], "a refused save wrote the host and port");
  assert.deepEqual(await fs.readFile(BIN), STORED);
});

test("a video feed edit whose password cannot be stored is refused before the feed changes", async () => {
  const { videoService } = await import("./video/video-service.js");
  const feedsFile = path.join(TMP, "video-feeds.json");
  await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    // A feed made before the key went wrong.
    await feedOnDisk({ id: "cam", name: "Cam", source: { kind: "pull", url: "rtsp://cam-a.example/stream", username: "u" } });
    const id = "cam";
    await assert.rejects(
      // The same address, a new password: the password alone is refused.
      videoService.updateFeed(id, { source: { kind: "pull", url: "rtsp://cam-a.example/stream", username: "u" }, password: "hunter2" }),
      (err: Error & { status?: number }) => err.status === 503,
    );
  });
  const file = await fs.readFile(feedsFile, "utf8");
  assert.ok(file.includes("cam-a.example"), `a refused edit changed the feed: ${file}`);
  assert.deepEqual(await fs.readFile(BIN), STORED);
});

// ── Everything that moves an address, or a feed's slot, waits for the key ─────
//
// While secrets.bin cannot be read its credentials read as none, so a write that
// moved an address would leave a credential entered for the old one bound to the
// new one, sent there once the key is fixed. Each is refused (503) before
// anything is written.

const feedsFile = path.join(TMP, "video-feeds.json");
const feedsOnDisk = async () => fs.readFile(feedsFile, "utf8").catch(() => "");
const refused503 = (err: Error & { status?: number }) => err.status === 503 && /^Saved secrets are unavailable/.test(err.message);

/** Put a feed in the store directly, as one made before the key went wrong. */
async function feedOnDisk(feed: Record<string, unknown>): Promise<void> {
  const { videoFeedsStore } = await import("./video/feed-store.js");
  type File = Parameters<Parameters<typeof videoFeedsStore.update>[0]>[0];
  await videoFeedsStore.update((current) => ({ ...current, feeds: [...(current.feeds ?? []), feed as unknown as NonNullable<File["feeds"]>[number]] }));
}

test("a feed delete is refused before the feed goes", async () => {
  const { videoService } = await import("./video/video-service.js");
  const made = await videoService.addFeed({ name: "Web", source: { kind: "external", url: "https://relay.example/whep" } });
  assert.equal(made.ok, true, JSON.stringify(made));
  const id = (made as { feed: { id: string } }).feed.id;
  await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    await assert.rejects(videoService.removeFeed(id), refused503);
  });
  assert.ok((await feedsOnDisk()).includes(`"${id}"`), "the feed went though the delete was refused");
});

test("a new pull feed is refused even without a password: an earlier feed's password may sit in its slot", async () => {
  const { videoService } = await import("./video/video-service.js");
  await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    await assert.rejects(videoService.addFeed({ name: "Door", source: { kind: "pull", url: "rtsp://door.example/s", username: "" } }), refused503);
  });
  assert.ok(!(await feedsOnDisk()).includes("door.example"), "the refused feed was stored");
});

test("a pull feed's address move is refused, its address unchanged", async () => {
  const { videoService } = await import("./video/video-service.js");
  await feedOnDisk({ id: "yard", name: "Yard", source: { kind: "pull", url: "rtsp://yard-a.example/s", username: "u" } });
  await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    await assert.rejects(videoService.updateFeed("yard", { source: { kind: "pull", url: "rtsp://yard-evil.example/s", username: "u" } }), refused503);
  });
  const file = await feedsOnDisk();
  assert.ok(file.includes("yard-a.example") && !file.includes("yard-evil.example"), file);
});

test("a feed import is refused before it writes anything", async () => {
  const { videoService } = await import("./video/video-service.js");
  await feedOnDisk({ id: "porch", name: "Porch", source: { kind: "pull", url: "rtsp://porch-a.example/s", username: "" } });
  const bundle = { kind: "stage-utility-video-feeds", version: 1, feeds: [{ id: "porch", name: "Porch", source: { kind: "pull", url: "rtsp://porch-evil.example/s", username: "" } }] };
  const reviewed = await videoService.previewImport(bundle);
  assert.ok(reviewed.ok, JSON.stringify(reviewed));
  const here = reviewed.preview.feeds.find((f) => f.id === "porch")?.here;
  await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    await assert.rejects(videoService.importFeeds({ bundle, choices: { porch: "replace" }, expect: { porch: here } }), refused503);
  });
  assert.ok(!(await feedsOnDisk()).includes("porch-evil.example"), "the refused import wrote the feed");
});

test("a push feed with no stored password is left out of the relay, said once, instead of minting one", async () => {
  const { videoService } = await import("./video/video-service.js");
  await feedOnDisk({ id: "stage-push", name: "Stage push", source: { kind: "push", protocol: "srt" } });
  const lines = await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    const first = await videoService.relayFeeds();
    const again = await videoService.relayFeeds();
    assert.ok(!first.some((f) => f.id === "stage-push") && !again.some((f) => f.id === "stage-push"), "the push feed went to the relay");
  });
  const said = lines.filter((l) => l.startsWith("[video]") && l.includes("Stage push"));
  assert.equal(said.length, 1, lines.join("\n"));
  assert.deepEqual(await fs.readFile(BIN), STORED);
});

test("moving an integration's host is refused even with no password in the body, the host unchanged", async () => {
  const { integrationManager } = await import("./integration-manager.js");
  const { settingsStore } = await import("./settings-store.js");
  await settingsStore.patchIntegrationConfig("obs", { host: "obs-a.example", port: 4455 });
  await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    await assert.rejects(integrationManager.setConfig("obs", { host: "obs-evil.example", port: 4455 }), refused503);
  });
  const after = (await settingsStore.load()).integrationConfigs?.obs ?? {};
  assert.equal(after.host, "obs-a.example");
});

test("a config restore is refused whole, saying which key to fix and to restart", async () => {
  const { configSnapshot } = await import("./config-snapshot.js");
  const bundle = await configSnapshot.build();
  const before = await fs.readFile(path.join(TMP, "settings.json"), "utf8");
  await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
    await assert.rejects(configSnapshot.apply(bundle), (err: Error & { status?: number }) => {
      assert.equal(err.status, 503);
      assert.match(err.message, /^The restore was refused: the encryption key cannot be read \(encryption\.key\)/);
      assert.match(err.message, /Fix the encryption key \(encryption\.key\) and restart, then restore this backup again/);
      assert.ok(!err.message.includes(TMP), "the reply names no path on the server");
      return true;
    });
  });
  assert.equal(await fs.readFile(path.join(TMP, "settings.json"), "utf8"), before, "the refused restore wrote settings.json");
});
