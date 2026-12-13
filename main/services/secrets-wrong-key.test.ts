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
    // A feed with no password needs no secret, so it is stored.
    const made = await videoService.addFeed({ name: "Cam", source: { kind: "pull", url: "rtsp://cam-a.example/stream", username: "u" } });
    assert.equal(made.ok, true, JSON.stringify(made));
    const id = (made as { feed: { id: string } }).feed.id;
    await assert.rejects(
      videoService.updateFeed(id, { source: { kind: "pull", url: "rtsp://cam-b.example/stream", username: "u" }, password: "hunter2" }),
      (err: Error & { status?: number }) => err.status === 503,
    );
  });
  const file = await fs.readFile(feedsFile, "utf8");
  assert.ok(file.includes("cam-a.example") && !file.includes("cam-b.example"), `a refused edit changed the feed: ${file}`);
  assert.deepEqual(await fs.readFile(BIN), STORED);
});
