// What the config routes answer when a backup is refused or a restore rolls back,
// driven through the real request handler: api.md promises a 503 naming the file
// for each, and the text reaches the operator through replyMessage.

import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { failRenames } from "./fixtures/tear-writes.js";
import { serveOnSocket, type SocketServer } from "./fixtures/socket-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("config-snapshot-routes-failure-", { home: true });

const { RemoteServer } = await import("./remote-server.js");
const { livePoller } = await import("./live-poller.js");
const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { configSnapshot } = await import("./config-snapshot.js");
// As integrationManager.init() does at boot: Planning Center's credentials are loaded (none here).
pcoHttp.configure(null, null);

let server: SocketServer;
const realWarn = console.warn;
const realError = console.error;

before(async () => {
  console.warn = () => {};
  console.error = () => {};
  server = await serveOnSocket(new RemoteServer().handle);
});

after(async () => {
  await server.close();
  console.warn = realWarn;
  console.error = realError;
});

afterEach(async () => {
  livePoller.stop();
  const c = stageController as unknown as Record<string, ReturnType<typeof setInterval> | null>;
  for (const k of ["autoRefreshTimer", "updateCheckTimer"]) {
    if (c[k]) clearInterval(c[k]!);
    c[k] = null;
  }
  for (const f of ["notes.json", "rosstalk-settings.json", "saved-colors.json"]) await fsp.rm(path.join(TMP, f), { force: true });
});

// A restore that lands holds its lock until the process exits; each test starts with none.
beforeEach(() => configSnapshot.resetRestoreLockForTests());

const errorOf = (body: string) => (JSON.parse(body) as { error?: string }).error ?? "";

describe("a refused backup", () => {
  for (const [label, method, pathname, body] of [
    ["GET /api/config/export", "GET", "/api/config/export", undefined],
    ["POST /api/config/snapshots", "POST", "/api/config/snapshots", JSON.stringify({ name: "Before" })],
  ] as const) {
    it(`${label} answers 503 naming a config file that does not parse`, async () => {
      await fsp.writeFile(path.join(TMP, "notes.json"), '{"x": PLAINTEXT', "utf8");
      const r = await server.send(method, pathname, {
        headers: { "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body }),
      });
      assert.equal(r.status, 503, r.body);
      assert.match(errorOf(r.body), /notes\.json does not parse/);
      assert.doesNotMatch(r.body, /PLAINTEXT/);
    });
  }
});

describe("a restore that rolls back", () => {
  it("POST /api/config/import answers 503 saying what was put back, and the file is as it was", async () => {
    const prior = '{ "simulate":false }\n';
    await fsp.writeFile(path.join(TMP, "rosstalk-settings.json"), prior, "utf8");
    const bundle = { kind: "stage-utility-config", version: 1, files: { "rosstalk-settings.json": { simulate: true }, "saved-colors.json": ["#ff0000"] } };
    let r!: { status: number; body: string };
    await failRenames(
      (to) => path.basename(to) === "saved-colors.json",
      async () => {
        r = await server.send("POST", "/api/config/import", {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ bundle }),
        });
      },
    );
    assert.equal(r.status, 503, r.body);
    assert.match(errorOf(r.body), /rolled back: saved-colors\.json could not be put in place \(EIO\); every file it had replaced was put back/);
    assert.equal(await fsp.readFile(path.join(TMP, "rosstalk-settings.json"), "utf8"), prior);
  });
});

describe("a recall of a saved snapshot whose file cannot be read", () => {
  it(
    "POST /api/config/snapshots/:id/recall answers 503 naming the file, changes nothing and says so once",
    { skip: process.getuid?.() === 0 && "running as root, which reads a mode-000 file" },
    async () => {
      const live = path.join(TMP, "rosstalk-settings.json");
      const prior = '{ "simulate":false }\n';
      await fsp.writeFile(live, prior, "utf8");
      const meta = await configSnapshot.save("Unreadable");
      assert.ok(meta, "no snapshot saved");
      await fsp.writeFile(live, '{ "simulate":true }\n', "utf8");
      const file = path.join(TMP, "snapshots", `${meta.id}.json`);
      const lines: string[] = [];
      console.error = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
      await fsp.chmod(file, 0o000);
      try {
        const r = await server.send("POST", `/api/config/snapshots/${meta.id}/recall`, { headers: { "Content-Type": "application/json" }, body: "{}" });
        assert.equal(r.status, 503, r.body);
        assert.match(errorOf(r.body), new RegExp(`nothing was changed: snapshot ${meta.id}\\.json could not be read \\(EACCES\\)`));
        assert.equal(await fsp.readFile(live, "utf8"), '{ "simulate":true }\n', "the live file changed");
        assert.equal(lines.filter((l) => l.startsWith("[config-snapshot]") && l.includes(`${meta.id}.json`)).length, 1, lines.join(" / "));
      } finally {
        console.error = () => {};
        await fsp.chmod(file, 0o600);
        await configSnapshot.delete(meta.id);
      }
    },
  );
});

