// A messaging.json holding entries no reader can use, in each of its three lists:
// one that is not an object (or not text), one with no id, one with an id this
// app did not issue, and one whose fields are the wrong shape. Each is left out
// of what the server serves, named on /log by its place, id and name, and kept in
// the file as it is, in its place, by every save, a backup and a restore. Its own
// file because the file has to exist before the module loads, which is the path
// such an entry arrives on (a hand edit, an older build, a backup).
//
// Every marker is invented and plainly fake. Every id and name is invented.

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { Output } from "../types/views.js";

const said = recordConsole();
const DATA = tempDataDir("messaging-keep-", { home: true });
const FILE = path.join(DATA, "messaging.json");

const MARKS = Array.from({ length: 11 }, (_, i) => `FAKE-MARK-${String(i + 1).padStart(2, "0")}`);
const marksIn = (text: string) => MARKS.filter((m) => text.includes(m));

const SEED = {
  version: 4,
  groups: [
    { id: "g-0a0a0a0a", name: "Green room" },
    `junk ${MARKS[0]}`,
    { name: "Booth", note: MARKS[1] },
    { id: "x-not-issued", name: "Lobby", note: MARKS[2] },
    { id: "g-0b0b0b0b", name: 5, note: MARKS[3] },
    { id: "g-0c0c0c0c", name: "Stage" },
  ],
  quickMessages: [
    "Walk now",
    7,
    { note: MARKS[4] },
    { id: "q-1", text: MARKS[5] },
    `${"y".repeat(300)} ${MARKS[6]}`,
    "Wrap it up",
  ],
  quickReplies: [
    { note: MARKS[7] },
    "Copy",
    { id: "r-1", text: MARKS[8] },
    [MARKS[9]],
    `${"z".repeat(60)} ${MARKS[10]}`,
    "Need 2 min",
  ],
};
fs.writeFileSync(FILE, JSON.stringify(SEED));

let loaded!: typeof import("./messaging-store.js");
said.lines.length = 0;
loaded = await import("./messaging-store.js");
await loaded.messagingStore.init();
const warned = said.text("warn");
// Every level, for the checks that no entry's content reached the log.
const initLines = said.text();
const { messagingStore } = loaded;
const { MessageRefused } = await import("./message-rules.js");

type Lists = { groups: unknown[]; quickMessages: unknown[]; quickReplies: unknown[] };
const onDisk = () => JSON.parse(fs.readFileSync(FILE, "utf8")) as Lists & { version: number };
const FIELDS = ["groups", "quickMessages", "quickReplies"] as const;

