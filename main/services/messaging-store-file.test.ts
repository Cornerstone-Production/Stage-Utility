// A messaging.json that was edited by hand, or restored from a build with other
// limits. An entry that breaks a limit is left out of the live config and NAMED
// on /log; one that is fine beside it is kept. Its own file because the file has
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
    const line = warned.find((l) => l.startsWith("[messages] messaging.json")) ?? "";
    // Each named by its place, id and name (whichEntry), never by what it holds.
    assert.match(line, /group 2 \(id "g-0b0b0b0b", "green ROOM"\): two groups are named "green ROOM" \(names are not case-sensitive\)/);
    assert.match(line, /group 3 \(id "not-an-id", "Bo\\noth"\): a group id is not one this app issued/);
    assert.match(line, /group \d+ \(id "[^"]+", "Everyone"\): "Everyone" is built in/);
    assert.match(line, /a group name is at most 40 characters \(this one is 41\)/);
    // An entry is named by its place, never shown: what it holds may be anything.
    assert.match(line, /a quick message: entry \d+: a quick message cannot be empty/);
    assert.match(line, /a quick message is at most 280 characters \(this one is 281\)/);
    assert.match(line, /a quick message must be text/);
  });

  test("says what it left out, on one line, with a newline in a name escaped", () => {
    const lines = warned.filter((l) => l.startsWith("[messages] messaging.json"));
    assert.equal(lines.length, 1, `expected one line, got ${JSON.stringify(warned)}`);
    assert.match(lines[0], /left out 7 entries/);
    assert.match(lines[0], /"green ROOM"/);
    assert.ok(lines[0].includes('"Bo\\noth"'), `the newline in a name was not escaped: ${lines[0]}`);
    assert.ok(!lines[0].includes("\n"), "a newline in a stored name forged a log line");
  });
});

// Last, as it reads a second file over the first.
describe("the same bad entry twice", () => {
  test("is named by each one's own place, not the first one's", async () => {
    fs.writeFileSync(path.join(DATA, "messaging.json"), JSON.stringify({ quickMessages: ["", "Walk now", ""] }));
    const lines = await captureConsoleDuringAsync(["warn"], async () => {
      await messagingStore.reload();
    });
    const line = lines.find((l) => l.startsWith("[messages] messaging.json")) ?? "";
    assert.match(line, /a quick message: entry 1: a quick message cannot be empty, a quick message: entry 3: a quick message cannot be empty/);
  });
});