describe("while a restore is landing", () => {
  it("a second restore, a download, a saved snapshot and Back up now each answer 409, changing nothing", async (t) => {
    const { secretsStore } = await import("./secrets.js");
    let open!: () => void;
    const held = new Promise<void>((r) => (open = r));
    const real = secretsStore.restoreRefusal.bind(secretsStore);
    t.mock.method(secretsStore, "restoreRefusal", async () => {
      await held;
      return real();
    });
    const prior = '{ "simulate":false }\n';
    await fsp.writeFile(path.join(TMP, "rosstalk-settings.json"), prior, "utf8");
    const landing = configSnapshot.apply({ kind: "stage-utility-config", version: 1, files: { "notes.json": {} } });
    try {
      const json = { "Content-Type": "application/json" };
      const second = { kind: "stage-utility-config", version: 1, files: { "rosstalk-settings.json": { simulate: true } } };
      for (const [label, method, pathname, body] of [
        ["POST /api/config/import", "POST", "/api/config/import", JSON.stringify({ bundle: second })],
        ["GET /api/config/export", "GET", "/api/config/export", undefined],
        ["POST /api/config/snapshots", "POST", "/api/config/snapshots", JSON.stringify({ name: "Mid-restore" })],
        ["POST /api/backup/run", "POST", "/api/backup/run", "{}"],
      ] as const) {
        const r = await server.send(method, pathname, { headers: json, ...(body === undefined ? {} : { body }) });
        assert.equal(r.status, 409, `${label}: ${r.body}`);
        const answer = JSON.parse(r.body) as { error?: string; locked?: unknown; reasons?: unknown };
        assert.match(answer.error ?? "", /restore is landing/, label);
        // Not the update lock's 409: no reasons, so the page shows the error rather than offering an override.
        assert.equal(answer.reasons, undefined, label);
        assert.equal(answer.locked, undefined, label);
      }
    } finally {
      open();
      await landing;
    }
    assert.equal(await fsp.readFile(path.join(TMP, "rosstalk-settings.json"), "utf8"), prior, "a refused restore wrote");
    assert.deepEqual(await fsp.readdir(path.join(TMP, "snapshots")).catch(() => []), [], "a snapshot was saved mid-restore");
    await fsp.rm(path.join(TMP, "backups"), { recursive: true, force: true });
  });
});

describe("once a restore has landed, before the restart", () => {
  it("a second restore, a download, a saved snapshot and Back up now each answer 409, and the first restore's files stay", async () => {
    // The import route is this and then exitForRestart(1200), which would end the runner.
    await configSnapshot.apply({ kind: "stage-utility-config", version: 1, files: { "rosstalk-settings.json": { simulate: true } } });
    const landed = await fsp.readFile(path.join(TMP, "rosstalk-settings.json"), "utf8");
    assert.match(landed, /"simulate": ?true/);
    const json = { "Content-Type": "application/json" };
    const second = { kind: "stage-utility-config", version: 1, files: { "rosstalk-settings.json": { simulate: false } } };
    for (const [label, method, pathname, body] of [
      ["POST /api/config/import", "POST", "/api/config/import", JSON.stringify({ bundle: second })],
      ["GET /api/config/export", "GET", "/api/config/export", undefined],
      ["POST /api/config/snapshots", "POST", "/api/config/snapshots", JSON.stringify({ name: "Before the restart" })],
      ["POST /api/backup/run", "POST", "/api/backup/run", "{}"],
    ] as const) {
      const r = await server.send(method, pathname, { headers: json, ...(body === undefined ? {} : { body }) });
      assert.equal(r.status, 409, `${label}: ${r.body}`);
      const answer = JSON.parse(r.body) as { error?: string; locked?: unknown; reasons?: unknown };
      assert.match(answer.error ?? "", /restart/, label);
      assert.doesNotMatch(answer.error ?? "", /is landing/, `${label} says a restart is pending, not that a restore is landing`);
      assert.equal(answer.reasons, undefined, label);
      assert.equal(answer.locked, undefined, label);
    }
    assert.equal(await fsp.readFile(path.join(TMP, "rosstalk-settings.json"), "utf8"), landed, "a second restore wrote over the first");
    assert.deepEqual(await fsp.readdir(path.join(TMP, "snapshots")).catch(() => []), [], "a snapshot was saved before the restart");
    await fsp.rm(path.join(TMP, "backups"), { recursive: true, force: true });
  });
});