describe("reading the file", () => {
  test("serves only the entries that read", () => {
    const config = messagingStore.get();
    assert.deepEqual(config.groups, [{ id: "g-0a0a0a0a", name: "Green room" }, { id: "g-0c0c0c0c", name: "Stage" }]);
    assert.deepEqual(config.quickMessages, ["Walk now", "Wrap it up"]);
    assert.deepEqual(config.quickReplies, ["Copy", "Need 2 min"]);
  });

  test("names each by its place, id and name, and never shows what it holds", () => {
    const lines = warned.filter((l) => l.startsWith("[messages]"));
    assert.ok(lines.length > 0, JSON.stringify(warned));
    const all = lines.join("\n");
    assert.deepEqual(marksIn(initLines.join("\n")), [], `an entry's content reached the log:\n${initLines.join("\n")}`);
    assert.match(all, /messaging\.json's groups: .*entry 2: /);
    assert.match(all, /entry 3 \("Booth"\)/);
    assert.match(all, /entry 4 \(id "x-not-issued", "Lobby"\)/);
    assert.match(all, /entry 5 \(id "g-0b0b0b0b"\)/);
    assert.match(all, /messaging\.json's quickMessages: .*entry 2: .*entry 3: .*entry 4 \(id "q-1"\): .*entry 5: /);
    assert.match(all, /messaging\.json's quickReplies: .*entry 1: .*entry 3 \(id "r-1"\): .*entry 4: .*entry 5: /);
  });

  test("is not a clean read while a group is kept aside, so start-up leaves the screens' groups alone", () => {
    assert.equal(messagingStore.readCleanly(), false);
  });
});

/** Each list of the file holds, in order, `SEED`'s entries with `added` where the readable ones are. */
function assertKeptInPlace(file: Lists, expected: Lists = SEED) {
  for (const field of FIELDS) {
    assert.deepEqual(file[field], expected[field], `${field}: an entry no reader can use was not written back as it was, in its place`);
  }
}

describe("a save", () => {
  test("of the config as served writes every entry it cannot read back, byte for byte, in its place", async () => {
    const before = fs.readFileSync(FILE, "utf8");
    await messagingStore.replace(messagingStore.get());
    assert.notEqual(fs.readFileSync(FILE, "utf8"), before, "the save never wrote the file");
    assert.equal(onDisk().version, SEED.version + 1);
    assertKeptInPlace(onDisk());
  });

  test("that adds to each list keeps them where they were, the new entries last", async () => {
    const config = messagingStore.get();
    const { config: saved } = await messagingStore.replace({
      ...config,
      groups: [...config.groups, { name: "Foyer" }],
      quickMessages: [...config.quickMessages, "Hold"],
      quickReplies: [...config.quickReplies, "On it"],
    });
    const foyer = saved.groups.find((g) => g.name === "Foyer")!;
    assertKeptInPlace(onDisk(), {
      groups: [...SEED.groups, foyer],
      quickMessages: [...SEED.quickMessages, "Hold"],
      quickReplies: [...SEED.quickReplies, "On it"],
    });
  });

  test("that sends a kept entry back is refused, and the file holds it once", async () => {
    const config = messagingStore.get();
    const tries: Partial<Lists>[] = [
      { groups: [...config.groups, SEED.groups[1]] },
      { groups: [...config.groups, SEED.groups[4]] },
      { quickMessages: [...config.quickMessages, SEED.quickMessages[4]] },
      { quickReplies: [...config.quickReplies, SEED.quickReplies[0]] },
    ];
    for (const over of tries) {
      await assert.rejects(() => messagingStore.replace({ ...config, ...over }), (err: unknown) => {
        assert.ok(err instanceof MessageRefused, String(err));
        assert.deepEqual(marksIn(err.message), [], `a refusal showed an entry's content: ${err.message}`);
        return true;
      });
    }
    const text = fs.readFileSync(FILE, "utf8");
    for (const mark of MARKS) assert.equal(text.split(mark).length - 1, 1, `${mark} is in the file ${text.split(mark).length - 1} times`);
  });
});

describe("the route's save (MessagesService.updateConfig)", () => {
  test("keeps every entry the store cannot read, in its place", async () => {
    said.lines.length = 0;
    const { MessagesService } = await import("./messages-service.js");
    const { stageController } = await import("./stage-controller.js");
    const ctl = stageController as unknown as { state: { outputs: Output[]; [k: string]: unknown }; broadcast: () => void };
    ctl.broadcast = () => {};
    // g-0b0b0b0b is the group kept aside for its name; g-deadbeef is in no entry at all.
    ctl.state = { ...ctl.state, outputs: [{ id: "wall", name: "Wall", viewId: null, groups: ["g-0a0a0a0a", "g-0b0b0b0b", "g-deadbeef"] }] as Output[] };
    fs.writeFileSync(FILE, JSON.stringify(SEED));
    await messagingStore.reload();
    const config = messagingStore.get();
    await new MessagesService().updateConfig({ ...config, quickReplies: [...config.quickReplies, "Ready"] });
    assertKeptInPlace(onDisk(), { ...SEED, quickReplies: [...SEED.quickReplies, "Ready"] });
    // Every level, not only the four the capture took: that no content was said is the point.
    assert.deepEqual(marksIn(said.text().join("\n")), [], `an entry's content reached the log:\n${said.text().join("\n")}`);
    // A group kept aside is not unknown: the screen keeps it, for when the entry is fixed.
    assert.deepEqual(ctl.state.outputs.map((o) => o.groups), [["g-0a0a0a0a", "g-0b0b0b0b"]], "a save took a kept group off a screen");
    const lines = said.text("log", "warn", "error", "info");
    assert.ok(lines.some((l) => l.includes("group g-deadbeef is not in the config; taken off 1 screen")), lines.join("\n"));
  });
});

describe("a backup and a restore", () => {
  test("a backup carries each kept entry as it is, and names it without its content", async () => {
    said.lines.length = 0;
    fs.writeFileSync(FILE, JSON.stringify(SEED));
    await messagingStore.reload();
    await messagingStore.replace(messagingStore.get());
    const { configSnapshot } = await import("./config-snapshot.js");
    const snapshot = await configSnapshot.build("keep");
    assertKeptInPlace(snapshot.files["messaging.json"] as Lists);
    const lines = said.text("log", "warn", "error", "info");
    assert.ok(lines.some((l) => l.includes("this backup carries entries nothing reads") && l.includes("messaging.json's groups")), lines.join("\n"));
    // Every level, not only the four the capture took: that no content was said is the point.
    assert.deepEqual(marksIn(said.text().join("\n")), [], `an entry's content reached the log:\n${said.text().join("\n")}`);
  });

  test("a restore of a backup holding them lands, keeps each in its place, and names each on its kept notice", async () => {
    said.lines.length = 0;
    const { configSnapshot } = await import("./config-snapshot.js");
    configSnapshot.resetRestoreLockForTests();
    fs.rmSync(FILE, { force: true });
    const report = { replacesOriginal: false, leftOut: [] as string[], kept: [] as string[] };
    await configSnapshot.apply({ kind: "stage-utility-config", version: 1, appVersion: "test", createdAt: "2026-12-23T00:00:00.000Z", files: { "messaging.json": SEED } }, report);
    assertKeptInPlace(onDisk());
    const kept = report.kept.join("\n");
    for (const field of FIELDS) assert.match(kept, new RegExp(`messaging\\.json's ${field}: kept as it is`), kept);
    assert.match(kept, /entry 3 \("Booth"\)/);
    assert.deepEqual(report.leftOut, []);
    assert.deepEqual(marksIn(JSON.stringify(report)), [], `an entry's content reached the restore's reply: ${JSON.stringify(report)}`);
    // Every level, not only the four the capture took: that no content was said is the point.
    assert.deepEqual(marksIn(said.text().join("\n")), [], `an entry's content reached the log:\n${said.text().join("\n")}`);
    // And the store reads what was restored as it read the original.
    await messagingStore.reload();
    assert.deepEqual(messagingStore.get().groups.map((g) => g.name), ["Green room", "Stage"]);
  });
});

describe("a second group with the same id", () => {
  test("is kept, and when a save deletes the first, the log says it is read in its place from the next read", async () => {
    const same = "g-1a1a1a1a";
    fs.writeFileSync(FILE, JSON.stringify({ version: 1, groups: [{ id: same, name: "Stage" }, { id: same, name: "Old stage" }], quickMessages: [], quickReplies: [] }));
    await messagingStore.reload();
    assert.deepEqual(messagingStore.get().groups, [{ id: same, name: "Stage" }]);
    said.lines.length = 0;
    await messagingStore.replace({ ...messagingStore.get(), groups: [] });
    const lines = said.text("log", "warn");
    assert.deepEqual(onDisk().groups, [{ id: same, name: "Old stage" }], "the save dropped the second group");
    assert.ok(
      lines.some((l) => l.startsWith("[messages] messaging.json's groups:") && l.includes(`entry 1 (id "${same}", "Old stage")`) && l.includes("reads now")),
      `deleting the first promoted the second without a word: ${JSON.stringify(lines)}`,
    );
    await messagingStore.reload();
    assert.deepEqual(messagingStore.get().groups, [{ id: same, name: "Old stage" }]);
  });
});
