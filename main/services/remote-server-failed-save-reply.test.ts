// What a caller is told when the server cannot save.
//
// A failed write threw the filesystem's own error, and the dispatcher put its
// message in the JSON body of the 500: `ENOTEMPTY: directory not empty, rename
// '/…/.settings.json.4.tmp' -> '/…/settings.json'`, the absolute path of the data
// folder, to anyone on the LAN. These drive RemoteServer's real handler on a real
// socket, with a write that really fails (a non-empty directory sits where the
// store's file was, so the atomic rename onto it fails after the temp file is
// written), and read the body a client receives and the line the log gets.
//
// A reply that is the app's own sentence must still arrive as written: the
// refusals the UI shows to the operator are what this must not touch.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

import { serveOnSocket, type SocketServer } from "./fixtures/socket-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// A deep data folder, on any machine: scrub() cuts a logged value at 200 characters, and
// a failed rename names two paths here. On a short tmpdir the file's name still fits and
// the log assertion below passes whether or not the line was cut.
const TMP = tempDataDir(`stage-failed-save-reply-${"deep-".repeat(32)}`, { home: true });

const { RemoteServer } = await import("./remote-server.js");
const { settingsStore } = await import("./settings-store.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

let server: SocketServer;

before(async () => {
  // Read once, so the failing file is never READ (a failed read refuses every
  // later save for the life of the process: data-store.ts).
  await settingsStore.patch({});
  server = await serveOnSocket(new RemoteServer().handle);
});
after(async () => {
  await server.close();
});

/** Make every write to settings.json fail until the test ends. */
async function failWrites(t: { after: (fn: () => Promise<void>) => void }): Promise<void> {
  const target = path.join(TMP, "settings.json");
  const aside = `${target}.aside`;
  await fs.rename(target, aside);
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, "keep"), "");
  t.after(async () => {
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(aside, target);
  });
}

// An Origin naming this server is a same-origin browser write, which the gated routes admit.
const post = (pathname: string, body: unknown) =>
  server.send("POST", pathname, {
    headers: { "content-type": "application/json", host: server.host, origin: `http://${server.host}` },
    body: JSON.stringify(body),
  });

describe("a save that fails", () => {
  it("answers 500 without the data folder's path, and the log keeps the cause", async (t) => {
    const logged = captureConsole(t, "error");
    await failWrites(t);
    const answer = await post("/api/wireless/meter-rate", { ms: 2500 });

    assert.equal(answer.status, 500);
    assert.ok(!answer.body.includes(TMP), `the body names the data folder: ${answer.body}`);
    assert.ok(!/\/[\w.-]+\/[\w.-]+/.test(JSON.parse(answer.body).error), `the body names a path: ${answer.body}`);
    assert.ok(!/ENOTEMPTY|EISDIR|rename/.test(answer.body), `the body is the disk's own words: ${answer.body}`);
    assert.match(JSON.parse(answer.body).error, /data folder/, "the body does not say what failed");

    const line = logged.find((l) => l.includes("[remote-server] handler error"));
    assert.ok(line, "the failure was not logged");
    assert.match(line, /settings\.json/, "the log lost the file that failed");
  });
});

describe("a reply that is the app's own sentence", () => {
  it("arrives as written", async () => {
    const answer = await post("/api/plan-switcher-mode", { mode: "sideways" });
    assert.equal(answer.status, 400);
    assert.equal(JSON.parse(answer.body).error, 'body.mode must be "within-type" or "upcoming"');
  });
});

describe("a reply built by hand around a failed save", () => {
  it("a Companion import that could not save a rule names no path", async (t) => {
    const { automationStore } = await import("./automation-store.js");
    await automationStore.saveRules([]);
    const target = path.join(TMP, "automation-rules.json");
    const aside = `${target}.aside`;
    await fs.rename(target, aside);
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "keep"), "");
    t.after(async () => {
      await fs.rm(target, { recursive: true, force: true });
      await fs.rename(aside, target);
    });
    const answer = await post("/api/automation/rules/import-pairs", { buttons: [{ page: 1, row: 0, col: 0, label: "House Lights" }] });
    assert.equal(answer.status, 200);
    assert.ok(JSON.parse(answer.body).skipped.length > 0, `nothing was skipped: ${answer.body}`);
    assert.ok(!answer.body.includes(TMP), `the body names the data folder: ${answer.body}`);
  });
});
