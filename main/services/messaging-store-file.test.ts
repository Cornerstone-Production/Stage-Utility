// A messaging.json that was edited by hand, or restored from a build with other
// limits. An entry that breaks a limit is left out of the live config, NAMED on
// /log and kept in the file as it is (messaging-store-keep-file.test.ts saves
// it); one that is fine beside it is read. Its own file because the file has
// to exist before the module loads, which is the path such an entry arrives on.

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const DATA = tempDataDir("messaging-file-");

fs.writeFileSync(
  path.join(DATA, "messaging.json"),
  JSON.stringify({
    // Not a number: reads as 0, the same as a file written before there was one.
    version: "7",
    groups: [
      { id: "g-0a0a0a0a", name: "Green room" },
      { id: "g-0b0b0b0b", name: "green ROOM" },
      { id: "not-an-id", name: "Bo\noth" },
      { id: "g-0c0c0c0c", name: "Everyone" },
      { id: "g-0d0d0d0d", name: "Lobby" },
      { id: "g-0e0e0e0e", name: "x".repeat(41) },
      { id: "g-0f0f0f0f", name: "Stage" },
    ],
    quickMessages: ["Walk now", "", "y".repeat(281), 7],
    // quickReplies absent: the stock list is used.
  }),
);

let loaded!: typeof import("./messaging-store.js");
const warned = await captureConsoleDuringAsync(["warn"], async () => {
  loaded = await import("./messaging-store.js");
  await loaded.messagingStore.init();
});
const { messagingStore } = loaded;

describe("reading a hand-edited file", () => {
  test("keeps the groups that satisfy the limits, and only those", () => {
    assert.deepEqual(messagingStore.get().groups, [
      { id: "g-0a0a0a0a", name: "Green room" },
      { id: "g-0d0d0d0d", name: "Lobby" },
      { id: "g-0f0f0f0f", name: "Stage" },
    ]);
  });

  test("keeps the quick messages that satisfy the limits", () => {
    assert.deepEqual(messagingStore.get().quickMessages, ["Walk now"]);
  });

  test("a version that is not a number reads as 0", () => {
    assert.equal(messagingStore.get().version, 0);
  });

  test("a list the file does not have falls back to the stock one", () => {
    assert.deepEqual(messagingStore.get().quickReplies, ["Copy", "Walking now", "Need 2 min"]);
  });

  test("names the rule each left-out entry broke, in the words a save would have refused it with", () => {
    const groups = warned.find((l) => l.startsWith("[messages] messaging.json's groups:")) ?? "";
    const messages = warned.find((l) => l.startsWith("[messages] messaging.json's quickMessages:")) ?? "";
    // Each named by its place in the file, id and name (whichEntry), never by what it holds.
    assert.match(groups, /entry 2 \(id "g-0b0b0b0b", "green ROOM"\): two groups are named "green ROOM" \(names are not case-sensitive\)/);
    assert.match(groups, /entry 3 \(id "not-an-id", "Bo\\noth"\): a group id is not one this app issued/);
    assert.match(groups, /entry 4 \(id "g-0c0c0c0c", "Everyone"\): "Everyone" is built in/);
    assert.match(groups, /entry 6 \(id "g-0e0e0e0e", "x+"\): a group name is at most 40 characters \(this one is 41\)/);
    // An entry is named by its place, never shown: what it holds may be anything.
    assert.match(messages, /entry 2: a quick message cannot be empty/);
    assert.match(messages, /entry 3: a quick message is at most 280 characters \(this one is 281\)/);
    assert.match(messages, /entry 4: a quick message must be text/);
  });

  test("says what it kept aside, one line for each list, with a newline in a name escaped", () => {
    const lines = warned.filter((l) => l.startsWith("[messages] messaging.json"));
    assert.equal(lines.length, 2, `expected two lines, got ${JSON.stringify(warned)}`);
    assert.match(lines[0], /^\[messages\] messaging\.json's groups: skipped 4 entry\(s\) no reader can use, and kept them in the file as they are: /);
    assert.match(lines[1], /^\[messages\] messaging\.json's quickMessages: skipped 3 entry\(s\) /);
    assert.ok(lines[0].includes('"Bo\\noth"'), `the newline in a name was not escaped: ${lines[0]}`);
    for (const line of lines) assert.ok(!line.includes("\n"), "a newline in a stored name forged a log line");
  });
});

// Last, as it reads a second file over the first.
describe("the same bad entry twice", () => {
  test("is named by each one's own place, not the first one's", async () => {
    fs.writeFileSync(path.join(DATA, "messaging.json"), JSON.stringify({ quickMessages: ["", "Walk now", ""] }));
    const lines = await captureConsoleDuringAsync(["warn"], async () => {
      await messagingStore.reload();
    });
    const line = lines.find((l) => l.startsWith("[messages] messaging.json's quickMessages:")) ?? "";
    assert.match(line, /entry 1: a quick message cannot be empty; entry 3: a quick message cannot be empty/);
  });
});
