// A messaging.json holding more than the app allows (a restore from a build with
// higher limits): the first entries up to each cap are read, the rest are left
// out, the log says which rule they broke, and a save keeps them in the file.
// Its own file because the file has to exist before the module loads.

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const DATA = tempDataDir("messaging-cap-");

const hex8 = (n: number) => n.toString(16).padStart(8, "0");
const FILE = path.join(DATA, "messaging.json");
const SEED = {
  groups: Array.from({ length: 22 }, (_, i) => ({ id: `g-${hex8(i)}`, name: `Group ${i}` })),
  quickMessages: Array.from({ length: 26 }, (_, i) => `message ${i}`),
  quickReplies: Array.from({ length: 14 }, (_, i) => `reply ${i}`),
};
fs.writeFileSync(FILE, JSON.stringify(SEED));

let loaded!: typeof import("./messaging-store.js");
const warned = await captureConsoleDuringAsync(["warn"], async () => {
  loaded = await import("./messaging-store.js");
  await loaded.messagingStore.init();
});
const { messagingStore } = loaded;

test("reads the first 20 groups, 24 quick messages and 12 quick replies, and says why the rest are kept aside", () => {
  const config = messagingStore.get();
  assert.deepEqual(config.groups.map((g) => g.name), Array.from({ length: 20 }, (_, i) => `Group ${i}`));
  assert.equal(config.quickMessages.length, 24);
  assert.equal(config.quickMessages.at(-1), "message 23");
  assert.equal(config.quickReplies.length, 12);
  assert.equal(config.quickReplies.at(-1), "reply 11");
  const line = (field: string) => warned.find((l) => l.startsWith(`[messages] messaging.json's ${field}:`)) ?? "";
  assert.match(line("groups"), /skipped 2 entry\(s\) .*entry 21 \(id "g-00000014", "Group 20"\): groups can hold at most 20; entry 22 /);
  assert.match(line("quickMessages"), /skipped 2 entry\(s\) .*entry 25: quick messages can hold at most 24; entry 26: /);
  assert.match(line("quickReplies"), /skipped 2 entry\(s\) .*entry 13: quick replies can hold at most 12; entry 14: /);
});

test("a save keeps the entries past each cap in the file, in their places", async () => {
  await messagingStore.replace(messagingStore.get());
  const onDisk = JSON.parse(fs.readFileSync(FILE, "utf8")) as typeof SEED;
  assert.deepEqual(onDisk.groups, SEED.groups);
  assert.deepEqual(onDisk.quickMessages, SEED.quickMessages);
  assert.deepEqual(onDisk.quickReplies, SEED.quickReplies);
});

test("a quick reply kept past the cap and then typed again is read once, and saved once", async () => {
  const config = messagingStore.get();
  // Room for one: the first reply goes, and the operator types the 13th, which the file still holds past the cap.
  await messagingStore.replace({ ...config, quickReplies: [...config.quickReplies.slice(1), "reply 12"] });
  const saved = JSON.parse(fs.readFileSync(FILE, "utf8")) as typeof SEED;
  assert.equal(saved.quickReplies.filter((r) => r === "reply 12").length, 1, `the save wrote it twice: ${JSON.stringify(saved.quickReplies)}`);
  await messagingStore.reload();
  assert.equal(messagingStore.get().quickReplies.filter((r) => r === "reply 12").length, 1);
  await messagingStore.replace(messagingStore.get());
  const onDisk = JSON.parse(fs.readFileSync(FILE, "utf8")) as typeof SEED;
  assert.equal(onDisk.quickReplies.filter((r) => r === "reply 12").length, 1, JSON.stringify(onDisk.quickReplies));
  assert.ok(onDisk.quickReplies.includes("reply 13"), "the reply still past the cap was dropped");
});

test("a quick message kept past the cap and then typed again is written once, and stays gone once removed", async () => {
  const config = messagingStore.get();
  const count = () => (JSON.parse(fs.readFileSync(FILE, "utf8")) as typeof SEED).quickMessages.filter((m) => m === "message 24").length;
  await messagingStore.replace({ ...config, quickMessages: [...config.quickMessages.slice(1), "message 24"] });
  assert.equal(count(), 1, "the save wrote the kept copy beside the one typed");
  const now = messagingStore.get();
  await messagingStore.replace({ ...now, quickMessages: now.quickMessages.filter((m) => m !== "message 24") });
  assert.equal(count(), 0, "a message the operator removed came back from the kept copy");
  assert.ok((JSON.parse(fs.readFileSync(FILE, "utf8")) as typeof SEED).quickMessages.includes("message 25"), "the message still past the cap was dropped");
});
