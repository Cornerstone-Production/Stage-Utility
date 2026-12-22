// What a stage message's text may hold: no control character or direction override.
//
// A sender, a group name and a quick reply are one-line labels drawn on stage
// screens; a message and a quick message are bodies that may break lines. A file
// saved before the rule (a restore, a hand edit) is fitted and said, never
// refused, and a value already stored saves back unchanged.

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const DATA = tempDataDir("message-text-rules-");

fs.writeFileSync(
  path.join(DATA, "messaging.json"),
  JSON.stringify({
    version: 3,
    groups: [{ id: "g-0a0a0a0a", name: "Green\nroom" }],
    quickMessages: ["Walk\nnow", "Plain"],
    quickReplies: ["Copy\u202e", "Plain"],
  }),
);

let loaded!: typeof import("./messaging-store.js");
const warned = await captureConsoleDuringAsync(["warn"], async () => {
  loaded = await import("./messaging-store.js");
  await loaded.messagingStore.init();
});
const { messagingStore } = loaded;
const { MessageRefused, checkedText } = await import("./message-rules.js");
const { checkSend } = await import("./messages-service.js");

const GROUPS = [{ id: "g-0a0a0a0a", name: "Green room" }];
const send = (over: Record<string, unknown> = {}) => ({ to: ["everyone"], text: "hi", ...over });

describe("checkedText", () => {
  test("a one-line label refuses a line break, a NUL and a direction override", () => {
    for (const bad of ["a\nb", "a\u0000b", "Pastor\u202e..."]) {
      assert.throws(() => checkedText(bad, "from", 40), MessageRefused, JSON.stringify(bad));
    }
    assert.equal(checkedText("  Pastor  ", "from", 40), "Pastor");
  });

  test("a body may break lines and tab, and refuses the rest", () => {
    assert.equal(checkedText("Walk\nnow\r\n\tplease", "a message", 280, { multiline: true }), "Walk\nnow\r\n\tplease");
    for (const bad of ["a\u0000b", "a\u202eb", "a\u2028b"]) {
      assert.throws(() => checkedText(bad, "a message", 280, { multiline: true }), MessageRefused, JSON.stringify(bad));
    }
  });

  test("a value already stored saves back", () => {
    assert.equal(checkedText("a\nb", "a quick reply", 60, { kept: ["a\nb"] }), "a\nb");
    assert.throws(() => checkedText("a\nc", "a quick reply", 60, { kept: ["a\nb"] }), MessageRefused);
  });
});

describe("a send", () => {
  test("refuses a sender that is not one line, and takes a message of several", () => {
    assert.throws(() => checkSend(send({ from: "a\nb" }), GROUPS), /from must be one line of text/);
    assert.throws(() => checkSend(send({ from: "Pastor\u202e..." }), GROUPS), MessageRefused);
    assert.equal(checkSend(send({ text: "line one\nline two" }), GROUPS).text, "line one\nline two");
    assert.throws(() => checkSend(send({ text: "hi\u0000" }), GROUPS), MessageRefused);
  });
});

describe("the messaging config", () => {
  test("a PUT refuses a group name or quick reply that is not one line, and takes a quick message of several", async () => {
    const version = messagingStore.get().version;
    const put = (over: Record<string, unknown>) =>
      messagingStore.replace({ version, groups: [], quickMessages: [], quickReplies: [], ...over });
    await assert.rejects(() => put({ groups: [{ name: "a\nb" }] }), /a group name must be one line of text/);
    await assert.rejects(() => put({ quickReplies: ["a\u202eb"] }), /a quick reply must be one line of text/);
    const { config } = await put({ quickMessages: ["Walk\nnow"] });
    assert.deepEqual(config.quickMessages, ["Walk\nnow"]);
  });

  test("a file saved before the rule is read with each control character a space, and one line says so", () => {
    const line = warned.find((l) => l.startsWith("[messages] messaging.json")) ?? "";
    assert.match(line, /2 text\(s\) held a control character/, line);
    assert.ok(!line.includes("\n"));
  });

  test("a restore of such a file is not refused, and says each text on one [config-snapshot] line", async () => {
    const { restoreCheckFor } = await import("./stores.js");
    const lines = await captureConsoleDuringAsync(["warn"], async () => {
      const result = await restoreCheckFor("messaging.json")!({
        version: 1,
        groups: [{ id: "g-0a0a0a0a", name: "Green\nroom" }],
        quickMessages: ["Walk\nnow"],
        quickReplies: ["Copy\u202e"],
      });
      assert.equal(result.ok, true, "a backup with a multi-line group name was refused");
    });
    const mine = lines.filter((l) => l.startsWith("[config-snapshot] restore:"));
    assert.equal(mine.length, 2, JSON.stringify(lines));
    assert.match(mine[0]!, /a group name/);
  });
});
